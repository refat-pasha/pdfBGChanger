import test from 'node:test';
import assert from 'node:assert/strict';
import {
  recolorPixels,
  hexToRgb,
  rgbToHex,
  normalizeHex,
  autoFg,
  luminance,
} from '../lib/recolor.js';

const bg = hexToRgb('#0b0d10'); // near-black paper
const fg = hexToRgb('#ece7de'); // warm white ink

function px(r, g, b, a = 255) {
  return new Uint8ClampedArray([r, g, b, a]);
}

function recolor(pixels, options = {}) {
  const data = pixels.slice();
  recolorPixels(data, { bg, fg, mode: 'smart', gamma: 1, ...options });
  return {
    rgb: [data[0], data[1], data[2]],
    alpha: data[3],
    raw: data,
  };
}

const near = (actual, expected, tolerance = 2) =>
  actual.every((value, index) => Math.abs(value - expected[index]) <= tolerance);

test('hex helpers round-trip and normalize', () => {
  assert.equal(normalizeHex('#ABC'), '#aabbcc');
  assert.equal(normalizeHex('0b0d10'), '#0b0d10');
  assert.equal(normalizeHex('nope', '#123456'), '#123456');
  assert.equal(rgbToHex(hexToRgb('#0E1626')), '#0e1626');
});

test('auto ink flips with paper brightness', () => {
  assert.ok(Math.abs(luminance(hexToRgb('#ffffff')) - 1) < 1e-6);
  assert.ok(luminance(hexToRgb(autoFg('#000000'))) > 0.7, 'dark paper gets light ink');
  assert.ok(luminance(hexToRgb(autoFg('#ffffff'))) < 0.2, 'light paper gets dark ink');
});

test('white paper becomes the chosen background', () => {
  const { rgb, alpha } = recolor(px(255, 255, 255));
  assert.ok(near(rgb, bg), `expected ${bg}, got ${rgb}`);
  assert.equal(alpha, 255);
});

test('black ink becomes the chosen ink color', () => {
  const { rgb } = recolor(px(0, 0, 0));
  assert.ok(near(rgb, fg), `expected ${fg}, got ${rgb}`);
});

test('transparent pixels are treated as paper', () => {
  const { rgb, alpha } = recolor(px(0, 0, 0, 0));
  assert.ok(near(rgb, bg));
  assert.equal(alpha, 255, 'output is opaque so the page never shows through');
});

test('antialiased grey lands between paper and ink', () => {
  const mid = recolor(px(128, 128, 128)).rgb;
  const dark = recolor(px(0, 0, 0)).rgb;
  const light = recolor(px(255, 255, 255)).rgb;
  assert.ok(mid[0] > light[0] && mid[0] < dark[0], `mid ${mid} should sit between ${light} and ${dark}`);
});

test('smart mode keeps the hue of colored marks', () => {
  // A muted blue heading: hue must survive, brightness must increase on dark paper.
  const input = px(40, 70, 160);
  const smart = recolor(input, { mode: 'smart' }).rgb;
  assert.ok(smart[2] > smart[0], 'blue channel still dominant');
  assert.ok(smart[2] > 160, `expected a lifted blue, got ${smart}`);

});

test('mono mode keeps ink coverage but drops the hue', () => {
  const input = px(40, 70, 160);
  const mono = recolor(input, { mode: 'mono' }).rgb;
  // Every channel must sit at the same point on the paper -> ink line.
  const t = [0, 1, 2].map((c) => (mono[c] - bg[c]) / (fg[c] - bg[c]));
  assert.ok(Math.max(...t) - Math.min(...t) < 0.02, `expected a neutral blend, got t=${t}`);
  const smart = recolor(input, { mode: 'smart' }).rgb;
  assert.notDeepEqual(mono, smart, 'smart mode keeps the color, mono does not');
});

test('light paper keeps authored ink colors', () => {
  const sepia = hexToRgb('#f2e8d5');
  const { rgb } = recolor(px(40, 70, 160), { bg: sepia, fg: hexToRgb('#22190f') });
  assert.ok(rgb[2] > rgb[0], 'hue preserved');
  assert.ok(rgb[2] < 180, 'not brightened for a light page');
});

test('mono mode maps solid black to ink and solid white to paper', () => {
  assert.ok(near(recolor(px(0, 0, 0), { mode: 'mono' }).rgb, fg));
  assert.ok(near(recolor(px(255, 255, 255), { mode: 'mono' }).rgb, bg));
});

test('ink strength makes text bolder, and 1 is the identity', () => {
  const source = px(190, 190, 190);
  const neutral = recolor(source, { gamma: 1 }).rgb;
  const bold = recolor(source, { gamma: 1.8 }).rgb;
  const faint = recolor(source, { gamma: 0.6 }).rgb;
  assert.ok(bold[0] > neutral[0], 'stronger ink moves toward the ink color');
  assert.ok(faint[0] < neutral[0], 'weaker ink moves back toward the paper');
});

test('original mode leaves pixels untouched', () => {
  const { rgb } = recolor(px(200, 30, 30), { mode: 'off' });
  assert.deepEqual(rgb, [200, 30, 30]);
});

test('every pixel of a mixed buffer is rewritten and stays in range', () => {
  const data = new Uint8ClampedArray(4 * 64);
  for (let i = 0; i < 64; i += 1) {
    data[i * 4] = (i * 4) % 256;
    data[i * 4 + 1] = (i * 7) % 256;
    data[i * 4 + 2] = (i * 11) % 256;
    data[i * 4 + 3] = i % 2 === 0 ? 255 : 64;
  }
  const out = data.slice();
  recolorPixels(out, { bg, fg, mode: 'smart', gamma: 1.3 });
  for (let i = 0; i < out.length; i += 4) {
    assert.equal(out[i + 3], 255);
    assert.ok(out[i] >= 0 && out[i] <= 255);
  }
});
