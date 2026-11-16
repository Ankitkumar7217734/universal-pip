/* global browser */
// In a Chrome MV3 service worker the polyfill is loaded here. In a Firefox
// event page (which has no importScripts) the manifest's background.scripts
// list loads the polyfill before this file instead.
if (typeof importScripts === 'function') {
  importScripts('polyfill/browser-polyfill.min.js');
}

const PIP_WINDOW_URL = browser.runtime.getURL('pip_window.html');

/**
 * storage.session survives service-worker restarts on Chrome MV3 and needs no
 * "tabs" permission (unlike the old live-window URL scan). Falls back to a
 * no-op store where the area is unavailable, so reuse quietly degrades to
 * "always open a new window" instead of throwing.
 */
const sessionStore =
  browser.storage?.session
    ? browser.storage.session
    : { async get() { return {}; }, async set() {} };

/**
 * Builds the extension URL for pip_window.html with routing query parameters.
 * windowId rides along so the snapshot fallback can call tabs.captureVisibleTab
 * without needing the "tabs" permission; src names the OS window title.
 */
function buildPipWindowUrl({ tabId, videoId, frameId, windowId, sourceHost }) {
  const params = new URLSearchParams({
    tabId: String(tabId),
    videoId: String(videoId),
    frameId: String(frameId ?? 0),
    windowId: String(windowId ?? 0)
  });
  if (sourceHost) {
    params.set('src', sourceHost);
  }
  return `${PIP_WINDOW_URL}?${params.toString()}`;
}

/**
 * Stable storage key binding one pip window to one video in one tab/frame.
 */
function pipWindowStorageKey({ tabId, videoId, frameId }) {
  return `pipWindow:${tabId}:${videoId}:${frameId ?? 0}`;
}

/**
 * Extracts the hostname from a page URL for the window title; '' when absent
 * or unparsable (about:blank, sandboxed frames, …).
 */
function getHostname(pageUrl) {
  try {
    return pageUrl ? new URL(pageUrl).hostname : '';
  } catch {
    return '';
  }
}

/**
 * Opens (or focuses) the borderless popup used as Firefox's PiP substitute.
 */
async function openPipWindow({ tabId, videoId, frameId, windowId, sourceHost }) {
  const storageKey = pipWindowStorageKey({ tabId, videoId, frameId });
  const existingWindowId = (await sessionStore.get(storageKey))[storageKey];

  // Focus an already-open floater instead of spawning duplicates
  if (existingWindowId !== undefined) {
    try {
      await browser.windows.update(existingWindowId, { focused: true });
      return { windowId: existingWindowId, reused: true };
    } catch {
      // Window vanished between the query and the focus call; fall through
      // and create a fresh one.
    }
  }

  const url = buildPipWindowUrl({ tabId, videoId, frameId, windowId, sourceHost });

  // Chromium strictly validates windows.create and REJECTS alwaysOnTop there
  // ("Unexpected property"), while Firefox supports it. windows.update accepts
  // alwaysOnTop in both, so set it after creation.
  const created = await browser.windows.create({
    url,
    type: 'popup',
    width: 448,
    height: 252,
    focused: true
  });

  try {
    await browser.windows.update(created.id, { alwaysOnTop: true });
  } catch {
    // Cosmetic only; ignore platforms that refuse it.
  }

  await sessionStore.set({ [storageKey]: created.id });
  return { windowId: created.id, reused: false };
}

browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === 'openPipWindow') {
    const tabId = sender.tab?.id ?? message.tabId;
    const frameId = sender.frameId ?? message.frameId ?? 0;

    if (tabId === undefined) {
      sendResponse({ ok: false, error: 'Missing tab id' });
      return false;
    }

    openPipWindow({
      tabId,
      videoId: message.videoId,
      frameId,
      // sender.tab.windowId is exposed without the "tabs" permission
      windowId: sender.tab?.windowId ?? message.windowId,
      sourceHost: getHostname(message.pageUrl)
    })
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));

    // Keep the message channel open for the async windows.create() call
    return true;
  }

  if (message.action === 'captureVisibleTab') {
    // captureVisibleTab expects a window id, not a tab id
    const windowId = message.windowId;

    browser.tabs
      .captureVisibleTab(windowId, { format: 'jpeg', quality: 80 })
      .then((dataUrl) => sendResponse({ ok: true, dataUrl }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));

    return true;
  }

  return false;
});
