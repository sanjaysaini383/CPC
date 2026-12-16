# CPC — Copy & Paste Unlocker

A Chrome extension (Manifest V3) that turns copy, paste, cut, right-click and
text selection back on for websites that block them. When the text can't be
copied at all (drawn as an image, on a canvas or in a scrambled font), it reads
the text off the screen instead.

## Install (unpacked)

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select this folder.
4. Pin CPC to the toolbar (puzzle-piece icon → pin).

## Use

- Open a site that blocks copy/paste, click the CPC icon and switch on
  **Unlock this site**. It applies right away. The toolbar badge shows **ON**
  for unlocked sites. If something is still blocked, click **Reload page**:
  after a reload CPC runs before any of the site's own scripts.
- **Unlock on all sites** turns it on everywhere. This can break web apps that
  handle copy/paste themselves (Google Docs, Figma, online code editors), so
  it's usually better to unlock only the sites that need it.
- **Copy text from the screen** (popup button, or <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>O</kbd>):
  freezes the page, you drag over any text (an image, a canvas, a video frame,
  a scrambled font) and CPC reads it with OCR and puts it on the clipboard.
- Right-click menu (under **CPC**):
  - **Force paste here**: inserts the clipboard text the way typed text is
    inserted, so the site doesn't see a paste. Also <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>V</kbd>.
  - **Type clipboard text here**: for sites that reject text that arrives all
    at once. The text goes in one character at a time (speed in Settings).
    <kbd>Esc</kbd> stops it.
  - **Force copy selected text**.
  - **Copy selection as shown on screen (OCR)**: for scrambled fonts, where
    the copied characters are not the ones you see.
  - **Copy text from this image (OCR)**.
  - **Copy text from here (canvas, or pick an area)…**: on a canvas this
    returns the canvas's real text when CPC saw it being drawn, otherwise it
    reads the pixels.
  - **Remove invisible layer here** (unlocked sites): for layers CPC didn't
    remove by itself.
- On a PDF, the popup offers **Open this PDF as text**: every page as plain
  text, with Copy all, Save .txt, and OCR for scanned pages.
- <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>U</kbd> toggles the current site. Change
  shortcuts at `chrome://extensions/shortcuts` (Type clipboard text has none by
  default).

## What CPC handles

| Blocking technique | What CPC does |
| --- | --- |
| `copy` / `cut` / `paste` handlers that cancel the event or swap the clipboard text | A listener on `window` in the capture phase, added at `document_start` before any page script, runs first and stops the event reaching the page's handlers. It never calls `preventDefault`, so the browser's own copy/paste goes ahead. |
| Inline handlers (`oncopy="return false"`, `document.oncontextmenu = …`) | Never reached, for the same reason. |
| Blocking <kbd>Ctrl</kbd>+<kbd>C</kbd> / <kbd>V</kbd> / <kbd>X</kbd> / <kbd>A</kbd> in `keydown` | Only these clipboard shortcuts are kept from the page. Other shortcuts still reach it. |
| Rejecting paste in `beforeinput` (`insertFromPaste`) | Kept from the page. |
| `contextmenu` / `selectstart` blockers | Kept from the page, so the native right-click menu and text selection work again. |
| Right-click blocked from `mousedown` / `mouseup`, often with a "Right click disabled!" alert | Right-button mouse and pointer events are kept from the page. `alert()` calls made while handling a blocked right-click, copy or paste are dropped. |
| Left `mousedown` cancelled, so dragging can't select | CPC notices the cancelled press and does the drag-selection itself, including double-click (word), triple-click (paragraph), <kbd>Shift</kbd>+click and scrolling at the edges. It stays out of the way on links, buttons, form fields, sliders and anything draggable. |
| `user-select: none !important` (including inline styles) | A stylesheet inserted with **user** origin. User `!important` rules beat the page's `!important` rules. A transparent `::selection` is also undone. |
| Invisible layers over the text | Empty, transparent elements that sit over text are made click-through (`pointer-events: none`) as the mouse moves over them. Menu and dialog backdrops are left alone. **Remove invisible layer here** handles the rest, including text set to `pointer-events: none`. |
| Selection cleared on a timer (`removeAllRanges()`, `empty()`, `collapse()`… from `setInterval`, `selectionchange` or `mouseup` handlers) | In the page's own JavaScript world, clearing a selection is ignored unless it comes from a user action (a click on a control, a key press, typing). Selections inside text boxes and editors are never touched. |
| Text drawn on a `<canvas>` | `fillText` / `strokeText` calls are recorded per canvas (in the page's world), so **Copy text from here** returns the exact text. Otherwise, OCR. |
| Text shown as an image | OCR (tesseract.js), from the image file itself or from a screenshot. |
| Scrambled fonts (copy works, but pastes as gibberish) | **Copy selection as shown on screen** reads each selected line off the screen with OCR. When copied text is full of private-use characters (the usual sign), CPC offers this automatically. |
| A text box embedded from another domain | Frames from other sites inside an unlocked page are unlocked too, from `document_start`. (Settings → **Unlock embedded frames**, on by default.) |
| Paste detected because the text arrives all at once | **Type clipboard text here** inserts one character per input event at a steady speed. |
| A blocker that runs before CPC when you switch it on in a page that's already open | `preventDefault()` on clipboard, menu and selection events is ignored from inside the page, and CPC does the copy or paste itself if the event was already cancelled. |
| Chrome's PDF viewer, including copy-restricted PDFs | **Open this PDF as text** (pdf.js). Screen OCR also works over the viewer. |

Unlocked sites are matched by exact host name (`www.example.com` and
`example.com` are separate entries). CPC adds its scripts for those hosts
through `chrome.scripting.registerContentScripts`, so it does nothing on other
sites. The one exception is the embedded-frames script, which is loaded into
frames on every site while at least one site is unlocked: it looks up the
top-level site and, unless that site is unlocked, switches itself off and
changes nothing.

## Privacy

Everything runs in your browser. OCR uses the bundled tesseract.js engine and
English language data, so screenshots and images never leave your computer.
If you pick another OCR language, its language data (a few MB) is downloaded
once from the jsDelivr CDN and cached. CPC sends nothing else anywhere.

## Limits

- **Pages extensions can't touch.** Chrome doesn't let extensions run on
  `chrome://` pages or the Chrome Web Store, and doesn't let them inside its PDF
  viewer (use **Open this PDF as text** there). The popup tells you which case
  you're in.
- **Managed Chrome.** A school or workplace can block extensions on some sites
  or entirely. The popup says when a policy is the reason; CPC can't override it.
- **Exams, proctoring and lockdown browsers** turn extensions off or run
  outside Chrome. CPC can't do anything there, by design.
- **Paste detection.** Typed text arrives one character at a time, but Chrome
  doesn't let extensions produce real keystrokes, so there are no `keydown` /
  `keyup` events. A site that checks for those can still tell.
- **OCR** depends on how clear the text is. Small or stylised text, unusual
  fonts and busy backgrounds lower the accuracy; zooming the page in first
  helps. It only reads what is on screen (or the image file).
- **Canvas text** is only recorded for text drawn after CPC started on the page
  (reload if needed), and not for canvases drawn with WebGL or in workers
  (`OffscreenCanvas`). Those still work with OCR.
- Selection, overlays and blocked events inside closed shadow DOM trees are
  only partly covered.
- `file://` pages need **Unlock on all sites**, plus **Allow access to file
  URLs** on CPC's entry in `chrome://extensions`.

## Files

```
manifest.json          MV3 manifest
background.js          settings, script registration, live apply, context menu,
                       shortcuts, force/typed paste, OCR capture, page probing
content/unlock.js      isolated world: event shield, right-button shield,
                       drag-select fallback, invisible layers, notices
content/main.js        page world: preventDefault / selection-clearing guards,
                       canvas text recording, alert suppression
content/embed-flag.js  marks the embedded-frames registration
content/unlock.css     user-select / pointer-events overrides (USER origin)
ocr/                   OCR page (overlay or tab), engine wrapper, languages
pdf/                   "PDF as text" page
popup/                 toolbar popup
vendor/                tesseract.js 7 and pdf.js 6 (see VERSIONS.json)
icons/                 toolbar icons
```

## Third-party code

Manifest V3 doesn't allow code loaded from elsewhere, so the OCR engine and
the PDF reader ship in `vendor/`, each with its license:

- [tesseract.js](https://github.com/naptha/tesseract.js) and tesseract.js-core
  (Apache-2.0), with English language data from `@tesseract.js-data/eng`.
- [pdf.js](https://github.com/mozilla/pdf.js) (`pdfjs-dist`, Apache-2.0), with
  its character maps and image decoders.

The exact versions are listed in `vendor/VERSIONS.json`.
