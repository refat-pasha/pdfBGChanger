import { loadSettings, watchSettings } from './lib/settings.js';

const VIEWER_URL = chrome.runtime.getURL('viewer.html');
const PDF_URL_HINT = /\.pdf($|[?#])/i;
const FETCHABLE = /^(https?|file):/i;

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

/** Menus only exist while the extension is enabled. */
function syncMenus() {
  loadSettings()
    .then(({ enabled }) => {
      chrome.contextMenus.removeAll(() => {
        if (enabled) createMenus();
      });
    })
    .catch((error) => console.warn('[night-pdf] menu sync failed', error));
}

chrome.runtime.onInstalled.addListener(syncMenus);
chrome.runtime.onStartup.addListener(syncMenus);
watchSettings((patch) => {
  if ('enabled' in patch) syncMenus();
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const { enabled } = await loadSettings();
  if (!enabled) return;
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

/* --------------------------------------------------------------- from popup */

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type !== 'open-viewer') return undefined;
  (async () => {
    const { enabled } = await loadSettings();
    if (!enabled) {
      sendResponse({ ok: false, disabled: true });
      return;
    }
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
