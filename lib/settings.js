import { normalizeHex, autoFg, hexToRgb, isDarkColor } from './recolor.js';

export const STORAGE_AREA = 'sync';

export const DEFAULTS = {
  /** Master switch: when false, PDFs open in Chrome's own viewer, untouched. */
  enabled: true,
  /** Paper color. */
  bg: '#0b0d10',
  /** Ink color, only used when fgAuto is false. */
  fg: '#ece7de',
  /** Keep the ink color in step with the paper color. */
  fgAuto: true,
  /** smart | mono | off */
  mode: 'smart',
  /** Ink strength multiplier: 0.6 (soft) … 1.8 (bold). */
  gamma: 1,
  /** Send .pdf navigations straight to the viewer. */
  autoOpen: true,
  /**
   * Zoom is remembered across documents. `custom` + zoom 1 = 100%, which is exactly
   * what Chrome's own PDF viewer calls 100% (1 pt = 4/3 CSS px) and also its default.
   */
  zoomMode: 'custom',
  zoom: 1,
};

const ZOOM_MODES = ['fit-width', 'fit-page', 'custom'];

export const PRESETS = [
  { name: 'Midnight', bg: '#0b0d10', fg: '#ece7de' },
  { name: 'Navy', bg: '#0e1626', fg: '#dfe7f3' },
  { name: 'Graphite', bg: '#1c1f24', fg: '#e9ebee' },
  { name: 'Solarized', bg: '#002b36', fg: '#a6bfbd' },
  { name: 'Sepia', bg: '#f2e8d5', fg: '#22190f' },
  { name: 'Paper', bg: '#ffffff', fg: '#141414' },
  { name: 'Mint', bg: '#0f231c', fg: '#d8f5e5' },
  { name: 'Plum', bg: '#241318', fg: '#f7dde4' },
];

const area = () => chrome.storage[STORAGE_AREA];

export function sanitize(raw = {}) {
  const bg = normalizeHex(raw.bg, DEFAULTS.bg);
  const fgAuto = raw.fgAuto !== false;
  return {
    bg,
    fgAuto,
    fg: normalizeHex(raw.fg, fgAuto ? autoFg(bg) : DEFAULTS.fg),
    mode: ['smart', 'mono', 'off'].includes(raw.mode) ? raw.mode : DEFAULTS.mode,
    gamma:
      Number.isFinite(Number(raw.gamma)) && Number(raw.gamma) >= 0.4 && Number(raw.gamma) <= 2
        ? Number(raw.gamma)
        : DEFAULTS.gamma,
    enabled: raw.enabled !== false,
    autoOpen: raw.autoOpen !== false,
    zoomMode: ZOOM_MODES.includes(raw.zoomMode) ? raw.zoomMode : DEFAULTS.zoomMode,
    zoom:
      Number.isFinite(Number(raw.zoom)) && Number(raw.zoom) >= 0.25 && Number(raw.zoom) <= 5
        ? Number(raw.zoom)
        : DEFAULTS.zoom,
  };
}

export function loadSettings() {
  return new Promise((resolve) => {
    try {
      area().get(DEFAULTS, (stored) => {
        resolve(sanitize({ ...DEFAULTS, ...(stored || {}) }));
      });
    } catch {
      resolve(sanitize(DEFAULTS));
    }
  });
}

export function saveSettings(patch) {
  return new Promise((resolve) => {
    try {
      area().set(patch, () => resolve(sanitize(patch)));
    } catch {
      resolve(sanitize(patch));
    }
  });
}

/**
 * Re-run `callback` whenever settings change elsewhere. The callback receives only
 * the keys that actually changed — merge them onto your current settings and run
 * them through `sanitize` yourself.
 */
export function watchSettings(callback) {
  if (!chrome.storage?.onChanged) return () => {};
  const handler = (changes, areaName) => {
    if (areaName !== STORAGE_AREA) return;
    const patch = {};
    for (const key of Object.keys(DEFAULTS)) {
      if (key in changes) patch[key] = changes[key].newValue;
    }
    if (Object.keys(patch).length) callback(patch);
  };
  chrome.storage.onChanged.addListener(handler);
  return () => chrome.storage.onChanged.removeListener(handler);
}

/** Resolve stored hex strings into the arrays the recolor engine wants. */
export function resolveColors(settings) {
  const bgHex = normalizeHex(settings.bg, DEFAULTS.bg);
  const fgHex = settings.fgAuto ? autoFg(bgHex) : normalizeHex(settings.fg, autoFg(bgHex));
  return {
    bgHex,
    fgHex,
    bg: hexToRgb(bgHex),
    fg: hexToRgb(fgHex),
    darkPaper: isDarkColor(bgHex),
  };
}
