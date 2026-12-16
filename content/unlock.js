// CPC content script (isolated world). Injected at document_start, before any
// page script, in every frame of the sites the user has unlocked.
//
//  - Clipboard, right-click and selection events: capture-phase listeners on
//    `window` run before every listener the page can add on document, body or
//    elements, and stop the page's handlers from seeing them. They never call
//    preventDefault, so the browser's own copying, pasting, menus and
//    selection go ahead.
//  - Right mouse button presses are kept from the page too, which also stops
//    "Right click disabled!" popups that are fired from mousedown.
//  - If the page cancels the left mouse press (so dragging can't select), CPC
//    does the drag-selection itself. Double- and triple-click work as well.
//  - Invisible layers placed over text are detected and made click-through.
//  - If copied text looks like a scrambled font, CPC offers to read the text
//    off the screen instead (OCR).
//
// content/main.js runs next to this script in the page's own JavaScript world
// and handles what can only be done there (see that file).
(() => {
  const embed = globalThis.__cpcEmbedFlag === true;
  try {
    delete globalThis.__cpcEmbedFlag;
  } catch {}

  if (window.__cpcUnlock) {
    if (!embed) window.__cpcUnlock.setActive(true);
    return;
  }
  // The embedded-frames registration matches every page; it only serves
  // frames inside an unlocked page.
  if (embed && window === window.top) return;

  const state = { active: false, cssRequested: false };
  const opts = { capture: true };
  const listen = (type, fn) => window.addEventListener(type, fn, opts);

  // -------------------------------------------------------------------------
  // Clipboard / context menu / selection event shield
  // -------------------------------------------------------------------------

  const BLOCKED_EVENTS = [
    'copy',
    'cut',
    'paste',
    'beforecopy',
    'beforecut',
    'beforepaste',
    'contextmenu',
    'selectstart',
  ];

  // beforeinput is also used by sites to reject pasted / dropped text.
  const BLOCKED_INPUT_TYPES = new Set([
    'insertFromPaste',
    'insertFromPasteAsQuotation',
    'insertFromDrop',
    'deleteByCut',
  ]);

  const SHORTCUT_CODES = new Set(['KeyC', 'KeyV', 'KeyX', 'KeyA']);
  const SHORTCUT_KEYS = new Set(['c', 'v', 'x', 'a']);

  function isClipboardShortcut(e) {
    const key = (e.key || '').toLowerCase();
    const mod = e.ctrlKey || e.metaKey;
    if (mod && !e.altKey && (SHORTCUT_CODES.has(e.code) || SHORTCUT_KEYS.has(key))) {
      return true; // Ctrl/Cmd + C, V, X, A (and Ctrl+Shift+V)
    }
    if (key === 'insert' && (e.ctrlKey || e.shiftKey)) return true; // Ctrl+Ins / Shift+Ins
    if (key === 'delete' && e.shiftKey) return true; // Shift+Del (cut)
    return false;
  }

  const eventTarget = (e) => (e.composedPath && e.composedPath()[0]) || e.target;
  const elementOf = (node) => (node && node.nodeType === 1 ? node : (node && node.parentElement) || null);
  const isOurs = (el) => Boolean(el && (el.tagName === 'CPC-UI' || el.tagName === 'CPC-OVERLAY'));

  function selectedText(target) {
    if (target && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT')) {
      try {
        const a = target.selectionStart;
        const b = target.selectionEnd;
        if (a != null && b != null && b > a) return target.value.slice(a, b);
      } catch {}
    }
    return String(window.getSelection() || '');
  }

  let lastContext = null;

  function shield(e) {
    // __cpcBypass is set briefly by CPC's own copy helpers.
    if (!state.active || window.__cpcBypass) return;
    if (e.type === 'contextmenu') {
      lastContext = { x: e.clientX, y: e.clientY, target: eventTarget(e), time: Date.now() };
    }
    e.stopImmediatePropagation();

    if (e.type === 'copy' || e.type === 'cut') queueScrambleCheck(e);

    // When CPC is switched on in a page that is already open, a page listener
    // added on window (capture) before ours may already have cancelled the
    // event. In that case do the copy / paste ourselves.
    if (!e.defaultPrevented || !e.clipboardData) return;
    if (e.type === 'copy') {
      const text = selectedText(e.target);
      if (text) e.clipboardData.setData('text/plain', text);
    } else if (e.type === 'paste') {
      const text = e.clipboardData.getData('text/plain');
      if (text) document.execCommand('insertText', false, text);
    }
  }

  function shieldKeys(e) {
    if (state.active && isClipboardShortcut(e)) e.stopImmediatePropagation();
  }

  function shieldBeforeInput(e) {
    if (state.active && BLOCKED_INPUT_TYPES.has(e.inputType)) e.stopImmediatePropagation();
  }

  // Right button: sites that block right-click often do it (and pop up their
  // "Right click disabled!" alert) from mousedown / mouseup, not contextmenu.
  function shieldRightButton(e) {
    if (state.active && e.isTrusted && e.button === 2) e.stopImmediatePropagation();
  }

  // -------------------------------------------------------------------------
  // Invisible layers over text
  // -------------------------------------------------------------------------

  const CONTROL_SELECTOR =
    'a[href],button,input,select,textarea,label,summary,video,audio,canvas,iframe,embed,object,' +
    '[draggable="true"],[role="button"],[role="link"],[role="slider"],[role="scrollbar"],[role="tab"],' +
    '[role="menuitem"],[role="checkbox"],[role="switch"],[role="option"],[contenteditable]:not([contenteditable="false"])';
  const POPUP_SELECTOR = '[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"],[role="tooltip"],[aria-modal="true"]';
  const MEDIA_SELECTOR = 'img,svg,video,canvas,iframe,picture,input,textarea,select,button,object,embed';
  const PLAIN_CURSORS = new Set(['auto', 'default', 'text', '']);

  function alphaOf(color) {
    if (!color || color === 'transparent') return 0;
    const m = /rgba?\(([^)]+)\)/.exec(color);
    if (!m) return 1;
    const parts = m[1].split(/[\s,/]+/).filter(Boolean);
    return parts.length >= 4 ? parseFloat(parts[3]) : 1;
  }

  function hasVisibleBorder(cs) {
    for (const side of ['Top', 'Right', 'Bottom', 'Left']) {
      if (
        parseFloat(cs[`border${side}Width`]) > 0 &&
        cs[`border${side}Style`] !== 'none' &&
        alphaOf(cs[`border${side}Color`]) > 0.05
      ) {
        return true;
      }
    }
    return false;
  }

  function hasPseudoContent(el, which) {
    const content = getComputedStyle(el, which).content;
    return content && content !== 'none' && content !== 'normal' && content !== '""';
  }

  // Cheaper than textContent on big containers: stops at the first real text.
  function hasAnyText(el) {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(), i = 0; n; n = walker.nextNode(), i++) {
      if (n.data.trim() || i > 2000) return true;
    }
    return false;
  }

  // An element that paints nothing (or nearly nothing) and has no content of
  // its own: the classic transparent layer put over text to block selection.
  function looksLikeInvisibleLayer(el) {
    if (!el || el === document.documentElement || el === document.body || isOurs(el)) return false;
    if (hasAnyText(el)) return false;
    if (el.closest(CONTROL_SELECTOR) || el.closest(POPUP_SELECTOR)) return false;
    const parent = el.parentElement;
    if (parent && parent.querySelector(`:scope > :is(${POPUP_SELECTOR})`)) return false; // menu / dialog backdrop

    const cs = getComputedStyle(el);
    if (!PLAIN_CURSORS.has(cs.cursor)) return false; // clickable
    const opacity = parseFloat(cs.opacity);

    if (el.tagName === 'IMG') {
      return opacity <= 0.05 || (el.complete && el.naturalWidth <= 3 && el.naturalHeight <= 3);
    }
    if (el.querySelector(MEDIA_SELECTOR)) return false;
    if (opacity <= 0.05) return true;
    if (alphaOf(cs.backgroundColor) > 0.05) return false;
    const bg = cs.backgroundImage;
    if (bg && bg !== 'none' && !/blank|spacer|transparent|pixel|clear|trans|empty|1x1/i.test(bg)) return false;
    if (hasVisibleBorder(cs) || (cs.boxShadow && cs.boxShadow !== 'none')) return false;
    if (cs.backdropFilter && cs.backdropFilter !== 'none') return false;
    if (hasPseudoContent(el, '::before') || hasPseudoContent(el, '::after')) return false;
    return true;
  }

  function hasOwnTextAt(el, x, y) {
    if (!el || !el.childNodes) return false;
    let checked = 0;
    for (const node of el.childNodes) {
      if (node.nodeType !== 3 || !node.data.trim()) continue;
      if (++checked > 200) break;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const r of range.getClientRects()) {
        if (x >= r.left - 1 && x <= r.right + 1 && y >= r.top - 1 && y <= r.bottom + 1) return true;
      }
    }
    return false;
  }

  function markPassThrough(el) {
    el.setAttribute('data-cpc-passthrough', '');
  }

  // Automatic: make invisible layers over text at (x, y) click-through.
  function fixOverlayAt(x, y) {
    let stack;
    try {
      stack = document.elementsFromPoint(x, y);
    } catch {
      return false;
    }
    const top = stack[0];
    if (!top || hasOwnTextAt(top, x, y) || !looksLikeInvisibleLayer(top)) return false;
    for (let i = 1; i < stack.length && i < 30; i++) {
      const el = stack[i];
      if (top.contains(el) || !hasOwnTextAt(el, x, y)) continue;
      // Text underneath that isn't part of the layer: the layer covers it.
      for (let j = 0; j < i; j++) {
        const layer = stack[j];
        if (!layer.contains(el) && looksLikeInvisibleLayer(layer)) markPassThrough(layer);
      }
      return true;
    }
    return false;
  }

  // Manual ("Remove invisible layer here"): everything stacked above the text
  // at (x, y) becomes click-through, and text with pointer-events: none gets
  // its pointer events back.
  function removeLayersAt(x, y) {
    const root = document.documentElement;
    let stack;
    root.setAttribute('data-cpc-probe', ''); // unlock.css: every element hit-testable
    try {
      stack = document.elementsFromPoint(x, y);
    } finally {
      root.removeAttribute('data-cpc-probe');
    }
    const textIndex = stack.findIndex((el) => hasOwnTextAt(el, x, y));
    if (textIndex < 0) return 0;
    const textEl = stack[textIndex];
    let count = 0;
    for (let i = 0; i < textIndex; i++) {
      const el = stack[i];
      if (el.contains(textEl) || isOurs(el)) continue;
      markPassThrough(el);
      count++;
    }
    if (getComputedStyle(textEl).pointerEvents === 'none') {
      let top = textEl;
      while (top.parentElement && getComputedStyle(top.parentElement).pointerEvents === 'none') top = top.parentElement;
      textEl.setAttribute('data-cpc-pointer', '');
      top.setAttribute('data-cpc-pointer', '');
      count++;
    }
    return count;
  }

  // -------------------------------------------------------------------------
  // Drag-to-select when the page cancels the mouse press
  // -------------------------------------------------------------------------

  let drag = null;
  let lastHover = 0;

  function isFieldOrEditable(el) {
    if (!el) return false;
    return el.isContentEditable || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT';
  }

  function isControlAt(x, y) {
    const el = document.elementFromPoint(x, y);
    if (!el) return true;
    if (el.closest(CONTROL_SELECTOR) || el.closest('img,svg')) return true;
    return !PLAIN_CURSORS.has(getComputedStyle(el).cursor);
  }

  function caretAt(x, y) {
    if (document.caretPositionFromPoint) {
      const p = document.caretPositionFromPoint(x, y);
      if (p && p.offsetNode) return { node: p.offsetNode, offset: p.offset };
    }
    const r = document.caretRangeFromPoint && document.caretRangeFromPoint(x, y);
    return r ? { node: r.startContainer, offset: r.startOffset } : null;
  }

  function pointIsOnText(node, x, y) {
    if (!node || node.nodeType !== 3) return false;
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const r of range.getClientRects()) {
      if (x >= r.left - 2 && x <= r.right + 2 && y >= r.top - 2 && y <= r.bottom + 2) return true;
    }
    return false;
  }

  function nativeSelectionBlocked(d) {
    if (d.covered) return true;
    if (!d.mouse) return d.pointer.defaultPrevented; // mousedown suppressed by a cancelled pointerdown
    return d.mouse.defaultPrevented;
  }

  function onPointerDown(e) {
    drag = null;
    if (!state.active || !e.isTrusted || e.pointerType !== 'mouse' || e.button !== 0) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const target = elementOf(eventTarget(e));
    if (isOurs(target) || isFieldOrEditable(target)) return;
    const covered = fixOverlayAt(e.clientX, e.clientY);
    drag = {
      x: e.clientX,
      y: e.clientY,
      shift: e.shiftKey,
      covered,
      pointer: e,
      mouse: null,
      clicks: 1,
      started: false,
      anchor: null,
    };
  }

  function onMouseDown(e) {
    if (drag && e.isTrusted && e.button === 0) {
      drag.mouse = e;
      drag.clicks = e.detail || 1;
    }
  }

  function currentAnchor() {
    const s = window.getSelection();
    return s && s.rangeCount ? { node: s.anchorNode, offset: s.anchorOffset } : null;
  }

  function onPointerMove(e) {
    if (!state.active || !e.isTrusted) return;
    if (!drag) {
      if (!e.buttons && e.pointerType === 'mouse' && e.timeStamp - lastHover > 150) {
        lastHover = e.timeStamp;
        fixOverlayAt(e.clientX, e.clientY);
      }
      return;
    }
    if (!(e.buttons & 1)) {
      drag = null;
      return;
    }
    if (!drag.started) {
      if (Math.abs(e.clientX - drag.x) + Math.abs(e.clientY - drag.y) < 5) return;
      if (!nativeSelectionBlocked(drag) || isControlAt(drag.x, drag.y)) {
        drag = null;
        return;
      }
      const start = caretAt(drag.x, drag.y);
      if (!start || !pointIsOnText(start.node, drag.x, drag.y) || isFieldOrEditable(elementOf(start.node))) {
        drag = null;
        return;
      }
      drag.anchor = (drag.shift && currentAnchor()) || start;
      drag.started = true;
    }
    const focus = caretAt(e.clientX, e.clientY);
    if (focus) {
      try {
        window.getSelection().setBaseAndExtent(drag.anchor.node, drag.anchor.offset, focus.node, focus.offset);
      } catch {}
    }
    // Scroll when dragging near the top or bottom edge, like native selection.
    const edge = 24;
    if (e.clientY < edge) window.scrollBy(0, -Math.ceil((edge - e.clientY) / 2) - 4);
    else if (e.clientY > window.innerHeight - edge) {
      window.scrollBy(0, Math.ceil((e.clientY - (window.innerHeight - edge)) / 2) + 4);
    }
  }

  function selectWordAt(x, y) {
    const c = caretAt(x, y);
    if (!c || c.node.nodeType !== 3) return;
    const text = c.node.data;
    let pick = null;
    if (typeof Intl.Segmenter === 'function') {
      for (const s of new Intl.Segmenter(undefined, { granularity: 'word' }).segment(text)) {
        const a = s.index;
        const b = a + s.segment.length;
        if (c.offset < a) break;
        if (c.offset <= b && (!pick || (s.isWordLike && !pick.word))) pick = { a, b, word: s.isWordLike };
      }
    }
    if (pick) window.getSelection().setBaseAndExtent(c.node, pick.a, c.node, pick.b);
  }

  function selectBlockAt(x, y) {
    const c = caretAt(x, y);
    let el = c && elementOf(c.node);
    while (el && el !== document.body && getComputedStyle(el).display.startsWith('inline')) el = el.parentElement;
    if (!el) return;
    const range = document.createRange();
    range.selectNodeContents(el);
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(range);
  }

  function onPointerUp(e) {
    const d = drag;
    drag = null;
    if (!d || !state.active || !e.isTrusted || e.button !== 0 || d.started) return;
    if (!nativeSelectionBlocked(d) || isControlAt(d.x, d.y)) return;
    const start = caretAt(d.x, d.y);
    if (!start || !pointIsOnText(start.node, d.x, d.y)) return;
    if (d.clicks === 2) selectWordAt(d.x, d.y);
    else if (d.clicks >= 3) selectBlockAt(d.x, d.y);
    else if (d.shift) {
      const a = currentAnchor();
      if (a) window.getSelection().setBaseAndExtent(a.node, a.offset, start.node, start.offset);
    } else {
      // A plain click on text clears the selection, as it would normally.
      const s = window.getSelection();
      if (s && s.rangeCount && !s.isCollapsed) s.removeAllRanges();
    }
  }

  // -------------------------------------------------------------------------
  // Scrambled fonts: copied text full of private-use characters
  // -------------------------------------------------------------------------

  const PUA_RE = /[-]|[\u{F0000}-\u{FFFFD}]|[\u{100000}-\u{10FFFD}]/gu;

  function looksScrambled(text) {
    const chars = [...text.replace(/\s+/g, '')];
    if (chars.length < 2) return false;
    const pua = (text.match(PUA_RE) || []).length;
    return pua >= 2 && (pua >= 3 || pua / chars.length > 0.2);
  }

  function queueScrambleCheck(e) {
    const text = selectedText(e.target);
    if (!text || !looksScrambled(text)) return;
    setTimeout(() => {
      toast('This text uses a scrambled font, so what you copied is probably garbled.', {
        action: 'Copy as shown (OCR)',
        onAction: () => chrome.runtime.sendMessage({ type: 'cpc:ocrSelection' }).catch(() => {}),
        timeout: 12000,
      });
    }, 0);
  }

  // -------------------------------------------------------------------------
  // Small on-page notices (closed shadow root, so the page's CSS can't reach)
  // -------------------------------------------------------------------------

  const TOAST_CSS = `
    :host { all: initial; }
    .toast { display: flex; align-items: center; gap: 10px; max-width: 380px; padding: 10px 12px;
      border-radius: 10px; background: #18181b; color: #fafafa; box-shadow: 0 6px 24px rgb(0 0 0 / .3);
      font: 13px/1.4 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
    .msg { flex: 1; }
    button { font: inherit; border: 0; border-radius: 6px; cursor: pointer; }
    .action { padding: 5px 10px; background: #16a34a; color: #fff; font-weight: 600; white-space: nowrap; }
    .close { padding: 2px 6px; background: transparent; color: #a1a1aa; font-size: 16px; line-height: 1; }
    .close:hover { color: #fff; }
  `;
  let toastUi = null;

  function setImportant(el, styles) {
    for (const [k, v] of Object.entries(styles)) el.style.setProperty(k, v, 'important');
  }

  function toast(message, { action, onAction, timeout = 6000 } = {}) {
    if (window !== window.top && !document.hasFocus()) return; // keep it to the frame in use
    if (!toastUi || !toastUi.host.isConnected) {
      const host = document.createElement('cpc-ui');
      setImportant(host, {
        all: 'initial',
        position: 'fixed',
        right: '16px',
        bottom: '16px',
        'z-index': '2147483647',
        display: 'block',
      });
      const root = host.attachShadow({ mode: 'closed' });
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(TOAST_CSS);
      root.adoptedStyleSheets = [sheet];
      (document.documentElement || document.body).append(host);
      toastUi = { host, root, timer: 0 };
    }
    const { root } = toastUi;
    clearTimeout(toastUi.timer);
    const box = document.createElement('div');
    box.className = 'toast';
    box.setAttribute('role', 'status');
    const msg = document.createElement('span');
    msg.className = 'msg';
    msg.textContent = message;
    box.append(msg);
    const close = () => toastUi && toastUi.host.remove();
    if (action) {
      const btn = document.createElement('button');
      btn.className = 'action';
      btn.textContent = action;
      // Keep the page's text selection when the button is pressed.
      btn.addEventListener('mousedown', (e) => e.preventDefault());
      btn.addEventListener('click', () => {
        close();
        onAction && onAction();
      });
      box.append(btn);
    }
    const x = document.createElement('button');
    x.className = 'close';
    x.textContent = '×';
    x.setAttribute('aria-label', 'Dismiss');
    x.addEventListener('mousedown', (e) => e.preventDefault());
    x.addEventListener('click', close);
    box.append(x);
    root.replaceChildren(box);
    toastUi.timer = setTimeout(close, timeout);
  }

  // -------------------------------------------------------------------------
  // Copy helper and canvas text (recorded by content/main.js)
  // -------------------------------------------------------------------------

  function copyText(text) {
    let ok = false;
    const onCopy = (e) => {
      e.stopImmediatePropagation();
      e.preventDefault();
      e.clipboardData.setData('text/plain', text);
      ok = true;
    };
    window.__cpcBypass = true;
    window.addEventListener('copy', onCopy, true);
    try {
      document.execCommand('copy');
    } catch {
    } finally {
      window.removeEventListener('copy', onCopy, true);
      window.__cpcBypass = false;
    }
    if (!ok && navigator.clipboard) navigator.clipboard.writeText(text).catch(() => {});
    return ok;
  }

  function canvasTextFromPage(canvas) {
    let text = '';
    const onReply = (e) => {
      if (typeof e.detail === 'string') text = e.detail;
    };
    window.addEventListener('cpc:canvas-reply', onReply, true);
    try {
      canvas.dispatchEvent(new CustomEvent('cpc:canvas-text', { bubbles: true, composed: true }));
    } finally {
      window.removeEventListener('cpc:canvas-reply', onReply, true);
    }
    return text;
  }

  // Rect of an element in the top-level page's viewport (same-origin frames
  // only; null when a cross-origin frame is in the way).
  function rectInTop(rect) {
    let x = rect.left;
    let y = rect.top;
    let w = window;
    try {
      while (w !== w.top) {
        const fe = w.frameElement;
        if (!fe) return null;
        const fr = fe.getBoundingClientRect();
        const cs = fe.ownerDocument.defaultView.getComputedStyle(fe);
        x += fr.left + fe.clientLeft + parseFloat(cs.paddingLeft || 0);
        y += fr.top + fe.clientTop + parseFloat(cs.paddingTop || 0);
        w = w.parent;
      }
      return { x, y, w: rect.width, h: rect.height, vw: w.innerWidth, vh: w.innerHeight };
    } catch {
      return null;
    }
  }

  function grabAtContext() {
    const c = lastContext;
    if (!c || Date.now() - c.time > 120000) return { snip: true };
    let canvas = c.target instanceof HTMLCanvasElement ? c.target : null;
    if (!canvas) {
      try {
        canvas = document.elementsFromPoint(c.x, c.y).find((el) => el instanceof HTMLCanvasElement) || null;
      } catch {}
    }
    if (!canvas) return { snip: true };

    const text = canvasTextFromPage(canvas).trim();
    if (text) {
      copyText(text);
      const lines = text.split('\n').length;
      toast(`Copied the canvas text (${lines} line${lines === 1 ? '' : 's'}).`);
      return { done: true };
    }
    try {
      return { dataUrl: canvas.toDataURL('image/png') };
    } catch {
      // A canvas with cross-origin images can't be read; use a screenshot.
    }
    const r = rectInTop(canvas.getBoundingClientRect());
    return r ? { rect: { x: r.x, y: r.y, w: r.w, h: r.h }, vw: r.vw, vh: r.vh } : { snip: true };
  }

  function unblockAtContext() {
    const c = lastContext;
    if (!c) return { count: 0 };
    const count = removeLayersAt(c.x, c.y);
    toast(
      count
        ? `Removed ${count} layer${count === 1 ? '' : 's'} over the text here. Try selecting it again.`
        : 'CPC found no layer over text at that spot.'
    );
    return { count };
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!state.active || sender.id !== chrome.runtime.id) return false;
    switch (msg && msg.type) {
      case 'cpc:grab':
        sendResponse(grabAtContext());
        break;
      case 'cpc:unblockLayer':
        sendResponse(unblockAtContext());
        break;
      case 'cpc:toast':
        toast(String(msg.text || ''));
        sendResponse({ ok: true });
        break;
    }
    return false;
  });

  // -------------------------------------------------------------------------
  // Listeners
  // -------------------------------------------------------------------------

  for (const type of BLOCKED_EVENTS) listen(type, shield);
  for (const type of ['keydown', 'keypress', 'keyup']) listen(type, shieldKeys);
  listen('beforeinput', shieldBeforeInput);
  listen('pointerdown', onPointerDown);
  listen('mousedown', onMouseDown);
  listen('pointermove', onPointerMove);
  listen('pointerup', onPointerUp);
  for (const type of ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'auxclick']) listen(type, shieldRightButton);

  // -------------------------------------------------------------------------
  // On / off
  // -------------------------------------------------------------------------

  function tellMainWorld(command) {
    window.dispatchEvent(new CustomEvent('cpc:main', { detail: command }));
  }

  function requestCss() {
    // The stylesheet is inserted by the background worker with cssOrigin
    // "USER", so its !important rules beat the page's own !important rules.
    try {
      chrome.runtime.sendMessage({ type: 'cpc:css' }).catch(() => {});
      state.cssRequested = true;
    } catch {
      // Extension was reloaded or removed; nothing to do.
    }
  }

  function setActive(value) {
    const next = Boolean(value);
    const changed = next !== state.active;
    state.active = next;
    if (next) {
      tellMainWorld('on');
      if (changed || !state.cssRequested) requestCss();
      return;
    }
    if (changed) {
      tellMainWorld('off');
      drag = null;
      state.cssRequested = false;
      if (toastUi) toastUi.host.remove();
      for (const el of document.querySelectorAll('[data-cpc-passthrough],[data-cpc-pointer]')) {
        el.removeAttribute('data-cpc-passthrough');
        el.removeAttribute('data-cpc-pointer');
      }
    }
  }

  // Is this frame inside a page the user has unlocked?
  async function insideUnlockedPage() {
    const origins = location.ancestorOrigins;
    if (!origins || !origins.length) return false;
    let host;
    try {
      const u = new URL(origins[origins.length - 1]);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
      host = u.hostname;
    } catch {
      return false;
    }
    const { sites = [], allSites = false, embeds = true } = await chrome.storage.local.get([
      'sites',
      'allSites',
      'embeds',
    ]);
    return embeds !== false && (allSites || sites.includes(host));
  }

  window.__cpcUnlock = { setActive, isActive: () => state.active };

  if (embed) {
    // Shield right away (page scripts are about to run), then check the
    // top-level site; switch off again if it isn't unlocked.
    state.active = true;
    insideUnlockedPage()
      .then((ok) => {
        if (!ok) {
          state.active = false;
          return;
        }
        tellMainWorld('on');
        requestCss();
      })
      .catch(() => {
        state.active = false;
      });
  } else {
    setActive(true);
  }
})();
