import * as pdfjsLib from './vendor/pdfjs/pdf.min.mjs';
import { recolorPixels, autoFg } from './lib/recolor.js';
import { takeFile } from './lib/blobstore.js';
import {
  loadSettings,
  saveSettings,
  watchSettings,
  sanitize,
  resolveColors,
  PRESETS,
  DEFAULTS,
} from './lib/settings.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('vendor/pdfjs/pdf.worker.min.mjs');

const CMAP_URL = chrome.runtime.getURL('cmaps/');
const FONT_URL = chrome.runtime.getURL('standard_fonts/');

const OUTPUT_SCALE_CAP = 2;
const MAX_CONCURRENT_RENDERS = 2;
const ZOOM_STEPS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4];

const $ = (id) => document.getElementById(id);
const ui = {
  scroller: $('scroller'),
  pages: $('pages'),
  empty: $('empty'),
  emptyOpen: $('emptyOpen'),
  openBtn: $('openBtn'),
  fileName: $('fileName'),
  prevPage: $('prevPage'),
  nextPage: $('nextPage'),
  pageInput: $('pageInput'),
  pageTotal: $('pageTotal'),
  zoomIn: $('zoomIn'),
  zoomOut: $('zoomOut'),
  zoomLabel: $('zoomLabel'),
  fitBtn: $('fitBtn'),
  rotateBtn: $('rotateBtn'),
  themeBtn: $('themeBtn'),
  themePanel: $('themePanel'),
  panelClose: $('panelClose'),
  swatches: $('swatches'),
  bgColor: $('bgColor'),
  bgValue: $('bgValue'),
  fgColor: $('fgColor'),
  fgValue: $('fgValue'),
  fgAuto: $('fgAuto'),
  modeHint: $('modeHint'),
  gamma: $('gamma'),
  gammaValue: $('gammaValue'),
  download: $('downloadBtn'),
  fileInput: $('fileInput'),
  originalLink: $('originalLink'),
  loader: $('loader'),
  toast: $('toast'),
};
let fgPicker = null;

const MODE_HINTS = {
  smart: 'Keeps colored headings and charts, recolors the paper.',
  mono: 'Everything becomes exactly two colors: paper and ink.',
  off: 'Shows the PDF exactly as authored.',
};

let settings = sanitize(DEFAULTS);

const state = {
  pdf: null,
  docToken: 0,
  bytes: null,
  name: '',
  pages: [],
  visible: new Set(),
  offsets: [],
  offsetsDirty: true,
  scale: 1.333,
  baseW: 612,
  baseH: 792,
  zoomMode: 'custom',
  zoom: 1,
  rotation: 0,
  current: 0,
};

let activeRenders = 0;
const renderQueue = [];
let toastTimer = null;
let layoutFrame = 0;

/* ------------------------------------------------------------------- helpers */

function toast(message, ms = 5200) {
  ui.toast.textContent = message;
  ui.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    ui.toast.hidden = true;
  }, ms);
}

function setLoading(on) {
  ui.loader.hidden = !on;
}

function deviceScale() {
  return Math.min(window.devicePixelRatio || 1, OUTPUT_SCALE_CAP);
}

/**
 * While the master switch is off, pages keep their authored colors — the
 * recoloring must never survive a "disable", including tabs that are open.
 */
function effectiveMode() {
  return settings.enabled ? settings.mode : 'off';
}

function renderSignature() {
  const { bgHex, fgHex } = resolveColors(settings);
  return [
    state.docToken,
    state.scale.toFixed(4),
    state.rotation,
    effectiveMode(),
    bgHex,
    fgHex,
    settings.gamma,
    deviceScale(),
  ].join('|');
}

function nameFromUrl(url) {
  try {
    const last = new URL(url).pathname.split('/').filter(Boolean).pop();
    const name = last ? decodeURIComponent(last) : 'document.pdf';
    return /\.pdf$/i.test(name) ? name : `${name}.pdf`;
  } catch {
    return 'document.pdf';
  }
}

/* --------------------------------------------------------------- opening PDFs */

async function openBytes(bytes, name) {
  if (!bytes || bytes.byteLength === 0) throw new Error('That file is empty.');
  setLoading(true);
  try {
    // pdf.js transfers the buffer to its worker, so keep the original for Download.
    const loadingTask = pdfjsLib.getDocument({
      data: new Uint8Array(bytes.slice(0)),
      cMapUrl: CMAP_URL,
      cMapPacked: true,
      standardFontDataUrl: FONT_URL,
      useSystemFonts: true,
      isEvalSupported: false,
      enableXfa: true,
    });
    const pdf = await loadingTask.promise;
    state.bytes = bytes;
    state.name = name || 'document.pdf';
    await setDocument(pdf);
  } finally {
    setLoading(false);
  }
}

/**
 * Read a PDF over the network.
 *
 * XHR (not fetch) on purpose: an extension page's fetch() is CORS-restricted as soon
 * as credentials are included, which breaks every PDF behind a session cookie. XHR
 * with `withCredentials` uses the extension's host permission and keeps the cookies.
 *
 * Chrome can answer the very first credentialed cross-origin request of a page with an
 * empty 204, so the loader retries before it gives up.
 */
function xhrGet(url, withCredentials) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', url, true);
    xhr.withCredentials = withCredentials;
    xhr.responseType = 'arraybuffer';
    xhr.onload = () => resolve({ status: xhr.status, buffer: xhr.response });
    xhr.onerror = () => resolve({ status: 0, buffer: null });
    xhr.ontimeout = () => reject(new Error('The server took too long to answer.'));
    xhr.send();
  });
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function requestPdf(url) {
  const attempts = [
    { credentials: true, delay: 0 },
    { credentials: true, delay: 150 },
    { credentials: false, delay: 150 },
  ];
  let lastError = new Error('Could not load the PDF.');

  for (const attempt of attempts) {
    if (attempt.delay) await wait(attempt.delay);
    let result;
    try {
      result = await xhrGet(url, attempt.credentials);
    } catch (error) {
      lastError = error;
      continue;
    }
    const { status, buffer } = result;
    if (status >= 200 && status < 300) {
      if (buffer && buffer.byteLength > 0) return buffer;
      lastError = new Error('The server returned an empty file.');
      continue;
    }
    lastError =
      status === 0
        ? new Error('Failed to fetch')
        : new Error(`Could not load the PDF (server replied ${status}).`);
  }
  throw lastError;
}

function looksLikePdf(buffer) {
  const head = new TextDecoder('latin1').decode(new Uint8Array(buffer.slice(0, 1024)));
  return head.includes('%PDF-');
}

async function openUrl(url) {
  try {
    const bytes = await requestPdf(url);
    if (!looksLikePdf(bytes)) throw new Error('That address did not return a PDF file.');
    await openBytes(bytes, nameFromUrl(url));
  } catch (error) {
    const message = String(error?.message || error);
    toast(
      message.includes('Failed to fetch')
        ? 'Chrome blocked the request. For local PDFs, turn on “Allow access to file URLs” for Night PDF at chrome://extensions.'
        : message,
      8000
    );
    showEmpty(url);
  }
}

function showEmpty(failedUrl) {
  ui.empty.hidden = false;
  if (failedUrl) {
    ui.originalLink.href = failedUrl;
    ui.originalLink.hidden = false;
  } else {
    ui.originalLink.removeAttribute('href');
    ui.originalLink.hidden = true;
  }
  ui.fileName.textContent = 'No PDF open';
  ui.fileName.removeAttribute('title');
  ui.download.hidden = true;
  ui.pageTotal.textContent = '0';
  ui.pageInput.value = '1';
  ui.prevPage.disabled = true;
  ui.nextPage.disabled = true;
}

async function setDocument(pdf) {
  if (state.pdf) {
    try {
      await state.pdf.destroy();
    } catch {
      /* document already gone */
    }
  }

  state.pdf = pdf;
  state.docToken += 1;
  state.visible.clear();
  state.pages = [];
  state.offsets = [];
  renderQueue.length = 0;
  pageObserver.disconnect();
  ui.pages.replaceChildren();
  ui.empty.hidden = true;
  ui.originalLink.hidden = true;
  ui.fileName.textContent = state.name;
  ui.fileName.title = state.name;
  ui.pageTotal.textContent = String(pdf.numPages);
  document.title = `${state.name} — Night PDF`;

  if (state.bytes) {
    ui.download.href = URL.createObjectURL(new Blob([state.bytes], { type: 'application/pdf' }));
    ui.download.download = state.name;
    ui.download.hidden = false;
  }

  const firstPage = await pdf.getPage(1);
  const base = firstPage.getViewport({ scale: 1, rotation: state.rotation });
  state.baseW = base.width;
  state.baseH = base.height;

  const fragment = document.createDocumentFragment();
  for (let num = 1; num <= pdf.numPages; num += 1) {
    const pageEl = document.createElement('div');
    pageEl.className = 'page';
    pageEl.dataset.page = String(num);

    const skeleton = document.createElement('div');
    skeleton.className = 'page-skeleton';
    skeleton.textContent = String(num);
    pageEl.append(skeleton);

    fragment.append(pageEl);
    state.pages.push({
      num,
      el: pageEl,
      page: num === 1 ? firstPage : null,
      canvas: null,
      sig: '',
      rendering: false,
      queued: false,
      owner: state.docToken,
      baseW: 0,
      baseH: 0,
    });
  }
  ui.pages.append(fragment);

  state.current = 0;
  layoutPages();
  ui.scroller.scrollTop = 0;
  for (const rec of state.pages) pageObserver.observe(rec.el);
  updateCurrentPage(1);
}

/* ------------------------------------------------------------------- layout */

function computeScale() {
  if (state.zoomMode === 'custom') return (state.zoom * 4) / 3;
  const availW = Math.max(160, ui.scroller.clientWidth - 48);
  const widthScale = availW / state.baseW;
  if (state.zoomMode === 'fit-page') {
    const availH = Math.max(160, ui.scroller.clientHeight - 40);
    return Math.min(widthScale, availH / state.baseH);
  }
  return widthScale;
}

function layoutPages() {
  state.scale = computeScale();
  document.documentElement.style.setProperty('--paper', resolveColors(settings).bgHex);

  for (const rec of state.pages) {
    if (rec.page) {
      const base = rec.page.getViewport({ scale: 1, rotation: state.rotation });
      rec.baseW = base.width;
      rec.baseH = base.height;
    }
    const w = Math.max(1, Math.round((rec.baseW || state.baseW) * state.scale));
    const h = Math.max(1, Math.round((rec.baseH || state.baseH) * state.scale));
    rec.el.style.width = `${w}px`;
    rec.el.style.height = `${h}px`;
    // Stretch the existing bitmap into the new box so zooming never flashes blank.
    if (rec.canvas) {
      rec.canvas.style.width = `${w}px`;
      rec.canvas.style.height = `${h}px`;
    }
  }
  state.offsetsDirty = true;
  updateZoomLabel();
  updateCurrentPage();
}

function scheduleLayout() {
  cancelAnimationFrame(layoutFrame);
  layoutFrame = requestAnimationFrame(() => {
    layoutPages();
    softRefresh();
  });
}

function updateZoomLabel() {
  ui.zoomLabel.textContent = `${Math.round(state.scale * 75)}%`;
}

/* ---------------------------------------------------------------- rendering */

const pageObserver = new IntersectionObserver(
  (entries) => {
    for (const entry of entries) {
      const num = Number(entry.target.dataset.page);
      if (entry.isIntersecting) {
        state.visible.add(num);
        queueRender(num);
      } else {
        state.visible.delete(num);
      }
    }
    updateCurrentPage();
  },
  { root: ui.scroller, rootMargin: '900px 0px', threshold: 0 }
);

function queueRender(num) {
  if (!state.pdf) return;
  const rec = state.pages[num - 1];
  if (!rec) return;
  if (rec.queued || rec.rendering) return;
  if (rec.canvas && rec.sig === renderSignature()) return;
  rec.queued = true;
  renderQueue.push(num);
  pumpQueue();
}

function pumpQueue() {
  while (activeRenders < MAX_CONCURRENT_RENDERS && renderQueue.length) {
    const num = renderQueue.shift();
    const rec = state.pages[num - 1];
    if (!rec) continue;
    rec.queued = false;
    activeRenders += 1;
    renderPage(rec)
      .catch((error) => {
        if (error?.name !== 'RenderingCancelledException') {
          console.warn('[night-pdf] render failed', error);
        }
      })
      .finally(() => {
        activeRenders -= 1;
        pumpQueue();
      });
  }
}

async function renderPage(rec) {
  const owner = state.docToken;
  const pdf = state.pdf;
  if (!pdf || rec.owner !== owner) return;

  const page = rec.page || (await pdf.getPage(rec.num));
  if (owner !== state.docToken) return;
  rec.page = page;

  const scale = state.scale;
  const viewport = page.getViewport({ scale, rotation: state.rotation });
  const ratio = deviceScale();
  const cssW = Math.max(1, Math.round(viewport.width));
  const cssH = Math.max(1, Math.round(viewport.height));

  let canvas = rec.canvas;
  if (!canvas) {
    canvas = document.createElement('canvas');
    canvas.setAttribute('aria-label', `Page ${rec.num}`);
    rec.el.append(canvas);
    rec.canvas = canvas;
  }

  rec.el.style.width = `${cssW}px`;
  rec.el.style.height = `${cssH}px`;
  canvas.style.width = `${cssW}px`;
  canvas.style.height = `${cssH}px`;
  canvas.width = Math.max(1, Math.floor(viewport.width * ratio));
  canvas.height = Math.max(1, Math.floor(viewport.height * ratio));

  const context = canvas.getContext('2d', { alpha: true, willReadFrequently: true });
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.clearRect(0, 0, canvas.width, canvas.height);

  rec.rendering = true;
  try {
    await page.render({
      canvasContext: context,
      viewport,
      transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : null,
    }).promise;
  } finally {
    rec.rendering = false;
  }
  if (owner !== state.docToken) return;
  // Zoom/rotate changed mid-paint: the queued re-render wins.
  if (Math.abs(scale - state.scale) > 1e-6) return;

  paintColors(canvas, context);
  rec.sig = renderSignature();
  rec.el.classList.add('is-ready');
  state.offsetsDirty = true;
}

function paintColors(canvas, context) {
  const { bg, fg, bgHex } = resolveColors(settings);
  if (effectiveMode() === 'off') {
    canvas.style.background = '#ffffff';
    canvas.style.filter = 'none';
    return;
  }
  canvas.style.background = 'transparent';
  canvas.style.filter = 'none';
  try {
    const image = context.getImageData(0, 0, canvas.width, canvas.height);
    recolorPixels(image.data, { bg, fg, mode: effectiveMode(), gamma: settings.gamma });
    context.putImageData(image, 0, 0);
  } catch (error) {
    // Very large pages can exhaust the pixel buffer: fall back to a GPU filter.
    console.warn('[night-pdf] pixel recolor failed, using CSS fallback', error);
    canvas.style.background = bgHex;
    canvas.style.filter = 'invert(1) hue-rotate(180deg)';
  }
}

/** Re-render everything currently on screen (colors, mode or ink strength changed). */
function softRefresh() {
  document.documentElement.style.setProperty('--paper', resolveColors(settings).bgHex);
  for (const num of state.visible) queueRender(num);
}

/* ------------------------------------------------------------------ reading */

function pageOffsets() {
  if (!state.offsetsDirty) return state.offsets;
  const base = ui.scroller.getBoundingClientRect().top - ui.scroller.scrollTop;
  state.offsets = state.pages.map((rec) => {
    const rect = rec.el.getBoundingClientRect();
    return { num: rec.num, top: rect.top - base };
  });
  state.offsetsDirty = false;
  return state.offsets;
}

function updateCurrentPage(force) {
  if (!state.pages.length) return;
  const offsets = pageOffsets();
  const probe = ui.scroller.scrollTop + 48;
  let current = offsets[0].num;
  let low = 0;
  let high = offsets.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (offsets[mid].top <= probe) {
      current = offsets[mid].num;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  setCurrent(force ?? current);
}

function setCurrent(num) {
  const total = state.pages.length || 1;
  const clamped = Math.max(1, Math.min(num, total));
  if (clamped === state.current) return;
  state.current = clamped;
  if (document.activeElement !== ui.pageInput) ui.pageInput.value = String(clamped);
  ui.prevPage.disabled = clamped <= 1;
  ui.nextPage.disabled = clamped >= state.pages.length;
}

function goToPage(num) {
  if (!state.pages.length) return;
  const target = Math.max(1, Math.min(Math.round(num), state.pages.length));
  const offset = pageOffsets()[target - 1];
  ui.scroller.scrollTo({ top: Math.max(0, (offset?.top ?? 0) - 10), behavior: 'auto' });
  setCurrent(target);
  queueRender(target);
}

/* ----------------------------------------------------------- zoom / rotation */

function setZoomMode(mode, zoom = state.zoom) {
  state.zoomMode = mode;
  state.zoom = zoom;
  layoutPages();
  softRefresh();
  saveSettings({ zoomMode: mode, zoom });
}

function zoomStep(direction) {
  // Steps are in "zoom units" (100% = 96dpi). Skip any step that would barely move
  // the page: starting from fit-to-width the nearest step can be <1% away.
  const scales = ZOOM_STEPS.map((step) => (step * 4) / 3);
  const current = state.scale;
  const target =
    direction > 0
      ? scales.find((scale) => scale > current * 1.08) ?? scales[scales.length - 1]
      : [...scales].reverse().find((scale) => scale < current * 0.92) ?? scales[0];
  setZoomMode('custom', (target * 3) / 4);
}

async function rotate(delta = 90) {
  state.rotation = (state.rotation + delta + 360) % 360;
  if (state.pdf && !state.pages[0]?.page) {
    try {
      state.pages[0].page = await state.pdf.getPage(1);
    } catch {
      /* ignore */
    }
  }
  if (state.pages[0]?.page) {
    const base = state.pages[0].page.getViewport({ scale: 1, rotation: state.rotation });
    state.baseW = base.width;
    state.baseH = base.height;
  }
  layoutPages();
  softRefresh();
}

/* ---------------------------------------------------------------- settings UI */

function buildSwatches() {
  const fragment = document.createDocumentFragment();
  for (const preset of PRESETS) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'swatch';
    button.style.background = preset.bg;
    button.title = `${preset.name} — ${preset.bg}`;
    button.dataset.bg = preset.bg;
    button.dataset.fg = preset.fg;
    button.setAttribute('aria-pressed', 'false');
    const label = document.createElement('span');
    label.textContent = preset.name;
    button.append(label);
    fragment.append(button);
  }
  ui.swatches.append(fragment);
}

function syncSettingsUi() {
  const effectiveFg = settings.fgAuto ? autoFg(settings.bg) : settings.fg;
  ui.bgColor.value = settings.bg;
  ui.bgValue.textContent = settings.bg;
  ui.fgColor.value = effectiveFg;
  ui.fgValue.textContent = effectiveFg;
  ui.fgAuto.checked = settings.fgAuto;
  fgPicker?.classList.toggle('is-disabled', settings.fgAuto);

  for (const button of ui.swatches.children) {
    button.setAttribute(
      'aria-pressed',
      String(!settings.fgAuto && button.dataset.bg === settings.bg)
    );
  }
  for (const button of ui.themePanel.querySelectorAll('.segmented button')) {
    button.setAttribute('aria-checked', String(button.dataset.mode === settings.mode));
  }
  ui.themePanel.classList.toggle('is-off', !settings.enabled);
  ui.modeHint.textContent = settings.enabled
    ? MODE_HINTS[settings.mode] || MODE_HINTS.smart
    : 'Night PDF is off — pages show their original colors.';
  ui.gamma.value = String(settings.gamma);
  ui.gammaValue.textContent = settings.gamma.toFixed(2);
}

async function update(patch) {
  settings = sanitize({ ...settings, ...patch });
  syncSettingsUi();
  softRefresh();
  await saveSettings(patch);
}

function bindSettingsUi() {
  ui.swatches.addEventListener('click', (event) => {
    const button = event.target.closest('.swatch');
    if (!button) return;
    update({ bg: button.dataset.bg, fg: button.dataset.fg, fgAuto: false });
  });

  ui.bgColor.addEventListener('input', () => {
    const bg = ui.bgColor.value;
    ui.bgValue.textContent = bg;
    document.documentElement.style.setProperty('--paper', bg);
    update(settings.fgAuto ? { bg, fg: autoFg(bg) } : { bg });
  });

  ui.fgColor.addEventListener('input', () => {
    ui.fgValue.textContent = ui.fgColor.value;
    update({ fg: ui.fgColor.value, fgAuto: false });
  });

  ui.fgAuto.addEventListener('change', () => {
    update(settings.fgAuto ? { fgAuto: false } : { fgAuto: true, fg: autoFg(settings.bg) });
  });

  ui.themePanel.addEventListener('click', (event) => {
    const button = event.target.closest('.segmented button');
    if (!button) return;
    update({ mode: button.dataset.mode });
  });

  ui.gamma.addEventListener('input', () => {
    ui.gammaValue.textContent = Number(ui.gamma.value).toFixed(2);
    update({ gamma: Number(ui.gamma.value) });
  });
}

/* -------------------------------------------------------------------- wiring */

function togglePanel(force) {
  const open = force ?? ui.themePanel.hidden;
  ui.themePanel.hidden = !open;
  ui.themeBtn.setAttribute('aria-expanded', String(open));
  if (open) ui.themePanel.querySelector('.swatch')?.focus();
}

async function openLocalFile(file) {
  if (!file) return;
  try {
    setLoading(true);
    await openBytes(await file.arrayBuffer(), file.name);
  } catch (error) {
    toast(`Could not open “${file.name}”: ${error?.message || error}`, 8000);
    if (!state.pdf) showEmpty();
  } finally {
    setLoading(false);
  }
}

function bindChrome() {
  const pickFile = () => ui.fileInput.click();
  ui.openBtn.addEventListener('click', pickFile);
  ui.emptyOpen.addEventListener('click', pickFile);
  ui.fileInput.addEventListener('change', () => {
    const file = ui.fileInput.files?.[0];
    ui.fileInput.value = '';
    openLocalFile(file);
  });

  ui.prevPage.addEventListener('click', () => goToPage(state.current - 1));
  ui.nextPage.addEventListener('click', () => goToPage(state.current + 1));
  ui.pageInput.addEventListener('focus', () => ui.pageInput.select());
  ui.pageInput.addEventListener('change', () => {
    const value = Number.parseInt(ui.pageInput.value, 10);
    if (Number.isFinite(value)) goToPage(value);
    else ui.pageInput.value = String(state.current || 1);
  });
  ui.pageInput.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    const value = Number.parseInt(ui.pageInput.value, 10);
    ui.pageInput.blur();
    if (Number.isFinite(value)) goToPage(value);
  });

  ui.zoomIn.addEventListener('click', () => zoomStep(1));
  ui.zoomOut.addEventListener('click', () => zoomStep(-1));
  ui.zoomLabel.addEventListener('click', () => setZoomMode('custom', 1));
  ui.fitBtn.addEventListener('click', () => {
    const next =
      state.zoomMode === 'fit-page' ? 'fit-width' : state.zoomMode === 'fit-width' ? 'fit-page' : 'fit-width';
    setZoomMode(next, state.zoom);
    ui.fitBtn.title = next === 'fit-page' ? 'Fit to page (F)' : 'Fit to width (F)';
  });
  ui.rotateBtn.addEventListener('click', () => rotate(90));

  ui.themeBtn.addEventListener('click', () => togglePanel());
  ui.panelClose.addEventListener('click', () => togglePanel(false));

  ui.download.addEventListener('click', (event) => {
    if (!state.bytes) {
      event.preventDefault();
      toast('Open a PDF first.');
    }
  });

  let scrollFrame = 0;
  ui.scroller.addEventListener(
    'scroll',
    () => {
      if (scrollFrame) return;
      scrollFrame = requestAnimationFrame(() => {
        scrollFrame = 0;
        updateCurrentPage();
      });
    },
    { passive: true }
  );

  window.addEventListener('resize', scheduleLayout);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') softRefresh();
  });

  document.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'o') {
      event.preventDefault();
      pickFile();
      return;
    }
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(event.target?.tagName || '');
    if (typing || event.ctrlKey || event.metaKey || event.altKey) return;

    switch (event.key) {
      case '+':
      case '=':
        event.preventDefault();
        zoomStep(1);
        break;
      case '-':
        event.preventDefault();
        zoomStep(-1);
        break;
      case '0':
        setZoomMode('custom', 1);
        break;
      case 'r':
      case 'R':
        rotate(90);
        break;
      case 'g':
      case 'G':
        togglePanel();
        break;
      case 'j':
      case 'J':
        goToPage(state.current + 1);
        break;
      case 'k':
      case 'K':
        goToPage(state.current - 1);
        break;
      case 'Escape':
        togglePanel(false);
        break;
      default:
        break;
    }
  });

  const hasFiles = (event) => Array.from(event.dataTransfer?.types || []).includes('Files');
  window.addEventListener('dragenter', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    document.body.classList.add('is-dragging');
  });
  window.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  });
  window.addEventListener('dragleave', (event) => {
    if (event.relatedTarget === null) document.body.classList.remove('is-dragging');
  });
  window.addEventListener('drop', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    document.body.classList.remove('is-dragging');
    openLocalFile(event.dataTransfer.files?.[0]);
  });
}

/* ---------------------------------------------------------------------- boot */

async function boot() {
  fgPicker = ui.fgColor.closest('.picker');

  settings = await loadSettings();
  state.zoomMode = settings.zoomMode;
  state.zoom = settings.zoom;
  buildSwatches();
  syncSettingsUi();
  bindSettingsUi();
  bindChrome();
  document.documentElement.style.setProperty('--paper', resolveColors(settings).bgHex);

  watchSettings((patch) => {
    const wasEnabled = settings.enabled;
    settings = sanitize({ ...settings, ...patch });
    syncSettingsUi();
    if ('zoomMode' in patch || 'zoom' in patch) {
      state.zoomMode = settings.zoomMode;
      state.zoom = settings.zoom;
      layoutPages();
    }
    if ('enabled' in patch && settings.enabled !== wasEnabled) {
      toast(
        settings.enabled
          ? 'Night PDF is on — recoloring the pages.'
          : 'Night PDF is off — showing the original colors.',
        4000
      );
    }
    softRefresh();
  });

  const params = new URLSearchParams(location.search);
  const fileUrl = params.get('file');
  const handoffKey = params.get('idb');

  if (fileUrl) {
    // Tell the service worker which PDF this tab replaced, so the on/off switch
    // can hand the tab back to Chrome's own viewer and take it over again.
    chrome.runtime.sendMessage({ type: 'viewer-opened', originalUrl: fileUrl }, () => {
      void chrome.runtime.lastError;
    });
  }

  if (handoffKey !== null) {
    try {
      const handed = await takeFile(Number(handoffKey));
      if (handed?.buffer) {
        await openBytes(handed.buffer, handed.name);
        return;
      }
    } catch (error) {
      console.warn('[night-pdf] could not pick up the chosen file', error);
    }
  }

  if (fileUrl) {
    await openUrl(fileUrl);
    return;
  }

  showEmpty();
}

boot().catch((error) => {
  console.error('[night-pdf] boot failed', error);
  toast(`Night PDF failed to start: ${error?.message || error}`, 10000);
});
