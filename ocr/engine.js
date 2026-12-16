// Text recognition with tesseract.js, bundled in vendor/tesseract (MV3 doesn't
// allow code from elsewhere). The engine runs in a Web Worker started from
// this extension page; one worker is kept per language setting.
import Tesseract from '../vendor/tesseract/tesseract.esm.min.js';
import { isBundled } from './languages.js';

const BASE = chrome.runtime.getURL('vendor/tesseract/');
const OEM_LSTM_ONLY = 1;

let current = null; // { langs, promise }
let progressListener = null;

function workerFor(langs) {
  if (current && current.langs === langs) return current.promise;
  if (current) current.promise.then((w) => w.terminate()).catch(() => {});

  const options = {
    workerPath: `${BASE}worker.min.js`,
    // The .wasm file next to it is found relative to the worker script.
    corePath: `${BASE}tesseract-core-simd-lstm.js`,
    workerBlobURL: false,
    logger: (m) => progressListener && progressListener(m),
    errorHandler: (err) => console.warn('[CPC OCR]', err),
  };
  if (isBundled(langs)) {
    options.langPath = `${BASE}lang`;
    options.cacheMethod = 'none';
  }
  // Other languages: tesseract.js downloads them from jsDelivr and caches them.

  const promise = Tesseract.createWorker(langs, OEM_LSTM_ONLY, options);
  current = { langs, promise };
  promise.catch(() => {
    if (current && current.promise === promise) current = null;
  });
  return promise;
}

// Tesseract puts spaces between Chinese / Japanese characters; remove them.
const CJK = '\\u2E80-\\u9FFF\\uF900-\\uFAFF\\uFF00-\\uFFEF\\u3000-\\u303F';
const CJK_GAP = new RegExp(`([${CJK}])[ \\t]+(?=[${CJK}])`, 'g');

export function tidyText(text) {
  return String(text || '')
    .replace(CJK_GAP, '$1')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// image: a canvas, an <img>, a Blob or a data: URL.
export async function recognizeText(image, langs = 'eng', onProgress = null) {
  progressListener = onProgress;
  try {
    const worker = await workerFor(langs);
    const { data } = await worker.recognize(image);
    return tidyText(data && data.text);
  } finally {
    progressListener = null;
  }
}

const STATUS_LABELS = {
  'loading tesseract core': 'Loading the OCR engine…',
  'initializing tesseract': 'Starting the OCR engine…',
  'loading language traineddata': 'Loading language data…',
  'loading language traineddata (from cache)': 'Loading language data…',
  'initializing api': 'Starting the OCR engine…',
  'recognizing text': 'Reading text…',
};

export function describeProgress(m, langs) {
  if (!m || !m.status) return '';
  let label = STATUS_LABELS[m.status] || 'Working…';
  if (m.status === 'loading language traineddata' && !isBundled(langs)) {
    label = 'Downloading language data (first time only)…';
  }
  if (m.status === 'recognizing text' && typeof m.progress === 'number') {
    label += ` ${Math.round(m.progress * 100)}%`;
  }
  return label;
}

// Copy a region list out of an image into one canvas, scaled up when the text
// is small (Tesseract reads text best when letters are ~30px tall).
// rects are in the image's own pixels.
export function composeForOcr(img, rects, upscale = 1) {
  const maxW = Math.max(...rects.map((r) => r.w));
  const totalH = rects.reduce((s, r) => s + r.h, 0);
  const limit = 30e6; // keep the canvas a sane size
  let up = upscale;
  while (up > 1 && maxW * up * totalH * up > limit) up = Math.max(1, up * 0.8);
  const pad = Math.round(8 * up);
  const width = Math.ceil(maxW * up) + pad * 2;
  const height = Math.ceil(rects.reduce((s, r) => s + r.h * up + pad, pad));

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  // Fill the gaps with the background color around the first region.
  try {
    const r = rects[0];
    ctx.drawImage(img, r.x, r.y, 1, 1, 0, 0, 1, 1);
    const [R, G, B] = ctx.getImageData(0, 0, 1, 1).data;
    ctx.fillStyle = `rgb(${R}, ${G}, ${B})`;
  } catch {
    ctx.fillStyle = '#fff';
  }
  ctx.fillRect(0, 0, width, height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  let y = pad;
  for (const r of rects) {
    ctx.drawImage(img, r.x, r.y, r.w, r.h, pad, y, r.w * up, r.h * up);
    y += r.h * up + pad;
  }
  return canvas;
}

// How much to enlarge a screenshot crop, given image pixels per CSS pixel.
export const upscaleFor = (pxPerCss) => (pxPerCss >= 2 ? 1 : 2 / Math.max(pxPerCss, 0.5));
