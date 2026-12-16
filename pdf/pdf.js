// CPC "PDF as text". Chrome doesn't let extensions run inside its PDF viewer,
// and the viewer won't copy from PDFs that are marked copy-protected. This
// page loads the PDF with pdf.js (bundled in vendor/pdfjs) and shows the text
// of every page as plain, selectable text. Pages that are scanned images can
// be read with OCR.
import * as pdfjsLib from '../vendor/pdfjs/pdf.min.mjs';
import { recognizeText, describeProgress } from '../ocr/engine.js';
import { fillLanguageSelect, DEFAULT_OCR_LANG } from '../ocr/languages.js';

const $ = (id) => document.getElementById(id);
const VENDOR = chrome.runtime.getURL('vendor/pdfjs/');
pdfjsLib.GlobalWorkerOptions.workerSrc = `${VENDOR}pdf.worker.min.mjs`;

const statusEl = $('status');
const pagesEl = $('pages');
const copyAllBtn = $('copyAllBtn');
const saveBtn = $('saveBtn');
const ocrAllBtn = $('ocrAllBtn');
const langSel = $('lang');

let pdf = null;
let docName = 'document';
const pageTexts = [];
const emptyPages = new Map(); // page number -> { pre, button }
let ocrQueue = Promise.resolve();

function setStatus(text, isError = false) {
  statusEl.hidden = !text;
  statusEl.textContent = text || '';
  statusEl.classList.toggle('error', isError);
}

function itemsToText(items) {
  let out = '';
  for (const item of items) {
    if (typeof item.str !== 'string') continue; // marked-content markers
    out += item.str;
    if (item.hasEOL) out += '\n';
  }
  return out
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function allText() {
  return pageTexts
    .map((t, i) => (t ? t : `[Page ${i + 1}: no text]`))
    .join('\n\n');
}

async function loadBytes(url) {
  if (url.startsWith('file:')) {
    // fetch() can't read file:// URLs; XHR can, once "Allow access to file
    // URLs" is on for CPC.
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', url);
      xhr.responseType = 'arraybuffer';
      xhr.onload = () => (xhr.response ? resolve(xhr.response) : reject(new Error('empty file')));
      xhr.onerror = () =>
        reject(new Error('CPC needs "Allow access to file URLs" (chrome://extensions → CPC → Details)'));
      xhr.send();
    });
  }
  const resp = await fetch(url, { credentials: 'include' });
  if (!resp.ok) throw new Error(`the server answered ${resp.status}`);
  return resp.arrayBuffer();
}

function nameFromUrl(url) {
  try {
    const last = decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
    return last || 'document.pdf';
  } catch {
    return 'document.pdf';
  }
}

function renderPage(n, text) {
  const section = document.createElement('section');
  section.className = 'page';
  const head = document.createElement('div');
  head.className = 'page-head';
  const label = document.createElement('span');
  label.textContent = `Page ${n}`;
  head.append(label);
  const pre = document.createElement('pre');
  if (text) {
    pre.textContent = text;
  } else {
    pre.textContent = 'No text on this page. It may be a scanned image.';
    pre.className = 'empty';
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Read with OCR';
    button.addEventListener('click', () => queueOcr(n));
    head.append(button);
    emptyPages.set(n, { pre, button });
  }
  section.append(head, pre);
  pagesEl.append(section);
}

function queueOcr(n) {
  const entry = emptyPages.get(n);
  if (!entry || entry.queued) return;
  entry.queued = true;
  entry.button.disabled = true;
  entry.button.textContent = 'Waiting…';
  ocrQueue = ocrQueue.then(() => ocrPage(n)).catch(() => {});
}

async function ocrPage(n) {
  const entry = emptyPages.get(n);
  try {
    entry.button.textContent = 'Rendering…';
    const page = await pdf.getPage(n);
    const viewport = page.getViewport({ scale: 2.5 });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport }).promise;
    const langs = langSel.value;
    const text = await recognizeText(canvas, langs, (m) => {
      entry.button.textContent = describeProgress(m, langs) || 'Reading…';
    });
    pageTexts[n - 1] = text;
    entry.pre.className = text ? '' : 'empty';
    entry.pre.textContent = text || 'OCR found no text on this page.';
    entry.button.remove();
    emptyPages.delete(n);
  } catch (err) {
    entry.queued = false;
    entry.button.disabled = false;
    entry.button.textContent = 'Retry OCR';
    entry.pre.textContent = `OCR failed: ${err?.message || err}`;
  }
  ocrAllBtn.hidden = emptyPages.size === 0;
}

async function openPdf(data, name) {
  docName = name.replace(/\.pdf$/i, '') || 'document';
  $('docTitle').textContent = name;
  document.title = `${name} — CPC`;
  $('picker').hidden = true;
  setStatus('Opening the PDF…');

  const task = pdfjsLib.getDocument({
    data,
    cMapUrl: `${VENDOR}cmaps/`,
    cMapPacked: true,
    wasmUrl: `${VENDOR}wasm/`,
    isEvalSupported: false,
    enableXfa: false,
    useSystemFonts: true,
  });
  task.onPassword = (update, reason) => {
    const again = reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD;
    const pw = window.prompt(again ? 'Wrong password. Try again:' : 'This PDF is password-protected. Password:');
    if (pw === null) task.destroy();
    else update(pw);
  };
  pdf = await task.promise;
  $('docInfo').textContent = `${pdf.numPages} page${pdf.numPages === 1 ? '' : 's'}`;

  for (let n = 1; n <= pdf.numPages; n++) {
    setStatus(`Reading page ${n} of ${pdf.numPages}…`);
    const page = await pdf.getPage(n);
    const content = await page.getTextContent();
    const text = itemsToText(content.items);
    pageTexts[n - 1] = text;
    renderPage(n, text);
    page.cleanup();
  }
  setStatus('');
  copyAllBtn.disabled = false;
  saveBtn.disabled = false;
  ocrAllBtn.hidden = emptyPages.size === 0;
  if (emptyPages.size === pdf.numPages) {
    setStatus('This PDF has no text layer (it is probably scanned). Use "Read scanned pages (OCR)".');
  }
}

copyAllBtn.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(allText());
    copyAllBtn.textContent = 'Copied ✓';
    setTimeout(() => (copyAllBtn.textContent = 'Copy all'), 1500);
  } catch (err) {
    setStatus(`Couldn't copy: ${err?.message || err}`, true);
  }
});

saveBtn.addEventListener('click', () => {
  const url = URL.createObjectURL(new Blob([allText()], { type: 'text/plain;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `${docName}.txt`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
});

ocrAllBtn.addEventListener('click', () => {
  for (const n of [...emptyPages.keys()].sort((a, b) => a - b)) queueOcr(n);
});

langSel.addEventListener('change', () => chrome.storage.local.set({ ocrLang: langSel.value }));

$('fileInput').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  try {
    await openPdf(new Uint8Array(await file.arrayBuffer()), file.name);
  } catch (err) {
    setStatus(`Couldn't open this PDF: ${err?.message || err}`, true);
  }
});

(async () => {
  const { ocrLang = DEFAULT_OCR_LANG } = await chrome.storage.local.get('ocrLang');
  fillLanguageSelect(langSel, ocrLang);

  const url = new URLSearchParams(location.hash.slice(1)).get('url');
  if (!url) {
    setStatus('');
    $('picker').hidden = false;
    return;
  }
  try {
    const bytes = await loadBytes(url);
    await openPdf(new Uint8Array(bytes), nameFromUrl(url));
  } catch (err) {
    setStatus(`Couldn't load the PDF: ${err?.message || err}.`, true);
    $('pickerText').textContent = 'If you have the file, you can open it here instead:';
    $('picker').hidden = false;
  }
})();
