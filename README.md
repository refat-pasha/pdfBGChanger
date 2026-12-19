# Night PDF

A Chrome extension that reads any PDF on a **black, navy, sepia or custom background color**.
Pick a paper color and an ink color; the viewer repaints every page — including scans and
colored charts — instead of just slapping a CSS filter over the page.

Chrome's own PDF viewer is a plugin, so no extension can restyle it. Night PDF ships its own
PDF.js-based viewer and hands PDFs over to it.

## Install (unpacked)

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select this folder.
4. Pin **Night PDF** to the toolbar.

To read local files, open the extension's card at `chrome://extensions` and enable
**Allow access to file URLs**.

## Use it

Everything opens **in the tab you are already in** — no extra tabs.

| How | What happens |
| --- | --- |
| Click the toolbar icon while a PDF tab is open | That tab turns into Night PDF |
| Click **Open a PDF from your computer** in the popup | The current tab becomes the viewer with your file |
| Just browse to a `.pdf` link (on by default) | The tab is taken over by Night PDF |
| Right-click the page → **Open this page in Night PDF** | Same tab |
| Right-click a link → **Open link in Night PDF** | New tab, like other link actions |
| Drag a PDF anywhere onto the viewer | Opens it |
| `Ctrl+O` inside the viewer | Opens a file |

### On / off switch

The top of the popup has a master switch:

- **On** — PDFs are taken over and recolored.
- **Off** — Night PDF steps aside completely: no auto-takeover, the open buttons are
  disabled and the right-click entries disappear, so PDFs open in Chrome's own viewer
  untouched. Pages already open in a Night PDF tab drop the recoloring and show their
  original colors until you flip it back on.

Below it, *Take over `.pdf` links automatically* controls only the automatic takeover;
turn it off if you prefer opening PDFs here by hand.

Pages open at **100%** — the exact size Chrome's own PDF viewer calls 100% (measured: a
612-pt page renders 816 CSS px in both). The zoom you pick (including *Fit to width* /
*Fit to page*) is remembered and used for the next document.

Colors are live: change the paper color in the popup or in the viewer's palette panel and
every open viewer tab updates immediately. Settings are stored in `chrome.storage.sync`.

## Colors and rendering modes

- **Paper** — the background color of the page. Eight presets (Midnight, Navy, Graphite,
  Solarized, Sepia, Paper, Mint, Plum) plus a custom picker for any hex color.
- **Ink** — the text color. **Match ink to paper** derives a legible ink automatically from
  the paper's brightness, so dark papers get light text and light papers get dark text.
- **Rendering**
  - **Smart** (default) — paper becomes your color, black text becomes your ink, and colored
    marks keep their hue while being re-lit to stay readable on a dark page.
  - **Mono** — strictly two colors: paper and ink. Crispest look for text-heavy documents.
  - **Original** — untouched, if you just want to check the source.
- **Ink strength** — lifts or softens midtones; useful for light scans where the text looks grey.

## Keyboard shortcuts (viewer)

`+` / `-` zoom · `0` back to 100% · `R` rotate · `G` color panel · `J` / `K` next / previous page ·
`Ctrl+O` open a file · `Esc` close the panel · `Ctrl+P` print. Click the percentage in the
toolbar to jump back to 100%.

## How it works

1. Chrome loads `viewer.html`, which fetches the PDF over XHR (with cookies, using the
   extension's host permission — `fetch` would be CORS-restricted with credentials) and hands
   the bytes to PDF.js.
2. PDF.js paints the page into a `<canvas>` on a transparent background.
3. `lib/recolor.js` walks the pixels once: each pixel is composited over white paper, its
   luminance is read as "ink coverage", and it is rewritten as `mix(paperColor, inkColor, coverage)`.
   Chromatic pixels are brightened while keeping their hue, so charts and headings survive.
4. The recolored canvas replaces the blank one, pages render lazily as you scroll, and a zoom
   or color change re-renders with the same pipeline.

## Permissions

- `storage` — remembers your colors.
- `contextMenus` — the right-click entries.
- `http://*/*`, `https://*/*`, `file:///*` — needed to download the PDF bytes for any PDF you
  ask it to open, including ones behind a login. Chrome will warn that the extension can read
  data on all sites; it only ever fetches the PDF you open, and there is no network code
  beyond that request.

## Limitations

- It is a replacement viewer: text selection, in-document search and form fields are not
  available yet (the recolor step works on the rendered pixels).
- PDFs served in reply to a `POST` (some bank statements, some report tools) cannot be
  re-fetched. If a redirect fails, the viewer offers **Open the original PDF in Chrome instead**.
- Very large pages fall back to a CSS `invert()` filter if the pixel buffer cannot be allocated.

## Development

```
npm test                 # unit tests for the recolor engine (node --test)
```

- `lib/recolor.js` — pure color math, no DOM. This is where the look is defined.
- `lib/settings.js` — defaults, presets, `chrome.storage.sync` helpers.
- `lib/blobstore.js` — IndexedDB one-shot hand-off for files picked in the popup.
- `viewer.js` — the viewer: PDF.js loading, lazy page rendering, zoom/rotate, toolbar.
- `background.js` — context menus, `.pdf` auto-open, popup → viewer tab creation.
- `vendor/pdfjs/`, `cmaps/`, `standard_fonts/` — PDF.js 4.10.38 (Apache-2.0, see
  `vendor/pdfjs/LICENSE`) with its CJK maps and standard fonts, so PDFs render offline.

The UI was verified in real Chrome: page pixels, mode switching, zoom re-rendering, the
popup, `.pdf` auto-open and the local-file hand-off.

## Third-party licenses

PDF.js is Apache-2.0 (`vendor/pdfjs/LICENSE`). The bundled standard fonts carry their own
licenses: `standard_fonts/LICENSE_FOXIT` and `standard_fonts/LICENSE_LIBERATION`.
