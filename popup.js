import { loadSettings, saveSettings, sanitize, PRESETS } from './lib/settings.js';
import { autoFg } from './lib/recolor.js';
import { putFile } from './lib/blobstore.js';

const $ = (id) => document.getElementById(id);
const ui = {
  tabLabel: $('tabLabel'),
  openTabBtn: $('openTabBtn'),
  openLocalBtn: $('openLocalBtn'),
  master: $('master'),
  masterLabel: $('masterLabel'),
  masterHint: $('masterHint'),
  enabled: $('enabled'),
  autoGroup: $('autoGroup'),
  swatches: $('swatches'),
  bgColor: $('bgColor'),
  bgValue: $('bgValue'),
  fgColor: $('fgColor'),
  fgValue: $('fgValue'),
  fgPicker: $('fgPicker'),
  fgAuto: $('fgAuto'),
  modeHint: $('modeHint'),
  autoOpen: $('autoOpen'),
  fileInput: $('fileInput'),
};

const MODE_HINTS = {
  smart: 'Colored headings and charts keep their hue; the paper is recolored.',
  mono: 'Strictly two colors: paper and ink. Best for text-heavy documents.',
  off: 'Shows PDFs as authored — handy for checking the original.',
};

const VIEWER = chrome.runtime.getURL('viewer.html');
let settings = sanitize({});
let currentTab = null;

function fileNameFromUrl(url) {
  try {
    const last = new URL(url).pathname.split('/').filter(Boolean).pop();
    return last ? decodeURIComponent(last) : url;
  } catch {
    return url;
  }
}

async function activeTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab || null;
  } catch {
    return null;
  }
}

function renderSwatches() {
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

function syncUi() {
  const on = settings.enabled;
  const effectiveFg = settings.fgAuto ? autoFg(settings.bg) : settings.fg;

  ui.enabled.checked = on;
  ui.master.classList.toggle('is-off', !on);
  ui.masterLabel.textContent = on ? 'Night PDF is on' : 'Night PDF is off';
  ui.masterHint.textContent = on
    ? 'PDFs reopen in the tab you are in, on your paper color.'
    : 'PDFs open in Chrome\u2019s own viewer, and pages already open here show their original colors.';
  ui.autoGroup.classList.toggle('is-dimmed', !on);

  ui.bgColor.value = settings.bg;
  ui.bgValue.textContent = settings.bg;
  ui.fgColor.value = effectiveFg;
  ui.fgValue.textContent = effectiveFg;
  ui.fgAuto.checked = settings.fgAuto;
  ui.fgPicker.classList.toggle('is-disabled', settings.fgAuto);
  ui.autoOpen.checked = settings.autoOpen;
  ui.modeHint.textContent = MODE_HINTS[settings.mode] || MODE_HINTS.smart;
  for (const button of ui.swatches.children) {
    button.setAttribute('aria-pressed', String(!settings.fgAuto && button.dataset.bg === settings.bg));
  }
  for (const button of document.querySelectorAll('.segmented button')) {
    button.setAttribute('aria-checked', String(button.dataset.mode === settings.mode));
  }
}

function renderTabState() {
  const url = currentTab?.url || '';
  const on = settings.enabled;
  ui.openLocalBtn.disabled = !on;
  if (!on) {
    ui.tabLabel.textContent = 'Turn Night PDF on to recolor PDFs.';
    ui.openTabBtn.disabled = true;
    return;
  }
  if (!url) {
    ui.tabLabel.textContent = 'This tab cannot be opened';
    ui.openTabBtn.disabled = true;
    return;
  }
  if (url.startsWith(VIEWER)) {
    ui.tabLabel.textContent = 'Already open in Night PDF';
    ui.openTabBtn.disabled = true;
    return;
  }
  if (/^(https?|file):/i.test(url)) {
    const name = fileNameFromUrl(url);
    ui.tabLabel.textContent = name.length > 46 ? `${name.slice(0, 45)}…` : name;
    ui.openTabBtn.disabled = false;
    return;
  }
  ui.tabLabel.textContent = 'Open a PDF tab to use this button';
  ui.openTabBtn.disabled = true;
}

function render() {
  syncUi();
  renderTabState();
}

async function update(patch) {
  settings = sanitize({ ...settings, ...patch });
  render();
  await saveSettings(patch);
}

async function openInViewer(payload) {
  const tab = await activeTab();
  try {
    await chrome.runtime.sendMessage({ type: 'open-viewer', tabId: tab?.id, ...payload });
    window.close();
  } catch (error) {
    ui.openLocalBtn.textContent = `Could not open Night PDF: ${error?.message || error}`;
  }
}

function bindEvents() {
  ui.enabled.addEventListener('change', () => update({ enabled: ui.enabled.checked }));

  ui.swatches.addEventListener('click', (event) => {
    const button = event.target.closest('.swatch');
    if (!button) return;
    update({ bg: button.dataset.bg, fg: button.dataset.fg, fgAuto: false });
  });

  ui.bgColor.addEventListener('input', () => {
    const bg = ui.bgColor.value;
    ui.bgValue.textContent = bg;
    update(settings.fgAuto ? { bg, fg: autoFg(bg) } : { bg });
  });

  ui.fgColor.addEventListener('input', () => {
    ui.fgValue.textContent = ui.fgColor.value;
    update({ fg: ui.fgColor.value, fgAuto: false });
  });

  ui.fgAuto.addEventListener('change', () => {
    update(settings.fgAuto ? { fgAuto: false } : { fgAuto: true, fg: autoFg(settings.bg) });
  });

  ui.autoOpen.addEventListener('change', () => update({ autoOpen: ui.autoOpen.checked }));

  document.querySelector('.segmented').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-mode]');
    if (!button) return;
    update({ mode: button.dataset.mode });
  });

  ui.openTabBtn.addEventListener('click', () => {
    if (settings.enabled) openInViewer({ url: currentTab?.url });
  });

  ui.openLocalBtn.addEventListener('click', () => {
    if (settings.enabled) ui.fileInput.click();
  });

  ui.fileInput.addEventListener('change', async () => {
    const file = ui.fileInput.files?.[0];
    ui.fileInput.value = '';
    if (!file) return;
    try {
      const buffer = await file.arrayBuffer();
      const key = await putFile(buffer, file.name);
      await openInViewer({ idbKey: key });
    } catch (error) {
      ui.openLocalBtn.textContent = `Could not open that file: ${error?.message || error}`;
    }
  });
}

async function boot() {
  settings = await loadSettings();
  renderSwatches();
  bindEvents();

  currentTab = await activeTab();
  render();

  ui.tabLabel.title = currentTab?.url || '';
}

boot().catch((error) => {
  ui.tabLabel.textContent = `Night PDF could not start: ${error?.message || error}`;
});
