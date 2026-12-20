import { loadSettings, watchSettings } from './lib/settings.js';

const VIEWER_URL = chrome.runtime.getURL('viewer.html');
const PDF_URL_HINT = /\.pdf($|[?#])/i;
const FETCHABLE = /^(https?|file):/i;
const TAKEOVER_KEY = 'takenOverTabs';

function viewerLink({ file, idbKey } = {}) {
  const params = new URLSearchParams();
  if (file) params.set('file', file);
  if (idbKey !== undefined && idbKey !== null) params.set('idb', String(idbKey));
  const query = params.toString();
  return query ? `${VIEWER_URL}?${query}` : VIEWER_URL;
}

/**
 * Open the viewer in the tab the user is already looking at. Only falls back to a
 * new tab when that tab cannot be navigated away (special pages, already closed, …).
 */
async function openViewer(options = {}, tabId) {
  const url = viewerLink(options);
  if (Number.isInteger(tabId) && tabId >= 0) {
    try {
      await chrome.tabs.update(tabId, { url });
      return;
    } catch (error) {
      console.warn('[night-pdf] could not reuse the current tab, opening a new one', error);
    }
  }
  await chrome.tabs.create({ url });
}

/* ------------------------------------------ tabs Night PDF has taken over
 *
 * Every viewer tab tells the service worker which PDF it replaced, so the on/off
 * switch can hand those tabs straight back to Chrome's own viewer and take them
 * over again. Kept in session storage: it only makes sense for this browser run.
 */

async function takenOverTabs() {
  try {
    const stored = await chrome.storage.session.get(TAKEOVER_KEY);
    return stored[TAKEOVER_KEY] || {};
  } catch {
    return {};
  }
}

async function setTakenOverTabs(map) {
  try {
    await chrome.storage.session.set({ [TAKEOVER_KEY]: map });
  } catch {
    /* session storage unavailable — the switch just loses hand-back for old tabs */
  }
}

async function rememberTakeover(tabId, originalUrl) {
  if (!Number.isInteger(tabId) || !originalUrl) return;
  const map = await takenOverTabs();
  map[String(tabId)] = originalUrl;
  await setTakenOverTabs(map);
}

async function forgetTakeovers(tabIds) {
  if (!tabIds.length) return;
  const map = await takenOverTabs();
  let changed = false;
  for (const id of tabIds) {
    if (id in map) {
      delete map[id];
      changed = true;
    }
  }
  if (changed) await setTakenOverTabs(map);
}

/** Off: give every taken-over tab back to Chrome's own PDF viewer. */
async function handBackTakenOverTabs() {
  const map = await takenOverTabs();
  const gone = [];
  for (const [tabId, url] of Object.entries(map)) {
    try {
      await chrome.tabs.update(Number(tabId), { url });
    } catch {
      gone.push(tabId);
    }
  }
  await forgetTakeovers(gone);
}

/** On: take the handed-back tabs over again. */
async function retakeTakenOverTabs() {
  const map = await takenOverTabs();
  const gone = [];
  for (const [tabId, url] of Object.entries(map)) {
    try {
      await chrome.tabs.update(Number(tabId), { url: viewerLink({ file: url }) });
    } catch {
      gone.push(tabId);
    }
  }
  await forgetTakeovers(gone);
}

chrome.tabs.onRemoved.addListener((tabId) => {
  forgetTakeovers([String(tabId)]);
});

/* ------------------------------------------------------------- context menus */

function createMenus() {
  chrome.contextMenus.create({
    id: 'open-page',
    title: 'Open this page in Night PDF',
    contexts: ['page'],
  });
  chrome.contextMenus.create({
    id: 'open-link',
    title: 'Open link in Night PDF',
    contexts: ['link'],
    targetUrlPatterns: ['http://*/*', 'https://*/*', 'file:///*'],
  });
}

chrome.runtime.onInstalled.addListener(() => chrome.contextMenus.removeAll(() => createMenus()));
chrome.runtime.onStartup.addListener(() => chrome.contextMenus.removeAll(() => createMenus()));

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const isLink = info.menuItemId === 'open-link';
  const url = isLink ? info.linkUrl : info.pageUrl || tab?.url;
  if (!url || !FETCHABLE.test(url)) return;
  // A right-clicked link opens in a new tab, like every other link action;
  // "this page" takes over the tab you are already in.
  await openViewer({ file: url }, isLink ? undefined : tab?.id);
});

/* -------------------------------------------------- auto-open .pdf navigations */

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  const url = changeInfo.url;
  if (!url || !FETCHABLE.test(url) || !PDF_URL_HINT.test(url)) return;
  const settings = await loadSettings();
  if (!settings.enabled || !settings.autoOpen) return;
  try {
    await chrome.tabs.update(tabId, { url: viewerLink({ file: url }) });
  } catch (error) {
    console.warn('[night-pdf] could not redirect tab', error);
  }
});

/* --------------------------------------------------------------- the switch */

watchSettings((patch) => {
  if (!('enabled' in patch)) return;
  if (patch.enabled === false) {
    handBackTakenOverTabs().catch((error) =>
      console.warn('[night-pdf] could not hand tabs back', error)
    );
  } else {
    retakeTakenOverTabs().catch((error) =>
      console.warn('[night-pdf] could not take tabs back', error)
    );
  }
});

/* ---------------------------------------------------------------- from popup */

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'viewer-opened') {
    // A viewer tab booted with a real PDF behind it: remember what it replaced.
    rememberTakeover(sender?.tab?.id, message.originalUrl)
      .catch(() => {})
      .finally(() => sendResponse({ ok: true }));
    return true; // respond once the tab is remembered
  }
  if (message?.type !== 'open-viewer') return undefined;
  (async () => {
    const { url, idbKey, tabId } = message;
    if (idbKey !== undefined && idbKey !== null) {
      await openViewer({ idbKey }, tabId);
    } else if (url) {
      await openViewer({ file: url }, tabId);
    } else {
      await openViewer({}, tabId);
    }
    sendResponse({ ok: true });
  })();
  return true; // the response arrives after the tab is updated
});
