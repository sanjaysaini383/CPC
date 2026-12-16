// CPC background service worker.
// - Keeps the dynamic content-script registrations in sync with the settings,
//   so the unlock scripts run at document_start, before the page's own
//   scripts can install their blockers. That includes frames from other sites
//   embedded in an unlocked page.
// - Applies / removes the unlock live on the current tab when toggled.
// - Force paste, typed paste and force copy (context menu + shortcuts).
// - Text recognition (OCR) for images, canvas, scrambled fonts and any area
//   of the screen, shown in an overlay on the page or in a tab of its own.
// - Tells the popup why CPC can't run on a page (Chrome pages, Web Store,
//   PDF viewer, admin policy...).

const UNLOCK_JS = 'content/unlock.js';
const MAIN_JS = 'content/main.js';
const EMBED_FLAG_JS = 'content/embed-flag.js';
const UNLOCK_CSS = 'content/unlock.css';
const OCR_PAGE = 'ocr/ocr.html';
const HOST_RE = /^[a-z0-9.-]+$/i;

const SCRIPT_IDS = {
  unlock: 'cpc-unlock', // unlocked sites, isolated world
  main: 'cpc-main', // unlocked sites, page world
  embed: 'cpc-embed', // frames from other sites inside unlocked pages, isolated world
  embedMain: 'cpc-embed-main', // same, page world
};

const MENU = {
  forcePaste: 'cpc-force-paste',
  typePaste: 'cpc-type-paste',
  forceCopy: 'cpc-force-copy',
  copyAsShown: 'cpc-copy-as-shown',
  ocrImage: 'cpc-ocr-image',
  grab: 'cpc-grab-text',
  unblock: 'cpc-unblock-layer',
};

const DEFAULTS = { sites: [], allSites: false, embeds: true, typeDelay: 15, ocrLang: 'eng' };

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

async function getSettings() {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULTS));
  return { ...DEFAULTS, ...stored };
}

function hostFromUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.hostname : null;
  } catch {
    return null;
  }
}

function isScriptableUrl(url) {
  try {
    return ['http:', 'https:', 'file:'].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

async function isUrlEnabled(url) {
  if (!url || !isScriptableUrl(url)) return false;
  const { sites, allSites } = await getSettings();
  if (allSites) return true;
  const host = hostFromUrl(url);
  return Boolean(host && sites.includes(host));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Dynamic content-script registration
// ---------------------------------------------------------------------------

let syncChain = Promise.resolve();

function syncRegistration() {
  syncChain = syncChain.then(doSync).catch((err) => console.error('[CPC] sync failed:', err));
  return syncChain;
}

async function doSync() {
  const { sites, allSites, embeds } = await getSettings();
  const hostPatterns = sites.filter((h) => HOST_RE.test(h)).map((h) => `*://${h}/*`);
  const matches = allSites ? ['<all_urls>'] : hostPatterns;
  const base = {
    runAt: 'document_start',
    allFrames: true,
    matchOriginAsFallback: true,
    persistAcrossSessions: true,
  };

  const wanted = [];
  if (matches.length) {
    wanted.push({ ...base, id: SCRIPT_IDS.unlock, js: [UNLOCK_JS], matches, world: 'ISOLATED' });
    wanted.push({ ...base, id: SCRIPT_IDS.main, js: [MAIN_JS], matches, world: 'MAIN' });
  }
  // Frames from other sites inside an unlocked page (a text box embedded from
  // another domain, for example). This registration matches every frame; the
  // scripts check the top-level site themselves and stay idle elsewhere.
  if (!allSites && embeds && hostPatterns.length) {
    const embedBase = { ...base, matches: ['<all_urls>'], excludeMatches: hostPatterns };
    wanted.push({ ...embedBase, id: SCRIPT_IDS.embed, js: [EMBED_FLAG_JS, UNLOCK_JS], world: 'ISOLATED' });
    wanted.push({ ...embedBase, id: SCRIPT_IDS.embedMain, js: [EMBED_FLAG_JS, MAIN_JS], world: 'MAIN' });
  }

  const existing = await chrome.scripting.getRegisteredContentScripts();
  const existingIds = new Set(existing.map((s) => s.id));
  const wantedIds = new Set(wanted.map((s) => s.id));
  const stale = [...existingIds].filter((id) => !wantedIds.has(id));
  if (stale.length) await chrome.scripting.unregisterContentScripts({ ids: stale });
  const update = wanted.filter((s) => existingIds.has(s.id));
  const add = wanted.filter((s) => !existingIds.has(s.id));
  if (update.length) await chrome.scripting.updateContentScripts(update);
  if (add.length) await chrome.scripting.registerContentScripts(add);

  updateUnlockedOnlyMenus(allSites, hostPatterns);
}

// ---------------------------------------------------------------------------
// Live apply / remove on an open tab (so the user doesn't have to reload)
// ---------------------------------------------------------------------------

async function applyToTab(tabId, enable) {
  try {
    if (enable) {
      await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        files: [MAIN_JS],
        world: 'MAIN',
        injectImmediately: true,
      });
      await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        files: [UNLOCK_JS],
        injectImmediately: true,
      });
    } else {
      await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: () => window.__cpcUnlock?.setActive(false),
      });
      await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        world: 'MAIN',
        func: () => window[Symbol.for('cpc.main')]?.setActive(false),
      });
      await chrome.scripting.removeCSS({
        target: { tabId, allFrames: true },
        files: [UNLOCK_CSS],
        origin: 'USER',
      });
    }
  } catch (err) {
    // Restricted pages (chrome://, Web Store, PDF viewer...) can't be scripted.
    console.warn('[CPC] could not update tab', tabId, err?.message || err);
  }
}

async function setSiteEnabled(host, enabled, tabId) {
  if (!host || !HOST_RE.test(host)) throw new Error('Unsupported site');
  const { sites, allSites } = await getSettings();
  const next = new Set(sites);
  if (enabled) next.add(host);
  else next.delete(host);
  await chrome.storage.local.set({ sites: [...next].sort() });
  await syncRegistration();
  if (tabId != null) await applyToTab(tabId, enabled || allSites);
  await refreshBadges();
}

async function setAllSites(enabled, tabId) {
  await chrome.storage.local.set({ allSites: Boolean(enabled) });
  await syncRegistration();
  if (tabId != null) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab?.url) await applyToTab(tabId, await isUrlEnabled(tab.url));
  }
  await refreshBadges();
}

async function setEmbeds(enabled) {
  await chrome.storage.local.set({ embeds: Boolean(enabled) });
  await syncRegistration();
}

// ---------------------------------------------------------------------------
// Toolbar badge ("ON" when the current site is unlocked)
// ---------------------------------------------------------------------------

async function updateBadge(tabId, url) {
  const on = await isUrlEnabled(url);
  await chrome.action.setBadgeBackgroundColor({ tabId, color: '#16a34a' }).catch(() => {});
  await chrome.action.setBadgeText({ tabId, text: on ? 'ON' : '' }).catch(() => {});
}

async function refreshBadges() {
  const tabs = await chrome.tabs.query({ active: true });
  await Promise.all(tabs.map((t) => updateBadge(t.id, t.url)));
}

// Brief "!" on the toolbar icon when a shortcut or menu action fails.
async function flashError(tab, message) {
  console.warn('[CPC]', message);
  if (!tab?.id) return;
  await chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: '#dc2626' }).catch(() => {});
  await chrome.action.setBadgeText({ tabId: tab.id, text: '!' }).catch(() => {});
  await chrome.action.setTitle({ tabId: tab.id, title: `CPC: ${message}` }).catch(() => {});
  setTimeout(() => {
    const title = chrome.runtime.getManifest().action?.default_title || 'CPC';
    chrome.action.setTitle({ tabId: tab.id, title }).catch(() => {});
    chrome.tabs.get(tab.id).then((t) => updateBadge(t.id, t.url), () => {});
  }, 4000);
}

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab) updateBadge(tab.id, tab.url);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url || changeInfo.status === 'loading') updateBadge(tabId, tab.url);
});

// ---------------------------------------------------------------------------
// Force paste / typed paste / force copy (run inside the page)
// These functions are serialized and injected, so they must be self-contained.
// ---------------------------------------------------------------------------

// typeDelay: null pastes in one go; a number (ms) types the text one character
// at a time, for sites that reject text arriving all at once.
async function cpcForcePaste(requireFocus, typeDelay) {
  const deepActive = () => {
    let el = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    return el;
  };
  const TEXT_TYPES = ['text', 'search', 'url', 'tel', 'email', 'password', 'number'];
  const isTextField = (el) =>
    !!el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && TEXT_TYPES.includes(el.type)));
  const isEditable = (el) => isTextField(el) || !!el?.isContentEditable;

  if (requireFocus && !document.hasFocus()) return { skipped: true };
  const el = deepActive();
  if (!isEditable(el)) {
    if (requireFocus) return { skipped: true };
    window.alert('CPC: click inside a text box first, then try again.');
    return { ok: false, reason: 'no-editable' };
  }
  if (el.readOnly || el.disabled) {
    window.alert('CPC: this field is read-only or disabled.');
    return { ok: false, reason: 'readonly' };
  }

  // Remember the caret, since a prompt() would move focus away.
  const field = isTextField(el);
  let selStart = null;
  let selEnd = null;
  let range = null;
  if (field) {
    try {
      selStart = el.selectionStart;
      selEnd = el.selectionEnd;
    } catch {}
  } else {
    const s = window.getSelection();
    if (s && s.rangeCount) range = s.getRangeAt(0).cloneRange();
  }

  let text = null;
  try {
    text = await navigator.clipboard.readText();
  } catch {}
  if (!text) {
    text = window.prompt(
      'CPC could not read the clipboard directly.\n' +
        'Paste your text below (Ctrl+V) and press OK. It will be inserted into the field.',
      ''
    );
  }
  if (!text) return { ok: false, reason: 'cancelled' };

  el.focus({ preventScroll: true });
  if (field && selStart != null) {
    try {
      el.setSelectionRange(selStart, selEnd);
    } catch {}
  } else if (range) {
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(range);
  }

  // Insert at the caret, replacing any selection.
  const insertViaValue = (chunk) => {
    let start = null;
    let end = null;
    try {
      start = el.selectionStart;
      end = el.selectionEnd;
    } catch {}
    if (start == null) start = end = el.value.length;
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, el.value.slice(0, start) + chunk + el.value.slice(end));
    try {
      el.setSelectionRange(start + chunk.length, start + chunk.length);
    } catch {}
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: chunk }));
    return true;
  };
  const insertViaRange = (chunk) => {
    const s = window.getSelection();
    if (!s || !s.rangeCount) return false;
    const r = s.getRangeAt(0);
    r.deleteContents();
    const node = document.createTextNode(chunk);
    r.insertNode(node);
    r.setStartAfter(node);
    r.collapse(true);
    s.removeAllRanges();
    s.addRange(r);
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: chunk }));
    return true;
  };
  // insertText behaves like typing: sites see inputType "insertText", not a
  // paste, and frameworks such as React pick up the change.
  const insert = (chunk) => {
    if (chunk === '\n' && !field) {
      try {
        if (document.execCommand('insertParagraph')) return true;
      } catch {}
    }
    try {
      if (document.execCommand('insertText', false, chunk)) return true;
    } catch {}
    return field ? insertViaValue(chunk) : insertViaRange(chunk);
  };

  const typing = typeof typeDelay === 'number' && typeDelay >= 0;
  if (!typing) {
    const ok = insert(text);
    if (ok && field) el.dispatchEvent(new Event('change', { bubbles: true }));
    return ok ? { ok: true } : { ok: false, reason: 'insert-failed' };
  }

  // ---- Typed paste -------------------------------------------------------
  text = text.replace(/\r\n?/g, '\n');
  if (el.tagName === 'INPUT') text = text.replace(/\n+/g, ' ');
  const units =
    typeof Intl.Segmenter === 'function'
      ? Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text), (s) => s.segment)
      : Array.from(text);

  if (window.__cpcTyping) window.__cpcTyping.stop();
  let stopped = false;
  let why = '';
  const run = { stop: () => (stopped = true) };
  window.__cpcTyping = run;
  const onKey = (e) => {
    if (e.key === 'Escape' && e.isTrusted) {
      stopped = true;
      why = 'Stopped.';
    }
  };
  window.addEventListener('keydown', onKey, true);

  // Progress badge in a closed shadow root.
  const host = document.createElement('cpc-ui');
  const setImportant = (node, styles) => {
    for (const [k, v] of Object.entries(styles)) node.style.setProperty(k, v, 'important');
  };
  setImportant(host, { all: 'initial', position: 'fixed', right: '16px', bottom: '16px', 'z-index': '2147483647' });
  const label = document.createElement('div');
  setImportant(label, {
    padding: '8px 12px',
    'border-radius': '10px',
    background: '#18181b',
    color: '#fafafa',
    font: '13px/1.4 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
    'box-shadow': '0 6px 24px rgb(0 0 0 / .3)',
  });
  host.attachShadow({ mode: 'closed' }).append(label);
  (document.documentElement || document.body).append(host);

  let done = 0;
  let failed = false;
  try {
    for (const unit of units) {
      if (stopped) break;
      if (deepActive() !== el) {
        why = 'Stopped: the text box lost focus.';
        break;
      }
      if (!insert(unit)) {
        failed = true;
        why = 'Stopped: the text box refused the text.';
        break;
      }
      done++;
      if (done === 1 || done % 5 === 0 || done === units.length) {
        label.textContent = `CPC is typing… ${done}/${units.length} · Esc to stop`;
      }
      await new Promise((r) => setTimeout(r, typeDelay));
    }
  } finally {
    window.removeEventListener('keydown', onKey, true);
    if (window.__cpcTyping === run) window.__cpcTyping = null;
    if (field) el.dispatchEvent(new Event('change', { bubbles: true }));
    label.textContent = why ? `${why} Typed ${done} of ${units.length}.` : `CPC typed ${done} characters.`;
    setTimeout(() => host.remove(), why ? 3500 : 1500);
  }
  return { ok: !failed, typed: done, total: units.length };
}

async function cpcForceCopy(fallbackText) {
  let el = document.activeElement;
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;

  let text = '';
  if (el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT')) {
    try {
      const a = el.selectionStart;
      const b = el.selectionEnd;
      if (a != null && b != null && b > a) text = el.value.slice(a, b);
    } catch {}
  }
  if (!text) text = String(window.getSelection() || '');
  if (!text) text = fallbackText || '';
  if (!text) return { ok: false, reason: 'nothing-selected' };

  try {
    await navigator.clipboard.writeText(text);
    return { ok: true, method: 'clipboard' };
  } catch {}

  // Fallback: trigger a copy and fill the clipboard ourselves, ahead of any
  // page handler that would replace or cancel it.
  let done = false;
  const onCopy = (e) => {
    e.stopImmediatePropagation();
    e.preventDefault();
    e.clipboardData.setData('text/plain', text);
    done = true;
  };
  window.__cpcBypass = true; // let our handler through unlock.js's shield
  window.addEventListener('copy', onCopy, true);
  try {
    document.execCommand('copy');
  } catch {
  } finally {
    window.removeEventListener('copy', onCopy, true);
    window.__cpcBypass = false;
  }
  if (done) return { ok: true, method: 'execCommand' };

  window.prompt('CPC: press Ctrl+C to copy the text, then OK.', text);
  return { ok: true, method: 'prompt' };
}

async function runInFrame(tabId, frameId, func, args) {
  try {
    await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, func, args });
  } catch (err) {
    console.warn('[CPC] could not run in page:', err?.message || err);
  }
}

// ---------------------------------------------------------------------------
// OCR (text recognition). The capture is taken here; the reading itself runs
// in ocr/ocr.html, which is shown over the page in an iframe, or in a tab of
// its own where pages can't be scripted (such as Chrome's PDF viewer).
// ---------------------------------------------------------------------------

const ocrJobs = new Map();

function pruneJobs() {
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [id, job] of ocrJobs) if (job.created < cutoff) ocrJobs.delete(id);
}

function captureErrorMessage(err) {
  const m = String(err?.message || err || '');
  if (/chrome:\/\/|chrome-extension:|cannot be scripted|gallery/i.test(m)) {
    return "Chrome doesn't let extensions capture this page.";
  }
  if (/policy/i.test(m)) return "Your organization's policy doesn't let extensions capture this page.";
  return `Couldn't capture the page (${m || 'unknown error'}).`;
}

// Injected into the top frame: shows ocr/ocr.html over the page.
function cpcShowOverlay(url) {
  if (window !== window.top || !document.documentElement) return false;
  try {
    window.__cpcOcrOverlay?.close();
  } catch {}
  const setImportant = (node, styles) => {
    for (const [k, v] of Object.entries(styles)) node.style.setProperty(k, v, 'important');
  };
  const host = document.createElement('cpc-overlay');
  setImportant(host, {
    all: 'initial',
    position: 'fixed',
    inset: '0',
    width: '100vw',
    height: '100vh',
    'z-index': '2147483647',
    display: 'block',
    margin: '0',
    padding: '0',
    border: '0',
    background: 'transparent',
  });
  const frame = document.createElement('iframe');
  frame.src = url;
  frame.allow = 'clipboard-write';
  frame.title = 'CPC: copy text from the screen';
  setImportant(frame, {
    display: 'block',
    width: '100%',
    height: '100%',
    border: '0',
    margin: '0',
    background: 'transparent',
    'color-scheme': 'normal',
  });
  host.attachShadow({ mode: 'closed' }).append(frame);
  const previousFocus = document.activeElement;
  document.documentElement.append(host);

  const api = {};
  const onMessage = (e) => {
    if (e.source === frame.contentWindow && e.data && e.data.cpcOcr === 'close') {
      e.stopImmediatePropagation();
      api.close();
    }
  };
  api.close = () => {
    window.removeEventListener('message', onMessage, true);
    host.remove();
    if (window.__cpcOcrOverlay === api) window.__cpcOcrOverlay = null;
    // Removing the focused frame leaves nothing focused, so keys like Ctrl+C would go nowhere
    // until the user clicks. Give focus back to the page, and to the field that had it.
    try {
      window.focus();
      if (previousFocus && previousFocus !== document.body && previousFocus.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    } catch {}
  };
  window.addEventListener('message', onMessage, true);
  window.__cpcOcrOverlay = api;
  frame.addEventListener('load', () => frame.focus(), { once: true });
  return true;
}

// job: { mode: 'snip' | 'rects' | 'image', rects?, vw?, vh?, srcUrl?, dataUrl?, capture? }
async function startOcr(tab, job) {
  if (!tab?.id) return { ok: false, error: 'No tab' };
  if (!job.capture) {
    try {
      job.capture = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    } catch (err) {
      // An image can still be read from its own file without a screenshot.
      if (job.mode !== 'image') return { ok: false, error: captureErrorMessage(err) };
    }
  }
  pruneJobs();
  const id = crypto.randomUUID();
  ocrJobs.set(id, { ...job, created: Date.now() });
  const url = `${chrome.runtime.getURL(OCR_PAGE)}#id=${id}`;

  let shown = false;
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id, frameIds: [0] },
      func: cpcShowOverlay,
      args: [url],
    });
    shown = res?.result === true;
  } catch {}
  if (!shown) {
    await chrome.tabs.create({ url: `${url}&view=tab`, index: tab.index + 1, openerTabId: tab.id });
  }
  return { ok: true };
}

// Injected into the frame that holds the selection. Returns one rectangle per
// line of selected text (in the top-level viewport), then hides the
// selection so the screenshot shows the text as the page draws it.
function cpcSelectionRects() {
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount || sel.isCollapsed) return null;

  let ox = 0;
  let oy = 0;
  let win = window;
  try {
    while (win !== win.top) {
      const fe = win.frameElement;
      if (!fe) return null; // cross-origin parent: position unknown
      const fr = fe.getBoundingClientRect();
      const cs = fe.ownerDocument.defaultView.getComputedStyle(fe);
      ox += fr.left + fe.clientLeft + parseFloat(cs.paddingLeft || 0);
      oy += fr.top + fe.clientTop + parseFloat(cs.paddingTop || 0);
      win = win.parent;
    }
  } catch {
    return null;
  }
  const vw = win.innerWidth;
  const vh = win.innerHeight;

  const boxes = [];
  const saved = [];
  for (let i = 0; i < sel.rangeCount; i++) {
    const range = sel.getRangeAt(i);
    saved.push(range.cloneRange());
    const root = range.commonAncestorContainer;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = root.nodeType === 3 ? [root] : [];
    for (let n = walker.nextNode(); n && nodes.length < 5000; n = walker.nextNode()) nodes.push(n);
    for (const node of nodes) {
      if (!node.data.trim() || !range.intersectsNode(node)) continue;
      const part = document.createRange();
      part.selectNodeContents(node);
      if (node === range.startContainer) part.setStart(node, range.startOffset);
      if (node === range.endContainer) part.setEnd(node, range.endOffset);
      for (const b of part.getClientRects()) {
        if (b.width >= 1 && b.height >= 4) {
          boxes.push({ l: b.left + ox, t: b.top + oy, r: b.right + ox, b: b.bottom + oy });
        }
      }
    }
  }
  if (!boxes.length) return null;

  boxes.sort((a, b) => a.t - b.t || a.l - b.l);
  const lines = [];
  for (const b of boxes) {
    const line = lines.find(
      (L) => Math.min(L.b, b.b) - Math.max(L.t, b.t) > 0.5 * Math.min(L.b - L.t, b.b - b.t)
    );
    if (line) {
      line.l = Math.min(line.l, b.l);
      line.r = Math.max(line.r, b.r);
      line.t = Math.min(line.t, b.t);
      line.b = Math.max(line.b, b.b);
    } else {
      lines.push({ ...b });
    }
  }
  let partial = false;
  const rects = [];
  for (const L of lines.sort((a, b) => a.t - b.t || a.l - b.l)) {
    const l = Math.max(0, L.l - 3);
    const t = Math.max(0, L.t - 3);
    const r = Math.min(vw, L.r + 3);
    const b = Math.min(vh, L.b + 3);
    if (L.t < 0 || L.b > vh || L.l < 0 || L.r > vw) partial = true;
    if (r - l >= 2 && b - t >= 4) rects.push({ x: l, y: t, w: r - l, h: b - t });
  }
  if (!rects.length) return { rects, vw, vh, partial: true };

  window.__cpcSavedRanges = saved;
  sel.removeAllRanges();
  return { rects, vw, vh, partial };
}

function cpcRestoreSelection() {
  const ranges = window.__cpcSavedRanges;
  window.__cpcSavedRanges = null;
  if (!ranges) return;
  const sel = window.getSelection();
  sel.removeAllRanges();
  for (const r of ranges) sel.addRange(r);
}

// "Copy selection as shown": read the selected text off the screen, for
// scrambled fonts where the copied characters differ from what is drawn.
async function ocrSelection(tab, frameId) {
  let info = null;
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id, frameIds: [frameId] },
      func: cpcSelectionRects,
    });
    info = res?.result;
  } catch {}
  if (!info?.rects?.length) return startOcr(tab, { mode: 'snip' });

  let capture = null;
  let error = null;
  try {
    await sleep(120); // let the page repaint without the selection highlight
    capture = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
  } catch (err) {
    error = captureErrorMessage(err);
  } finally {
    chrome.scripting
      .executeScript({ target: { tabId: tab.id, frameIds: [frameId] }, func: cpcRestoreSelection })
      .catch(() => {});
  }
  if (!capture) return { ok: false, error };
  return startOcr(tab, { mode: 'rects', rects: info.rects, vw: info.vw, vh: info.vh, partial: info.partial, capture });
}

// "Copy text from here": recorded canvas text, then canvas pixels, then a
// screen area the user picks.
async function grabText(tab, frameId) {
  let res = null;
  try {
    res = await chrome.tabs.sendMessage(tab.id, { type: 'cpc:grab' }, { frameId });
  } catch {}
  if (res?.done) return { ok: true };
  if (res?.dataUrl) return startOcr(tab, { mode: 'image', dataUrl: res.dataUrl });
  if (res?.rect) return startOcr(tab, { mode: 'rects', rects: [res.rect], vw: res.vw, vh: res.vh });
  return startOcr(tab, { mode: 'snip' });
}

// ---------------------------------------------------------------------------
// Why can't CPC run on this page? (for the popup)
// ---------------------------------------------------------------------------

async function probeTab(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  // The address can be hidden from CPC (Chrome's own pages, for example);
  // then the error from trying to run in the page tells what it is.
  const url = tab?.url || tab?.pendingUrl || '';
  let protocol = '';
  try {
    protocol = new URL(url).protocol;
  } catch {}

  if (url) {
    if (/^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/i.test(url)) return { kind: 'webstore' };
    if (protocol === 'chrome-extension:') return { kind: 'extension' };
    if (!['http:', 'https:', 'file:'].includes(protocol)) return { kind: 'browser' };
    if (protocol === 'file:' && !(await chrome.extension.isAllowedFileSchemeAccess())) return { kind: 'file-access' };
  }

  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      func: () => document.contentType,
    });
    if (res?.result === 'application/pdf') return { kind: 'pdf' };
    return { kind: protocol === 'file:' ? 'file' : 'ok' };
  } catch (err) {
    const m = String(err?.message || err);
    if (/policy/i.test(m)) return { kind: 'policy' };
    if (/gallery/i.test(m)) return { kind: 'webstore' };
    if (/error page|chrome-error/i.test(m)) return { kind: 'error-page' };
    if (/chrome-extension:\/\//i.test(m)) return { kind: 'extension' };
    if (/(chrome|chrome-untrusted|devtools|edge|about):/i.test(m)) return { kind: 'browser' };
    if (/\.pdf($|[?#])/i.test(url)) return { kind: 'pdf' };
    return { kind: 'blocked', detail: m };
  }
}

// ---------------------------------------------------------------------------
// Context menu, keyboard shortcuts, messages
// ---------------------------------------------------------------------------

function createMenus() {
  chrome.contextMenus.removeAll(() => {
    const items = [
      { id: MENU.forcePaste, title: 'Force paste here', contexts: ['editable'] },
      { id: MENU.typePaste, title: 'Type clipboard text here (for sites that reject pasting)', contexts: ['editable'] },
      { id: MENU.forceCopy, title: 'Force copy selected text', contexts: ['selection'] },
      { id: MENU.copyAsShown, title: 'Copy selection as shown on screen (OCR, for scrambled fonts)', contexts: ['selection'] },
      { id: MENU.ocrImage, title: 'Copy text from this image (OCR)', contexts: ['image'] },
      { id: MENU.grab, title: 'Copy text from here (canvas, or pick an area)…', contexts: ['page', 'frame', 'video'] },
      { id: MENU.unblock, title: 'Remove invisible layer here', contexts: ['page', 'frame'], visible: false },
    ];
    for (const item of items) chrome.contextMenus.create(item, () => void chrome.runtime.lastError);
    getSettings().then(({ allSites, sites }) =>
      updateUnlockedOnlyMenus(
        allSites,
        sites.filter((h) => HOST_RE.test(h)).map((h) => `*://${h}/*`)
      )
    );
  });
}

// "Remove invisible layer here" needs CPC's content script, so it is only
// offered on unlocked sites.
function updateUnlockedOnlyMenus(allSites, hostPatterns) {
  const patterns = allSites ? ['<all_urls>'] : hostPatterns;
  chrome.contextMenus.update(
    MENU.unblock,
    patterns.length ? { visible: true, documentUrlPatterns: patterns } : { visible: false },
    () => void chrome.runtime.lastError
  );
}

function init() {
  createMenus();
  syncRegistration().then(refreshBadges);
}

chrome.runtime.onInstalled.addListener(init);
chrome.runtime.onStartup.addListener(init);

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!tab?.id) return;
  const frameId = info.frameId ?? 0;
  let result = null;
  switch (info.menuItemId) {
    case MENU.forcePaste:
      return runInFrame(tab.id, frameId, cpcForcePaste, [false, null]);
    case MENU.typePaste: {
      const { typeDelay } = await getSettings();
      return runInFrame(tab.id, frameId, cpcForcePaste, [false, Number(typeDelay) || 0]);
    }
    case MENU.forceCopy:
      return runInFrame(tab.id, frameId, cpcForceCopy, [info.selectionText || '']);
    case MENU.copyAsShown:
      result = await ocrSelection(tab, frameId);
      break;
    case MENU.ocrImage:
      result = await startOcr(tab, { mode: 'image', srcUrl: info.srcUrl });
      break;
    case MENU.grab:
      result = await grabText(tab, frameId);
      break;
    case MENU.unblock:
      chrome.tabs.sendMessage(tab.id, { type: 'cpc:unblockLayer' }, { frameId }).catch(() => {});
      return;
  }
  if (result && !result.ok) flashError(tab, result.error || 'Something went wrong');
});

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (!tab) [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;

  if (command === 'force-paste' || command === 'type-paste') {
    const { typeDelay } = await getSettings();
    // Run in every frame; only the frame that holds focus acts.
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        func: cpcForcePaste,
        args: [true, command === 'type-paste' ? Number(typeDelay) || 0 : null],
      });
    } catch (err) {
      flashError(tab, `paste failed: ${err?.message || err}`);
    }
  } else if (command === 'ocr-snip') {
    const result = await startOcr(tab, { mode: 'snip' });
    if (!result.ok) flashError(tab, result.error);
  } else if (command === 'toggle-site') {
    const host = hostFromUrl(tab.url);
    if (!host) return;
    const { sites } = await getSettings();
    await setSiteEnabled(host, !sites.includes(host), tab.id).catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  const fromExtensionPage = (sender.url || '').startsWith(chrome.runtime.getURL(''));

  if (!fromExtensionPage) {
    // From content/unlock.js.
    if (msg?.type === 'cpc:css' && sender.tab?.id != null) {
      // Insert the selection-unlock stylesheet into that frame with USER
      // origin so it overrides the page's !important rules.
      chrome.scripting
        .insertCSS({
          target: { tabId: sender.tab.id, frameIds: [sender.frameId ?? 0] },
          files: [UNLOCK_CSS],
          origin: 'USER',
        })
        .catch(() => {});
    } else if (msg?.type === 'cpc:ocrSelection' && sender.tab?.id != null) {
      ocrSelection(sender.tab, sender.frameId ?? 0).then((r) => {
        if (r && !r.ok) flashError(sender.tab, r.error || 'OCR failed');
      });
    }
    return false;
  }

  // From the popup and CPC's own pages.
  const handle = async () => {
    switch (msg?.type) {
      case 'cpc:setSite':
        await setSiteEnabled(msg.host, msg.enabled, msg.tabId);
        return { ok: true };
      case 'cpc:setAll':
        await setAllSites(msg.enabled, msg.tabId);
        return { ok: true };
      case 'cpc:setEmbeds':
        await setEmbeds(msg.enabled);
        return { ok: true };
      case 'cpc:probe':
        return { ok: true, ...(await probeTab(msg.tabId)) };
      case 'cpc:ocrStart': {
        const tab = await chrome.tabs.get(msg.tabId);
        return startOcr(tab, { mode: 'snip' });
      }
      case 'cpc:getJob': {
        const job = ocrJobs.get(msg.id);
        return job ? { ok: true, job } : { ok: false, error: 'This capture has expired. Please try again.' };
      }
      case 'cpc:releaseJob':
        ocrJobs.delete(msg.id);
        return { ok: true };
      default:
        return { ok: false, error: 'unknown message' };
    }
  };
  handle()
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
  return true;
});
