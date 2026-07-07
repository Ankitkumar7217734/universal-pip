/* global browser */
// Load the polyfill first so every API call below can use promise-based browser.*
importScripts('polyfill/browser-polyfill.min.js');

// Reuse popup windows per tab so repeated PiP clicks replace the existing floater
const openPipWindows = new Map();

/**
 * Builds the extension URL for pip_window.html with routing query parameters.
 */
function buildPipWindowUrl({ tabId, videoId, frameId }) {
  const params = new URLSearchParams({
    tabId: String(tabId),
    videoId: String(videoId),
    frameId: String(frameId ?? 0)
  });
  return `${browser.runtime.getURL('pip_window.html')}?${params.toString()}`;
}

/**
 * Opens (or focuses) the borderless popup used as Firefox's PiP substitute.
 */
async function openPipWindow({ tabId, videoId, frameId }) {
  const windowKey = `${tabId}:${frameId ?? 0}:${videoId}`;
  const existingWindowId = openPipWindows.get(windowKey);

  // Focus an already-open floater instead of spawning duplicates
  if (existingWindowId !== undefined) {
    try {
      await browser.windows.update(existingWindowId, { focused: true });
      return { windowId: existingWindowId, reused: true };
    } catch {
      openPipWindows.delete(windowKey);
    }
  }

  const url = buildPipWindowUrl({ tabId, videoId, frameId });

  const created = await browser.windows.create({
    url,
    type: 'popup',
    width: 400,
    height: 225,
    focused: true,
    // Honored on some platforms (notably Firefox); silently ignored elsewhere
    alwaysOnTop: true
  });

  if (created.id !== undefined) {
    openPipWindows.set(windowKey, created.id);

    // Drop tracking entry when the user closes the popup
    const onRemoved = (removedId) => {
      if (removedId === created.id) {
        openPipWindows.delete(windowKey);
        browser.windows.onRemoved.removeListener(onRemoved);
      }
    };
    browser.windows.onRemoved.addListener(onRemoved);
  }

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
      frameId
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

// Honor the toolbar popup toggle: disable enhancement on demand
browser.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'sync' || !changes.enabled) {
    return;
  }

  // Content scripts re-read storage on their own; this hook is reserved for future use
  console.info('[Universal PiP] Extension enabled:', changes.enabled.newValue !== false);
});
