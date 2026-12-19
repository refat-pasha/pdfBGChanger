/**
 * Pure color math for Night PDF. No DOM, no chrome.* — safe to unit test in Node.
 *
 * The recolor model treats a rendered PDF page as *ink on paper*:
 *   - every pixel is first composited over white paper (PDF.js canvases are transparent)
 *   - its luminance tells us how much "ink" is at that spot
 *   - the paper is then replaced by the chosen background color
 *   - the ink is replaced by the chosen text color (or kept colorful in smart mode)
 */

export const MODES = ['smart', 'mono', 'off'];

export function normalizeHex(value, fallback = '#000000') {
  if (typeof value !== 'string') return fallback;
  let v = value.trim().replace(/^#/, '');
  if (/^[0-9a-f]{3}$/i.test(v)) {
    v = v[0] + v[0] + v[1] + v[1] + v[2] + v[2];
  }
  if (!/^[0-9a-f]{6}$/i.test(v)) return fallback;
  return '#' + v.toLowerCase();
}

export function hexToRgb(hex) {
  const h = normalizeHex(hex).slice(1);
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16),
  ];
}

export function rgbToHex(rgb) {
  return (
    '#' +
    rgb
      .slice(0, 3)
      .map((c) => Math.max(0, Math.min(255, Math.round(c))).toString(16).padStart(2, '0'))
      .join('')
  );
}

/** sRGB relative luminance, 0 (black) … 1 (white). */
export function luminance(rgb) {
  return (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255;
}

export function isDarkColor(hex) {
  return luminance(hexToRgb(hex)) < 0.45;
}

/** A legible ink color to pair with the given paper color. */
export function autoFg(hex) {
  return isDarkColor(hex) ? '#ece7de' : '#171512';
}

/**
 * Rewrite an RGBA buffer (as returned by CanvasRenderingContext2D#getImageData)
 * so that paper becomes `bg` and marks become `fg`.
 *
 * @param {Uint8ClampedArray} data RGBA pixels, mutated in place.
 * @param {{bg: number[], fg: number[], mode?: string, gamma?: number}} options
 *   bg / fg are [r, g, b] arrays in 0…255.
 */
export function recolorPixels(data, options) {
  const bg = options.bg;
  const fg = options.fg;
  const mode = MODES.includes(options.mode) ? options.mode : 'smart';
  const gamma = Number.isFinite(options.gamma) && options.gamma > 0 ? options.gamma : 1;

  if (mode === 'off') return data;

  const keepColor = mode === 'smart';
  const brighten = luminance(bg) < 0.5; // dark paper => marks must be lightened
  const exponent = 1 / gamma; // >1 lifts midtones (bolder text), <1 fades them
  const usePow = exponent !== 1;

  const [bgR, bgG, bgB] = bg;
  const [fgR, fgG, fgB] = fg;

  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3];

    // Composite the (usually transparent) canvas pixel over white paper.
    let r = data[i] / 255;
    let g = data[i + 1] / 255;
    let b = data[i + 2] / 255;
    if (a !== 255) {
      const t = a / 255;
      const paper = 1 - t;
      r = r * t + paper;
      g = g * t + paper;
      b = b * t + paper;
    }

    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    let ink = 1 - lum;

    // Fast paths: untouched paper, and solid ink.
    if (ink <= 0.004) {
      data[i] = bgR;
      data[i + 1] = bgG;
      data[i + 2] = bgB;
      data[i + 3] = 255;
      continue;
    }
    if (usePow && ink < 0.996) ink = Math.pow(ink, exponent);

    let inkR = fgR;
    let inkG = fgG;
    let inkB = fgB;

    if (keepColor) {
      const max = r > g ? (r > b ? r : b) : g > b ? g : b;
      const min = r < g ? (r < b ? r : b) : g < b ? g : b;
      // Chromatic pixels keep their hue (colored headings, charts, highlights).
      if (max - min > 0.06 && max > 0.02) {
        if (brighten) {
          // Lift the color to full brightness so it reads on dark paper.
          const k = 255 / max;
          inkR = r * k;
          inkG = g * k;
          inkB = b * k;
        } else {
          // Light paper: keep the authored ink color as-is.
          inkR = r * 255;
          inkG = g * 255;
          inkB = b * 255;
        }
      }
    }

    data[i] = bgR + (inkR - bgR) * ink;
    data[i + 1] = bgG + (inkG - bgG) * ink;
    data[i + 2] = bgB + (inkB - bgB) * ink;
    data[i + 3] = 255;
  }

  return data;
}
