// CPC page-world script. Runs in the page's own JavaScript world ("MAIN") at
// document_start, before the page's scripts, on unlocked sites.
//
// content/unlock.js (isolated world) keeps clipboard and selection events away
// from the page's listeners. Some blocking can only be undone from inside the
// page's own JavaScript, which is what this script does:
//   - preventDefault() on copy / cut / paste / right-click / selection events
//     is ignored. This also covers blockers that were installed before CPC,
//     on pages that were already open when the site was unlocked.
//   - Clearing the text selection from timers or background handlers is
//     ignored, so a selection can't be wiped every few milliseconds.
//   - Text drawn on <canvas> with fillText / strokeText is remembered, so
//     "Copy text from here" can return the real text.
//   - alert() popups fired from blocked right-clicks or copies are dropped.
//
// It talks to unlock.js through DOM events (the two worlds share the DOM but
// not JavaScript objects): "cpc:main" with detail "on" / "off", and
// "cpc:canvas-text" dispatched on a canvas, answered with "cpc:canvas-reply".
(() => {
  const KEY = Symbol.for('cpc.main');
  const embed = globalThis.__cpcEmbedFlag === true;
  try {
    delete globalThis.__cpcEmbedFlag;
  } catch {}

  const existing = window[KEY];
  if (existing) {
    if (!embed) existing.setActive(true);
    return;
  }
  // The embedded-frames registration also matches top-level pages; it only
  // serves frames, and waits for unlock.js to confirm the frame qualifies.
  if (embed && window === window.top) return;

  let installed = false;
  let active = false;

  const eventDesc =
    Object.getOwnPropertyDescriptor(window, 'event') ||
    Object.getOwnPropertyDescriptor(Window.prototype, 'event');
  const currentEvent = () => {
    try {
      return eventDesc && eventDesc.get ? eventDesc.get.call(window) : undefined;
    } catch {
      return undefined;
    }
  };

  // Replace proto[name] with a Proxy around the original. A Proxy keeps the
  // original's name, length and native-looking toString().
  function wrap(proto, name, makeTrap) {
    const desc = proto && Object.getOwnPropertyDescriptor(proto, name);
    if (!desc || typeof desc.value !== 'function') return;
    const proxy = new Proxy(desc.value, { apply: makeTrap(desc.value) });
    try {
      Object.defineProperty(proto, name, { ...desc, value: proxy });
    } catch {}
  }

  function wrapSetter(proto, name, makeTrap) {
    const desc = proto && Object.getOwnPropertyDescriptor(proto, name);
    if (!desc || typeof desc.set !== 'function') return;
    const set = new Proxy(desc.set, { apply: makeTrap(desc.set) });
    try {
      Object.defineProperty(proto, name, { ...desc, set });
    } catch {}
  }

  // -------------------------------------------------------------------------
  // preventDefault on clipboard / context-menu / selection events
  // -------------------------------------------------------------------------

  const CLIPBOARD_TYPES = new Set([
    'copy',
    'cut',
    'paste',
    'beforecopy',
    'beforecut',
    'beforepaste',
    'contextmenu',
    'selectstart',
  ]);
  const PASTE_INPUT_TYPES = new Set([
    'insertFromPaste',
    'insertFromPasteAsQuotation',
    'insertFromDrop',
    'deleteByCut',
  ]);
  const KEY_TYPES = new Set(['keydown', 'keypress', 'keyup']);

  function isClipboardShortcut(e) {
    const key = String(e.key || '').toLowerCase();
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      if (['KeyC', 'KeyV', 'KeyX', 'KeyA'].includes(e.code) || ['c', 'v', 'x', 'a'].includes(key)) return true;
    }
    if (key === 'insert' && (e.ctrlKey || e.shiftKey)) return true;
    if (key === 'delete' && e.shiftKey) return true;
    return false;
  }

  function keepDefault(e) {
    if (!active || !e || !e.isTrusted) return false;
    const type = e.type;
    if (CLIPBOARD_TYPES.has(type)) return true;
    if (type === 'beforeinput') return PASTE_INPUT_TYPES.has(e.inputType);
    if (KEY_TYPES.has(type)) return isClipboardShortcut(e);
    return false;
  }

  // -------------------------------------------------------------------------
  // Selection guard
  // -------------------------------------------------------------------------

  // Events in which clearing the selection is a normal reaction to the user.
  const CLEAR_OK = new Set([
    'mousedown',
    'pointerdown',
    'touchstart',
    'keydown',
    'input',
    'beforeinput',
    'change',
    'submit',
    'reset',
    'compositionstart',
    'compositionend',
    'drop',
  ]);
  // Events in which clearing is fine only when a control was clicked (for
  // example a "copy code" button that selects something else).
  const CLEAR_OK_ON_CONTROL = new Set(['click', 'mouseup', 'pointerup', 'touchend', 'dblclick', 'auxclick']);
  const CONTROL_SELECTOR =
    'a[href],button,input,select,textarea,label,summary,[role="button"],[role="link"],' +
    '[role="menuitem"],[role="tab"],[role="option"],[role="checkbox"],[role="switch"],' +
    '[contenteditable]:not([contenteditable="false"])';

  const elementOf = (node) => (node && node.nodeType === 1 ? node : (node && node.parentElement) || null);

  function inEditable(node) {
    const el = elementOf(node);
    if (!el) return false;
    return el.isContentEditable || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA';
  }

  function guardedSelection(sel) {
    if (!active || !sel) return false;
    try {
      if (!sel.rangeCount || sel.isCollapsed) return false;
      if (inEditable(sel.anchorNode) || inEditable(sel.focusNode)) return false;
    } catch {
      return false;
    }
    const focused = document.activeElement;
    if (focused && (focused.isContentEditable || focused.tagName === 'INPUT' || focused.tagName === 'TEXTAREA')) {
      return false;
    }
    return true;
  }

  function clearAllowed() {
    const e = currentEvent();
    if (!e || !e.isTrusted) return false; // timers, promises, page-made events
    if (CLEAR_OK.has(e.type)) return true;
    if (CLEAR_OK_ON_CONTROL.has(e.type)) {
      const el = elementOf(e.target);
      if (!el) return false;
      try {
        return Boolean(el.closest(CONTROL_SELECTOR)) || getComputedStyle(el).cursor === 'pointer';
      } catch {
        return false;
      }
    }
    return false;
  }

  const blockClear = (sel) => guardedSelection(sel) && !clearAllowed();

  // -------------------------------------------------------------------------
  // Canvas text
  // -------------------------------------------------------------------------

  let canvasText = new WeakMap(); // HTMLCanvasElement -> [{ t, x, y, w, h }]
  const MAX_ITEMS = 4000;
  const widthCache = new Map();
  const C2D = window.CanvasRenderingContext2D && CanvasRenderingContext2D.prototype;
  const measureText = C2D && C2D.measureText;

  function fontPx(font) {
    const m = /(\d+(?:\.\d+)?)(px|pt|em|rem|%)/.exec(font || '');
    if (!m) return 10;
    const v = parseFloat(m[1]);
    if (m[2] === 'px') return v;
    if (m[2] === 'pt') return (v * 4) / 3;
    if (m[2] === '%') return v * 0.16;
    return v * 16;
  }

  function recordText(ctx, args) {
    if (!active) return;
    const canvas = ctx.canvas;
    if (!canvas || canvas.nodeType !== 1) return; // DOM canvases only
    const text = String(args[0] ?? '');
    if (!text.trim()) return;
    const x = Number(args[1]) || 0;
    const y = Number(args[2]) || 0;
    const m = ctx.getTransform();
    const font = ctx.font;
    const size = fontPx(font);

    const cacheKey = font + '\u0000' + text;
    let w = widthCache.get(cacheKey);
    if (w === undefined) {
      try {
        w = measureText.call(ctx, text).width;
      } catch {
        w = text.length * size * 0.5;
      }
      if (widthCache.size > 3000) widthCache.clear();
      widthCache.set(cacheKey, w);
    }
    const maxWidth = args[3];
    if (maxWidth != null && Number(maxWidth) >= 0 && w > Number(maxWidth)) w = Number(maxWidth);

    let left = x;
    const align = ctx.textAlign;
    const rtl = ctx.direction === 'rtl';
    if (align === 'center') left -= w / 2;
    else if (align === 'right' || (align === 'end' && !rtl) || (align === 'start' && rtl)) left -= w;

    const item = {
      t: text,
      x: m.a * left + m.c * y + m.e,
      y: m.b * left + m.d * y + m.f,
      w: w * (Math.hypot(m.a, m.b) || 1),
      h: size * (Math.hypot(m.c, m.d) || 1),
    };
    let list = canvasText.get(canvas);
    if (!list) canvasText.set(canvas, (list = []));
    list.push(item);
    if (list.length > MAX_ITEMS) list.splice(0, list.length - MAX_ITEMS);
  }

  // A fully opaque fill paints over whatever text was under it.
  function opaqueFill(ctx) {
    if (ctx.globalAlpha < 1) return false;
    const op = ctx.globalCompositeOperation;
    if (op !== 'source-over' && op !== 'copy') return false;
    const style = ctx.fillStyle;
    if (typeof style !== 'string' || style === 'transparent') return false;
    const alpha = /^(?:rgba|hsla)\(.*,\s*([\d.]+)\s*\)$/i.exec(style);
    return !alpha || Number(alpha[1]) >= 1;
  }

  function eraseText(ctx, rx, ry, rw, rh) {
    const canvas = ctx.canvas;
    const list = canvas && canvasText.get(canvas);
    if (!list || !list.length) return;
    const m = ctx.getTransform();
    const xs = [];
    const ys = [];
    for (const [px, py] of [
      [rx, ry],
      [rx + rw, ry],
      [rx, ry + rh],
      [rx + rw, ry + rh],
    ]) {
      xs.push(m.a * px + m.c * py + m.e);
      ys.push(m.b * px + m.d * py + m.f);
    }
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    if (minX <= 0 && minY <= 0 && maxX >= canvas.width && maxY >= canvas.height) {
      list.length = 0;
      return;
    }
    const kept = list.filter((it) => {
      const cx = it.x + it.w / 2;
      const cy = it.y - it.h * 0.3;
      return !(cx >= minX && cx <= maxX && cy >= minY && cy <= maxY);
    });
    canvasText.set(canvas, kept);
  }

  function canvasTextOf(canvas) {
    const list = canvasText.get(canvas);
    if (!list || !list.length) return '';
    const seen = new Set();
    const items = [];
    // Newest first, so a redraw at the same spot replaces the older text.
    for (let i = list.length - 1; i >= 0; i--) {
      const it = list[i];
      if (it.y < -it.h || it.y > canvas.height + it.h || it.x + it.w < 0 || it.x > canvas.width) continue;
      const key = `${it.t}|${Math.round(it.x)}|${Math.round(it.y)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(it);
    }
    items.sort((a, b) => a.y - b.y || a.x - b.x);
    const lines = [];
    for (const it of items) {
      const line = lines[lines.length - 1];
      if (line && Math.abs(it.y - line.y) <= Math.max(2, Math.min(it.h, line.h) * 0.5)) line.items.push(it);
      else lines.push({ y: it.y, h: it.h, items: [it] });
    }
    return lines
      .map((line) => {
        line.items.sort((a, b) => a.x - b.x);
        let out = '';
        let end = null;
        for (const it of line.items) {
          if (end != null && it.x - end > it.h * 0.25 && !/\s$/.test(out) && !/^\s/.test(it.t)) out += ' ';
          out += it.t;
          end = it.x + it.w;
        }
        return out;
      })
      .join('\n');
  }

  // -------------------------------------------------------------------------
  // Install (once, the first time the script is switched on)
  // -------------------------------------------------------------------------

  function install() {
    if (installed) return;
    installed = true;

    wrap(Event.prototype, 'preventDefault', (orig) => (_t, self, args) =>
      keepDefault(self) ? undefined : Reflect.apply(orig, self, args)
    );
    wrapSetter(Event.prototype, 'returnValue', (orig) => (_t, self, args) =>
      !args[0] && keepDefault(self) ? undefined : Reflect.apply(orig, self, args)
    );

    const SP = window.Selection && Selection.prototype;
    for (const name of ['removeAllRanges', 'empty', 'removeRange', 'collapseToStart', 'collapseToEnd']) {
      wrap(SP, name, (orig) => (_t, self, args) => (blockClear(self) ? undefined : Reflect.apply(orig, self, args)));
    }
    for (const name of ['collapse', 'setPosition']) {
      wrap(SP, name, (orig) => (_t, self, args) =>
        blockClear(self) && !inEditable(args[0]) ? undefined : Reflect.apply(orig, self, args)
      );
    }
    wrap(SP, 'setBaseAndExtent', (orig) => (_t, self, args) => {
      const [a, ao, f, fo] = args;
      if (a === f && ao === fo && blockClear(self) && !inEditable(a)) return undefined;
      return Reflect.apply(orig, self, args);
    });
    wrap(SP, 'selectAllChildren', (orig) => (_t, self, args) => {
      const node = args[0];
      if (blockClear(self) && !inEditable(node) && !String((node && node.textContent) || '').trim()) return undefined;
      return Reflect.apply(orig, self, args);
    });
    wrap(Document.prototype, 'execCommand', (orig) => (_t, self, args) => {
      if (String(args[0]).toLowerCase() === 'unselect' && blockClear(document.getSelection())) return false;
      return Reflect.apply(orig, self, args);
    });

    if (C2D) {
      for (const name of ['fillText', 'strokeText']) {
        wrap(C2D, name, (orig) => (_t, self, args) => {
          try {
            recordText(self, args);
          } catch {}
          return Reflect.apply(orig, self, args);
        });
      }
      wrap(C2D, 'clearRect', (orig) => (_t, self, args) => {
        try {
          if (active) eraseText(self, +args[0], +args[1], +args[2], +args[3]);
        } catch {}
        return Reflect.apply(orig, self, args);
      });
      wrap(C2D, 'fillRect', (orig) => (_t, self, args) => {
        try {
          if (active && opaqueFill(self)) eraseText(self, +args[0], +args[1], +args[2], +args[3]);
        } catch {}
        return Reflect.apply(orig, self, args);
      });
      wrap(C2D, 'reset', (orig) => (_t, self, args) => {
        if (self && self.canvas) canvasText.delete(self.canvas);
        return Reflect.apply(orig, self, args);
      });
    }
    // Setting a canvas's width or height wipes it.
    if (window.HTMLCanvasElement) {
      for (const name of ['width', 'height']) {
        wrapSetter(HTMLCanvasElement.prototype, name, (orig) => (_t, self, args) => {
          canvasText.delete(self);
          return Reflect.apply(orig, self, args);
        });
      }
    }

    const ALERT_TYPES = new Set([...CLIPBOARD_TYPES, 'dragstart']);
    wrap(window, 'alert', (orig) => (_t, self, args) => {
      if (active) {
        const e = currentEvent();
        if (e && e.isTrusted) {
          if (ALERT_TYPES.has(e.type)) return undefined;
          if (e.button === 2 && /^(mouse|pointer|auxclick|click)/.test(e.type)) return undefined;
          if (KEY_TYPES.has(e.type) && isClipboardShortcut(e)) return undefined;
        }
      }
      return Reflect.apply(orig, self, args);
    });
  }

  function setActive(value) {
    if (value) install();
    active = Boolean(value);
    if (!active) canvasText = new WeakMap();
  }

  window.addEventListener(
    'cpc:main',
    (e) => {
      e.stopImmediatePropagation();
      if (e.detail === 'on') setActive(true);
      else if (e.detail === 'off') setActive(false);
    },
    true
  );

  window.addEventListener(
    'cpc:canvas-text',
    (e) => {
      const canvas = e.composedPath()[0];
      if (!(canvas instanceof HTMLCanvasElement)) return;
      e.stopImmediatePropagation();
      let text = '';
      try {
        text = canvasTextOf(canvas);
      } catch {}
      window.dispatchEvent(new CustomEvent('cpc:canvas-reply', { detail: text }));
    },
    true
  );

  Object.defineProperty(window, KEY, { value: Object.freeze({ setActive }) });
  if (!embed) setActive(true);
})();
