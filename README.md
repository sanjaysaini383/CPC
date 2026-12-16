<p align="center">
  <img src="icons/icon128.png" width="96" height="96" alt="CPC icon">
</p>

<h1 align="center">CPC — Copy &amp; Paste Unlocker</h1>

<p align="center">
  A Chrome extension that turns copy, paste, right-click and text selection back on
  for websites that block them, and reads text that can't be copied at all.
</p>

<p align="center">
  <img alt="Manifest V3" src="https://img.shields.io/badge/Manifest-V3-1a73e8">
  <img alt="Chrome 119 or later" src="https://img.shields.io/badge/Chrome-119%2B-1a73e8?logo=googlechrome&amp;logoColor=white">
  <img alt="OCR runs on your device" src="https://img.shields.io/badge/OCR-on--device-15803d">
  <img alt="No tracking" src="https://img.shields.io/badge/tracking-none-15803d">
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-6b7280"></a>
</p>

<p align="center">
  <a href="#features">Features</a> ·
  <a href="#installation">Installation</a> ·
  <a href="#usage">Usage</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#privacy">Privacy</a> ·
  <a href="#limitations">Limitations</a> ·
  <a href="#license">License</a>
</p>

---

## Features

- **Copy, paste and right-click, unblocked.** Stops a site's clipboard, shortcut
  and right-click blockers, including "Right click disabled!" pop-ups, without
  getting in the way of the browser's own copy and paste.
- **Text selection restored.** Undoes `user-select: none`, cancelled mouse
  presses, invisible layers over the text, and scripts that keep clearing your
  selection.
- **Text that isn't really text.** Reads text drawn on a canvas, shown as an
  image, or rendered in a scrambled font, with OCR that runs entirely in your
  browser.
- **PDFs as plain text.** Opens a PDF from Chrome's viewer as selectable text,
  including copy-restricted and scanned PDFs.
- **Paste where pasting is blocked.** Force paste, or type the clipboard text one
  character at a time for sites that reject pasted text.
- **Embedded content.** Text boxes and widgets embedded from other sites are
  unlocked together with the page around them.
- **Per-site control.** CPC only acts on the sites you unlock, unless you choose
  to unlock all sites.

## Installation

CPC needs Chrome 119 or later. There is no build step: the repository is the
extension.

1. Get the code:
   ```sh
   git clone https://github.com/sanjaysaini383/CPC.git
   ```
   Or use **Code → Download ZIP** on GitHub and unzip it.
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and select the folder that contains `manifest.json`.
4. Pin CPC to the toolbar: puzzle-piece icon → pin.

## Usage

### Quick start

1. Open a site that blocks copying and click the CPC icon.
2. Switch on **Unlock this site**. It applies right away, and the toolbar badge
   shows **ON**.
3. If something is still blocked, click **Reload page**. After a reload, CPC
   starts before any of the site's own scripts.

> [!TIP]
> Unlock only the sites that need it. **Unlock on all sites** works everywhere,
> but it can interfere with web apps that handle copy and paste themselves, such
> as Google Docs, Figma and online code editors.

### Toolbar popup

| Control | What it does |
| --- | --- |
| **Unlock this site** | Turns CPC on or off for the current site. |
| **Reload page** | Reloads the page so CPC starts before the site's scripts. |
| **Unlock on all sites** | Turns CPC on everywhere. |
| **Copy text from the screen** | Freezes the page. Drag over any text (an image, a canvas, a video frame, a scrambled font) and CPC reads it with OCR and copies it. |
| **Open this PDF as text** | Shown on PDFs. Every page as plain text, with Copy all, Save .txt, and OCR for scanned pages. |
| **Settings** | Unlock embedded frames (on by default), typing speed for **Type clipboard text**, and the OCR language. |

The popup also explains what's going on when CPC can't run on a page, such as
`chrome://` pages, the Chrome Web Store, or sites blocked by an administrator.

### Right-click menu

These items are under **CPC** in the right-click menu.

| Item | Use it when |
| --- | --- |
| **Force paste here** | A text box blocks pasting. The text is inserted the way typed text is, so the site doesn't see a paste. |
| **Type clipboard text here** | The site rejects text that arrives all at once. The text goes in one character at a time; <kbd>Esc</kbd> stops it. |
| **Force copy selected text** | Copying the selection is blocked. |
| **Copy selection as shown on screen (OCR)** | Copied text pastes as gibberish because the site uses a scrambled font. |
| **Copy text from this image (OCR)** | The text is part of an image. |
| **Copy text from here (canvas, or pick an area)…** | The text is drawn on a canvas. Returns the exact text if CPC saw it being drawn, and otherwise reads the pixels. |
| **Remove invisible layer here** | Something invisible still covers the text (unlocked sites only). |

### Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>V</kbd> | Force paste into the focused field |
| <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>O</kbd> | Copy text from an area of the screen (OCR) |
| <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>U</kbd> | Unlock or lock the current site |
| *Not set* | Type clipboard text into the focused field |

Change or assign shortcuts at `chrome://extensions/shortcuts`.

## How it works

| Blocking technique | How CPC handles it |
| --- | --- |
| `copy` / `cut` / `paste` handlers that cancel the event or swap the clipboard text | A capture-phase listener on `window`, added at `document_start` before any page script, runs first and stops the event from reaching the page's handlers. It never calls `preventDefault`, so the browser's own copy and paste go ahead. |
| Inline handlers (`oncopy="return false"`, `document.oncontextmenu = …`) | Never reached, for the same reason. |
| Blocking <kbd>Ctrl</kbd>+<kbd>C</kbd> / <kbd>V</kbd> / <kbd>X</kbd> / <kbd>A</kbd> in `keydown` | Only these clipboard shortcuts are kept from the page. Other shortcuts still reach it. |
| Rejecting paste in `beforeinput` (`insertFromPaste`) | Kept from the page. |
| `contextmenu` / `selectstart` blockers | Kept from the page, so the native right-click menu and text selection work again. |
| Right-click blocked from `mousedown` / `mouseup`, often with a "Right click disabled!" alert | Right-button mouse and pointer events are kept from the page. `alert()` calls made while handling a blocked right-click, copy or paste are dropped. |
| Left `mousedown` cancelled, so dragging can't select | CPC notices the cancelled press and does the drag-selection itself, including double-click (word), triple-click (paragraph), <kbd>Shift</kbd>+click and scrolling at the edges. It stays out of the way on links, buttons, form fields, sliders and anything draggable. |
| `user-select: none !important`, including inline styles | A stylesheet inserted with **user** origin, whose `!important` rules beat the page's `!important` rules. A transparent `::selection` is undone too. |
| Invisible layers over the text | Empty, transparent elements over text are made click-through (`pointer-events: none`) as the mouse moves over them. Menu and dialog backdrops are left alone. **Remove invisible layer here** handles the rest, including text set to `pointer-events: none`. |
| Selection cleared on a timer (`removeAllRanges()`, `empty()`, `collapse()`… from `setInterval`, `selectionchange` or `mouseup` handlers) | In the page's own JavaScript world, clearing a selection is ignored unless it comes from a user action (a click on a control, a key press, typing). Selections inside text boxes and editors are never touched. |
| Text drawn on a `<canvas>` | `fillText` / `strokeText` calls are recorded per canvas in the page's world, so **Copy text from here** returns the exact text. Otherwise, OCR. |
| Text shown as an image | OCR (tesseract.js), from the image file itself or from a screenshot. |
| Scrambled fonts (copying works, but pastes as gibberish) | **Copy selection as shown on screen** reads each selected line off the screen with OCR. When copied text is full of private-use characters, the usual sign, CPC offers this automatically. |
| A text box embedded from another domain | Frames from other sites inside an unlocked page are unlocked too, from `document_start` (Settings → **Unlock embedded frames**, on by default). |
| Paste detected because the text arrives all at once | **Type clipboard text here** inserts one character per input event at a steady speed. |
| A blocker that ran before CPC was switched on in an open page | `preventDefault()` on clipboard, menu and selection events is ignored from inside the page, and CPC does the copy or paste itself if the event was already cancelled. |
| Chrome's PDF viewer, including copy-restricted PDFs | **Open this PDF as text** (pdf.js). Screen OCR also works over the viewer. |

### Scope

Unlocked sites are matched by exact host name, so `www.example.com` and
`example.com` are separate entries. CPC registers its scripts for those hosts
only, through `chrome.scripting.registerContentScripts`, and does nothing on
other sites. The one exception is the embedded-frames script: while at least one
site is unlocked, it loads into frames on every site, looks up the top-level
site, and switches itself off without changing anything unless that site is
unlocked.

## Privacy

Everything runs in your browser. There are no accounts, no analytics and no
remote code.

- OCR uses the bundled tesseract.js engine and English language data, so
  screenshots and images never leave your computer.
- If you choose another OCR language, its language data (a few MB) is downloaded
  once from the jsDelivr CDN and cached. CPC sends nothing else anywhere.

### Permissions

| Permission | Why CPC needs it |
| --- | --- |
| `scripting` | Runs the unlock scripts on the sites you unlock, and the paste and OCR helpers when you pick a CPC action. |
| `storage` | Saves your unlocked sites and settings. |
| `contextMenus` | Adds CPC's actions to the right-click menu. |
| `activeTab` | Lets the popup and shortcuts act on the current tab, and capture it for OCR when you ask. |
| `clipboardRead` | Reads the clipboard for **Force paste** and **Type clipboard text**, only when you use them. |
| `clipboardWrite` | Puts copied text and OCR results on the clipboard. |
| Access to all sites | You choose which sites to unlock, so CPC must be able to run on any of them, including frames embedded from other domains. It also fetches the image or PDF you ask it to read. |

## Limitations

- **Pages extensions can't touch.** Chrome doesn't let extensions run on
  `chrome://` pages or the Chrome Web Store, or inside its PDF viewer (use
  **Open this PDF as text** there). The popup tells you which case you're in.
- **Managed Chrome.** A school or workplace can block extensions on some sites or
  entirely. The popup says when a policy is the reason; CPC can't override it.
- **Exams, proctoring and lockdown browsers** turn extensions off or run outside
  Chrome. CPC doesn't work there, by design.
- **Paste detection.** Typed text arrives one character at a time, but Chrome
  doesn't let extensions produce real keystrokes, so there are no `keydown` /
  `keyup` events. A site that checks for those can still tell.
- **OCR accuracy** depends on how clear the text is. Small or stylised text,
  unusual fonts and busy backgrounds lower it; zooming the page in first helps.
  OCR only reads what is on screen, or the image file.
- **Canvas text** is only recorded for text drawn after CPC started on the page
  (reload if needed), and not for canvases drawn with WebGL or in workers
  (`OffscreenCanvas`). Those still work with OCR.
- **Closed shadow DOM.** Selection, overlays and blocked events inside closed
  shadow trees are only partly covered.
- **Local files.** `file://` pages need **Unlock on all sites**, plus **Allow
  access to file URLs** on CPC's entry in `chrome://extensions`.

## Project structure

```
manifest.json          Manifest V3 configuration
background.js          settings, script registration, live apply, context menu,
                       shortcuts, force/typed paste, OCR capture, page checks
content/unlock.js      isolated world: event shield, right-button shield,
                       drag-select fallback, invisible layers, notices
content/main.js        page world: preventDefault / selection-clearing guards,
                       canvas text recording, alert suppression
content/embed-flag.js  marks the embedded-frames registration
content/unlock.css     user-select / pointer-events overrides (user origin)
ocr/                   OCR page (overlay or tab), engine wrapper, languages
pdf/                   "PDF as text" page
popup/                 toolbar popup
vendor/                tesseract.js 7 and pdf.js 6 (see VERSIONS.json)
icons/                 toolbar icons
```

## Third-party software

Manifest V3 doesn't allow code loaded from elsewhere, so the OCR engine and the
PDF reader ship in `vendor/`, each with its license:

- [tesseract.js](https://github.com/naptha/tesseract.js) and tesseract.js-core
  (Apache-2.0), with English language data from `@tesseract.js-data/eng`.
- [pdf.js](https://github.com/mozilla/pdf.js) (`pdfjs-dist`, Apache-2.0), with
  its character maps and image decoders.

The exact versions are listed in [`vendor/VERSIONS.json`](vendor/VERSIONS.json).

## Contributing

Bug reports and pull requests are welcome on
[GitHub](https://github.com/sanjaysaini383/CPC/issues). If CPC doesn't unlock a
site, please include the page address, what you tried, and what happened.

## License

CPC is released under the [MIT License](LICENSE). The libraries bundled in
`vendor/` keep their own licenses (Apache-2.0); see
[Third-party software](#third-party-software).
