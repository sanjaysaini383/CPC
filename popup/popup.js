import { fillLanguageSelect, DEFAULT_OCR_LANG } from '../ocr/languages.js';

const $ = (id) => document.getElementById(id);

let tab = null;
let host = null;
let probe = { kind: 'ok' };

function hostFromUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.hostname : null;
  } catch {
    return null;
  }
}

function showError(message) {
  const el = $('error');
  el.textContent = message || '';
  el.hidden = !message;
}

async function send(message) {
  const res = await chrome.runtime.sendMessage(message);
  if (!res?.ok) throw new Error(res?.error || 'Something went wrong');
  return res;
}

function openTab(url) {
  chrome.tabs.create({ url, index: tab ? tab.index + 1 : undefined });
  window.close();
}

function openPdfAsText() {
  openTab(`${chrome.runtime.getURL('pdf/pdf.html')}#url=${encodeURIComponent(tab.url)}`);
}

// What CPC can and can't do on the current page.
const PAGE_STATUS = {
  browser: {
    title: 'Chrome page',
    text: "Chrome doesn't let extensions run on its own pages (settings, the new tab page, chrome://…).",
  },
  webstore: {
    title: 'Chrome Web Store',
    text: 'Chrome blocks every extension on the Web Store.',
  },
  extension: {
    title: 'Extension page',
    text: "This page belongs to an extension, and CPC can't change it.",
  },
  'error-page': {
    title: 'Error page',
    text: "This is Chrome's error page. CPC can't run here.",
  },
  pdf: {
    title: 'PDF viewer',
    text:
      "Chrome doesn't let extensions run inside its PDF viewer. Open the PDF as text instead, " +
      'or copy from the screen with OCR.',
    actions: [{ label: 'Open as text', run: openPdfAsText, primary: true }],
  },
  policy: {
    title: 'Blocked by your organization',
    text:
      "Your school or workplace manages this Chrome and doesn't allow extensions on this site. " +
      "CPC can't change that.",
  },
  'file-access': {
    title: 'File on your computer',
    text: 'To use CPC on local files, turn on “Allow access to file URLs” on CPC’s details page.',
    actions: [{ label: 'Open CPC details', run: () => openTab(`chrome://extensions/?id=${chrome.runtime.id}`) }],
  },
  file: {
    title: 'File on your computer',
    text: 'Local files are unlocked by “Unlock on all sites”.',
  },
  blocked: {
    title: "CPC can't run on this page",
    text: 'Chrome refused to let CPC into this page.',
  },
};

// Pages where Chrome won't even give extensions a screenshot.
const NO_CAPTURE = new Set(['browser', 'webstore', 'extension', 'error-page']);

function renderPageStatus() {
  const info = probe.kind === 'ok' ? null : PAGE_STATUS[probe.kind] || PAGE_STATUS.blocked;
  $('pageStatus').hidden = !info;
  if (!info) return;
  $('statusTitle').textContent = info.title;
  $('statusText').textContent = info.text + (probe.kind === 'blocked' && probe.detail ? ` (${probe.detail})` : '');
  $('statusActions').replaceChildren(
    ...(info.actions || []).map((a) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = a.label;
      if (a.primary) b.className = 'primary';
      b.addEventListener('click', a.run);
      return b;
    })
  );
}

async function render() {
  const {
    sites = [],
    allSites = false,
    embeds = true,
    typeDelay = 15,
    ocrLang = DEFAULT_OCR_LANG,
  } = await chrome.storage.local.get(['sites', 'allSites', 'embeds', 'typeDelay', 'ocrLang']);

  // Current site card
  const supported = Boolean(host) && probe.kind === 'ok';
  $('siteCard').hidden = !supported;
  if (supported) {
    $('host').textContent = host;
    $('host').title = host;
    const siteToggle = $('siteToggle');
    siteToggle.checked = allSites || sites.includes(host);
    siteToggle.disabled = allSites;
    $('siteHint').textContent = allSites
      ? 'On because "Unlock on all sites" is enabled'
      : 'Allow copy, paste, right-click & selection';
  }
  renderPageStatus();

  $('allToggle').checked = allSites;
  $('ocrBtn').hidden = NO_CAPTURE.has(probe.kind);
  $('pdfBtn').hidden = probe.kind !== 'pdf';
  $('tools').hidden = $('ocrBtn').hidden && $('pdfBtn').hidden;

  // List
  $('listCard').hidden = sites.length === 0;
  $('count').textContent = `(${sites.length})`;
  $('siteList').replaceChildren(
    ...sites.map((h) => {
      const li = document.createElement('li');
      const name = document.createElement('span');
      name.textContent = h;
      name.title = h;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = '×';
      btn.title = `Remove ${h}`;
      btn.setAttribute('aria-label', `Remove ${h}`);
      btn.addEventListener('click', async () => {
        try {
          showError('');
          await send({ type: 'cpc:setSite', host: h, enabled: false, tabId: h === host ? tab.id : null });
        } catch (err) {
          showError(err.message);
        }
        render();
      });
      li.append(name, btn);
      return li;
    })
  );

  // Settings
  $('embedsToggle').checked = embeds !== false;
  $('typeDelay').value = String(typeDelay);
  if (!$('typeDelay').value) $('typeDelay').value = '15';
  fillLanguageSelect($('ocrLang'), ocrLang);
}

function kbd(shortcut) {
  const frag = document.createDocumentFragment();
  if (!shortcut) {
    const em = document.createElement('em');
    em.textContent = 'no shortcut set';
    frag.append(em);
    return frag;
  }
  shortcut.split('+').forEach((key, i) => {
    if (i) frag.append('+');
    const k = document.createElement('kbd');
    k.textContent = key;
    frag.append(k);
  });
  return frag;
}

async function renderTips() {
  const commands = await chrome.commands.getAll();
  const keys = Object.fromEntries(commands.map((c) => [c.name, c.shortcut]));
  const line = (...parts) => {
    const p = document.createElement('p');
    p.append(...parts);
    return p;
  };
  const strong = (t) => Object.assign(document.createElement('strong'), { textContent: t });
  const link = document.createElement('a');
  link.href = '#';
  link.textContent = 'Change shortcuts';
  link.addEventListener('click', (e) => {
    e.preventDefault();
    openTab('chrome://extensions/shortcuts');
  });
  $('tips').replaceChildren(
    line(strong('Paste blocked? '), 'Right-click the text box → Force paste here, or press ', kbd(keys['force-paste']), '.'),
    line(kbd(keys['ocr-snip']), ' copies text from the screen. ', kbd(keys['toggle-site']), ' toggles this site.'),
    line(link)
  );
}

$('siteToggle').addEventListener('change', async (e) => {
  const enabled = e.target.checked;
  try {
    showError('');
    await send({ type: 'cpc:setSite', host, enabled, tabId: tab.id });
    $('reloadNotice').hidden = !enabled;
  } catch (err) {
    showError(err.message);
  }
  render();
});

$('allToggle').addEventListener('change', async (e) => {
  try {
    showError('');
    await send({ type: 'cpc:setAll', enabled: e.target.checked, tabId: host ? tab.id : null });
    if (host && probe.kind === 'ok') $('reloadNotice').hidden = !e.target.checked;
  } catch (err) {
    showError(err.message);
  }
  render();
});

$('embedsToggle').addEventListener('change', async (e) => {
  try {
    showError('');
    await send({ type: 'cpc:setEmbeds', enabled: e.target.checked });
  } catch (err) {
    showError(err.message);
  }
});

$('typeDelay').addEventListener('change', (e) => chrome.storage.local.set({ typeDelay: Number(e.target.value) }));
$('ocrLang').addEventListener('change', (e) => chrome.storage.local.set({ ocrLang: e.target.value }));

$('ocrBtn').addEventListener('click', async () => {
  try {
    showError('');
    $('ocrBtn').disabled = true;
    await send({ type: 'cpc:ocrStart', tabId: tab.id });
    window.close();
  } catch (err) {
    $('ocrBtn').disabled = false;
    showError(err.message);
  }
});

$('pdfBtn').addEventListener('click', openPdfAsText);

$('reloadBtn').addEventListener('click', () => {
  chrome.tabs.reload(tab.id);
  window.close();
});

(async () => {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  host = hostFromUrl(tab?.url);
  try {
    probe = await send({ type: 'cpc:probe', tabId: tab.id });
  } catch {
    probe = { kind: 'blocked' };
  }
  await render();
  await renderTips();
})();
