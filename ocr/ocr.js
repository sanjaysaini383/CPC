// CPC "copy text from the screen" page. The background worker opens it either
// in an iframe over the page ("overlay" view) or in a tab of its own ("tab"
// view, for pages CPC can't draw over). It reads its job from the background:
//   snip:  a screenshot; the user drags over the text to read
//   rects: a screenshot plus the line boxes of selected text (scrambled fonts)
//   image: an image file (or canvas pixels) to read directly
import { fillLanguageSelect, DEFAULT_OCR_LANG } from './languages.js';
import { recognizeText, describeProgress, composeForOcr, upscaleFor } from './engine.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.hash.slice(1));
const jobId = params.get('id');
const view = params.get('view') === 'tab' ? 'tab' : 'overlay';
document.documentElement.dataset.view = view;

const stage = $('stage');
const shot = $('shot');
const shade = $('shade');
const marks = $('marks');
const box = $('box');
const hint = $('hint');
const panel = $('panel');
const statusEl = $('status');
const statusText = $('statusText');
const result = $('result');
const note = $('note');
const langSel = $('lang');
const copyBtn = $('copyBtn');
const againBtn = $('againBtn');

let job = null;
let snipping = false;
let busy = false;
let drag = null;
let last = null; // { canvas, anchor } of the last recognition, to re-run it

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// ---------------------------------------------------------------------------
// Closing
// ---------------------------------------------------------------------------

function closeView() {
  chrome.runtime.sendMessage({ type: 'cpc:releaseJob', id: jobId }).catch(() => {});
  if (view === 'overlay') {
    parent.postMessage({ cpcOcr: 'close' }, '*');
  } else {
    chrome.tabs.getCurrent((tab) => (tab ? chrome.tabs.remove(tab.id) : window.close()));
  }
}

$('closeBtn').addEventListener('click', closeView);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.preventDefault();
    closeView();
  }
});
if (view === 'overlay') {
  // Don't let the wheel scroll the page underneath the frozen screenshot.
  window.addEventListener('wheel', (e) => panel.contains(e.target) || e.preventDefault(), { passive: false });
}

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

function setNote(text, isError = false) {
  note.textContent = text || '';
  note.classList.toggle('error', isError);
}

// Put the panel next to the area that was read (viewport coordinates).
function placePanel(anchor) {
  panel.hidden = false;
  const gap = 12;
  const pw = panel.offsetWidth;
  const ph = panel.offsetHeight;
  const vw = document.documentElement.clientWidth;
  const vh = document.documentElement.clientHeight;
  let left;
  let top;
  if (!anchor || view === 'tab') {
    left = vw - pw - 16;
    top = view === 'tab' ? 56 : 16;
  } else {
    if (anchor.x + anchor.w + gap + pw <= vw - 8) left = anchor.x + anchor.w + gap;
    else if (anchor.x - gap - pw >= 8) left = anchor.x - gap - pw;
    else left = clamp(anchor.x, 8, vw - pw - 8);
    top = clamp(anchor.y, 8, Math.max(8, vh - ph - 8));
    // Below the area if it would sit on top of it.
    if (left < anchor.x + anchor.w && left + pw > anchor.x && anchor.y + anchor.h + gap + ph <= vh - 8) {
      top = anchor.y + anchor.h + gap;
    }
  }
  panel.style.left = `${Math.max(8, left)}px`;
  panel.style.top = `${Math.max(8, top)}px`;
}

function setBusy(text) {
  busy = true;
  statusEl.hidden = false;
  statusText.textContent = text;
  result.hidden = true;
  copyBtn.disabled = true;
  againBtn.disabled = true;
  setNote('');
}

function setIdle() {
  busy = false;
  statusEl.hidden = true;
  againBtn.disabled = !shot.naturalWidth;
}

async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {}
  // Fallback for when the frame isn't focused: copy from the text box.
  try {
    result.focus();
    result.select();
    return document.execCommand('copy');
  } catch {
    return false;
  }
}

async function runOcr(canvas, anchor) {
  last = { canvas, anchor };
  snipping = false;
  hint.hidden = true;
  placePanel(anchor);
  setBusy('Starting…');
  try {
    const langs = langSel.value;
    const text = await recognizeText(canvas, langs, (m) => {
      if (busy) statusText.textContent = describeProgress(m, langs) || statusText.textContent;
    });
    setIdle();
    result.hidden = false;
    result.value = text;
    copyBtn.disabled = !text;
    placePanel(anchor);
    if (!text) {
      setNote('No text found. Try a tighter area, or pick the language of the text.');
    } else {
      const copied = await copyToClipboard(text);
      setNote(
        (copied ? 'Copied to the clipboard.' : 'Press Copy to put the text on the clipboard.') +
          (job.partial ? ' Part of the selection was off screen, so only the visible part was read.' : '')
      );
      result.focus();
    }
  } catch (err) {
    setIdle();
    placePanel(anchor);
    setNote(`Text recognition failed: ${err?.message || err}`, true);
  }
  // A new area can be picked straight away.
  snipping = Boolean(shot.naturalWidth);
}

copyBtn.addEventListener('click', async () => {
  const ok = await copyToClipboard(result.value);
  setNote(ok ? 'Copied to the clipboard.' : "Couldn't copy. Select the text and press Ctrl+C.", !ok);
});

againBtn.addEventListener('click', () => startSnip());

langSel.addEventListener('change', () => {
  chrome.storage.local.set({ ocrLang: langSel.value });
  if (last && !busy) runOcr(last.canvas, last.anchor);
});

// ---------------------------------------------------------------------------
// Snipping (drag over the screenshot)
// ---------------------------------------------------------------------------

function startSnip(message) {
  if (!shot.naturalWidth) return;
  snipping = true;
  panel.hidden = true;
  box.hidden = true;
  marks.replaceChildren();
  shade.hidden = false;
  hint.hidden = false;
  if (message) hint.textContent = message;
}

function updateBox(x, y) {
  const left = Math.min(drag.x0, x);
  const top = Math.min(drag.y0, y);
  drag.rect = { x: left, y: top, w: Math.abs(x - drag.x0), h: Math.abs(y - drag.y0) };
  Object.assign(box.style, {
    left: `${left}px`,
    top: `${top}px`,
    width: `${drag.rect.w}px`,
    height: `${drag.rect.h}px`,
  });
}

stage.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || !snipping || busy || !shot.naturalWidth) return;
  e.preventDefault();
  const r = shot.getBoundingClientRect();
  drag = { r, x0: clamp(e.clientX - r.left, 0, r.width), y0: clamp(e.clientY - r.top, 0, r.height) };
  stage.setPointerCapture(e.pointerId);
  panel.hidden = true;
  hint.hidden = true;
  shade.hidden = true;
  marks.replaceChildren();
  box.hidden = false;
  updateBox(drag.x0, drag.y0);
});

stage.addEventListener('pointermove', (e) => {
  if (!drag) return;
  updateBox(clamp(e.clientX - drag.r.left, 0, drag.r.width), clamp(e.clientY - drag.r.top, 0, drag.r.height));
});

stage.addEventListener('pointerup', () => {
  if (!drag) return;
  const { r, rect } = drag;
  drag = null;
  if (!rect || rect.w < 6 || rect.h < 6) {
    startSnip();
    return;
  }
  const scale = shot.naturalWidth / r.width;
  const crop = { x: rect.x * scale, y: rect.y * scale, w: rect.w * scale, h: rect.h * scale };
  const canvas = composeForOcr(shot, [crop], upscaleFor(scale));
  runOcr(canvas, { x: r.left + rect.x, y: r.top + rect.y, w: rect.w, h: rect.h });
});

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

async function loadShot(dataUrl) {
  shot.src = dataUrl;
  await shot.decode();
  if (view === 'tab') {
    // Show the screenshot at its on-screen size.
    const cssWidth = job.vw || shot.naturalWidth / (window.devicePixelRatio || 1);
    shot.style.width = `${cssWidth}px`;
  }
}

function runRects() {
  const toImage = shot.naturalWidth / job.vw;
  const toView = shot.getBoundingClientRect().width / job.vw;
  const origin = shot.getBoundingClientRect();
  const crops = job.rects.map((r) => ({ x: r.x * toImage, y: r.y * toImage, w: r.w * toImage, h: r.h * toImage }));

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  marks.replaceChildren(
    ...job.rects.map((r) => {
      const m = document.createElement('div');
      m.className = 'mark';
      Object.assign(m.style, {
        left: `${r.x * toView}px`,
        top: `${r.y * toView}px`,
        width: `${r.w * toView}px`,
        height: `${r.h * toView}px`,
      });
      minX = Math.min(minX, r.x * toView);
      minY = Math.min(minY, r.y * toView);
      maxX = Math.max(maxX, (r.x + r.w) * toView);
      maxY = Math.max(maxY, (r.y + r.h) * toView);
      return m;
    })
  );
  const canvas = composeForOcr(shot, crops, upscaleFor(toImage));
  runOcr(canvas, { x: origin.left + minX, y: origin.top + minY, w: maxX - minX, h: maxY - minY });
}

async function loadImage() {
  const src = job.dataUrl || job.srcUrl;
  if (!src) throw new Error('no image');
  const resp = await fetch(src, job.dataUrl ? {} : { credentials: 'include' });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const url = URL.createObjectURL(await resp.blob());
  const img = new Image();
  img.src = url;
  try {
    await img.decode();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }
  return img;
}

async function runImage() {
  placePanel(null);
  setBusy('Loading the image…');
  let img;
  try {
    img = await loadImage();
  } catch (err) {
    setIdle();
    if (shot.naturalWidth) {
      startSnip("Couldn't open the image file. Drag over it on the screen instead · Esc to cancel");
    } else {
      placePanel(null);
      setNote(`Couldn't open the image (${err?.message || err}).`, true);
    }
    return;
  }
  const w = img.naturalWidth || 1000;
  const h = img.naturalHeight || 1000;
  const up = clamp(1400 / Math.max(w, h), 1, 3); // small images read better enlarged
  const canvas = composeForOcr(img, [{ x: 0, y: 0, w, h }], up);
  const vw = document.documentElement.clientWidth;
  runOcr(canvas, view === 'overlay' ? { x: vw / 2 - 200, y: 80, w: 0, h: 0 } : null);
}

(async () => {
  const { ocrLang = DEFAULT_OCR_LANG } = await chrome.storage.local.get('ocrLang');
  fillLanguageSelect(langSel, ocrLang);

  const res = await chrome.runtime.sendMessage({ type: 'cpc:getJob', id: jobId }).catch((err) => ({
    ok: false,
    error: err?.message || String(err),
  }));
  if (!res?.ok) {
    placePanel(null);
    setNote(res?.error || 'This capture has expired. Please try again.', true);
    againBtn.disabled = true;
    return;
  }
  job = res.job;
  if (job.capture) {
    try {
      await loadShot(job.capture);
    } catch {}
  }
  if (!shot.naturalWidth) shade.style.background = 'rgb(0 0 0 / 0.55)';

  if (job.mode === 'rects' && shot.naturalWidth && job.rects?.length) {
    shade.hidden = false;
    runRects();
  } else if (job.mode === 'image') {
    runImage();
  } else if (shot.naturalWidth) {
    startSnip();
  } else {
    placePanel(null);
    setNote("CPC couldn't capture this page.", true);
  }
  window.focus();
})();
