/**
 * pip_window.js — Firefox PiP fallback player
 * 1) Requests a captureStream() pipe from the content script (primary)
 * 2) Falls back to tabs.captureVisibleTab snapshots
 * 3) Last resort: getDisplayMedia screen/tab capture
 */

const params = new URLSearchParams(window.location.search);
const tabId = Number(params.get('tabId'));
const videoId = params.get('videoId');
const frameId = Number(params.get('frameId') || '0');

const player = document.getElementById('player');
const snapshot = document.getElementById('snapshot');
const statusEl = document.getElementById('status');
const closeBtn = document.getElementById('close-btn');

let streamPort = null;
let mediaSource = null;
let sourceBuffer = null;
let chunkQueue = [];
let isAppending = false;
let snapshotTimer = null;
let usingSnapshotFallback = false;

function setStatus(text) {
  statusEl.textContent = text;
}

function hideStatusSoon(delayMs = 2500) {
  window.setTimeout(() => {
    statusEl.style.opacity = '0';
  }, delayMs);
}

closeBtn.addEventListener('click', () => {
  window.close();
});

window.addEventListener('beforeunload', () => {
  if (streamPort) {
    streamPort.disconnect();
  }
  if (snapshotTimer) {
    clearInterval(snapshotTimer);
  }
  if (player.srcObject) {
    player.srcObject.getTracks().forEach((track) => track.stop());
  }
});

/**
 * Sends a message to the content script in the target tab/frame.
 */
async function sendToContentScript(message) {
  return browser.tabs.sendMessage(tabId, message, { frameId });
}

/**
 * Drains queued WebM chunks into the MediaSource buffer sequentially.
 */
function drainChunkQueue() {
  if (!sourceBuffer || isAppending || chunkQueue.length === 0) {
    return;
  }

  if (sourceBuffer.updating) {
    return;
  }

  isAppending = true;
  const nextChunk = chunkQueue.shift();

  try {
    sourceBuffer.appendBuffer(nextChunk);
  } catch (error) {
    console.error('[Universal PiP] MSE append failed:', error);
    isAppending = false;
  }
}

/**
 * Primary playback path: MSE fed by MediaRecorder chunks from the content script.
 */
function setupMediaSource(mimeType) {
  mediaSource = new MediaSource();
  player.src = URL.createObjectURL(mediaSource);
  player.muted = false;

  mediaSource.addEventListener('sourceopen', () => {
    const effectiveMime = mimeType || 'video/webm';

    try {
      sourceBuffer = mediaSource.addSourceBuffer(effectiveMime);
    } catch {
      // Some browsers reject codec strings from MediaRecorder; fall back to generic WebM
      sourceBuffer = mediaSource.addSourceBuffer('video/webm');
    }

    sourceBuffer.addEventListener('updateend', () => {
      isAppending = false;
      drainChunkQueue();
    });

    drainChunkQueue();
  });
}

/**
 * Opens a long-lived port so the content script can push captureStream() chunks.
 */
async function startStreamFromContentScript() {
  setStatus('Requesting video stream…');

  // Nudge the source video to play so captureStream() produces frames
  await sendToContentScript({ action: 'playVideo', videoId }).catch(() => {});

  streamPort = browser.runtime.connect({ name: 'pip-stream' });

  streamPort.onMessage.addListener((message) => {
    if (message.type === 'stream-started') {
      setupMediaSource(message.mimeType);
      setStatus('Streaming');
      hideStatusSoon();
      return;
    }

    if (message.type === 'chunk' && message.buffer) {
      chunkQueue.push(new Uint8Array(message.buffer));
      drainChunkQueue();
      return;
    }

    if (message.type === 'stream-error') {
      throw new Error(message.message || 'Stream error');
    }
  });

  streamPort.onDisconnect.addListener(() => {
    if (!usingSnapshotFallback && player.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
      setStatus('Stream ended');
    }
  });

  streamPort.postMessage({ action: 'startStream', videoId });

  // If no frames arrive quickly, escalate to snapshot/display-media fallbacks
  await new Promise((resolve) => setTimeout(resolve, 2000));

  if (player.readyState < HTMLMediaElement.HAVE_CURRENT_DATA && chunkQueue.length === 0) {
    throw new Error('No stream data received');
  }
}

/**
 * Secondary fallback: poll captureVisibleTab and show JPEG snapshots.
 */
async function startSnapshotFallback() {
  usingSnapshotFallback = true;
  player.style.display = 'none';
  snapshot.style.display = 'block';
  setStatus('Snapshot fallback');

  const tab = await browser.tabs.get(tabId);
  const windowId = tab.windowId;

  const captureOnce = async () => {
    const response = await browser.runtime.sendMessage({
      action: 'captureVisibleTab',
      windowId
    });

    if (response?.ok && response.dataUrl) {
      snapshot.src = response.dataUrl;
    }
  };

  await captureOnce();
  snapshotTimer = window.setInterval(captureOnce, 500);
  hideStatusSoon();
}

/**
 * Last-resort fallback: ask the user to share the tab/window via getDisplayMedia.
 */
async function startDisplayMediaFallback() {
  usingSnapshotFallback = false;
  snapshot.style.display = 'none';
  player.style.display = 'block';
  setStatus('Select the tab to share…');

  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: 30 },
    audio: true
  });

  player.srcObject = stream;
  player.muted = false;
  await player.play();
  setStatus('Display capture');
  hideStatusSoon();

  // Close the popup when the user stops sharing from the browser UI
  stream.getVideoTracks()[0]?.addEventListener('ended', () => window.close());
}

/**
 * Boot sequence: stream → snapshots → getDisplayMedia.
 */
async function boot() {
  if (!tabId || !videoId) {
    setStatus('Missing tab/video parameters');
    return;
  }

  try {
    const meta = await sendToContentScript({ action: 'getVideoMeta', videoId });
    if (!meta?.found) {
      throw new Error('Video element not found in page');
    }
  } catch (error) {
    console.warn('[Universal PiP] Could not query video meta:', error);
  }

  try {
    await startStreamFromContentScript();
    return;
  } catch (streamError) {
    console.warn('[Universal PiP] Stream path failed:', streamError);
    if (streamPort) {
      streamPort.disconnect();
      streamPort = null;
    }
  }

  try {
    await startSnapshotFallback();
    return;
  } catch (snapshotError) {
    console.warn('[Universal PiP] Snapshot fallback failed:', snapshotError);
    if (snapshotTimer) {
      clearInterval(snapshotTimer);
      snapshotTimer = null;
    }
  }

  try {
    await startDisplayMediaFallback();
  } catch (displayError) {
    console.error('[Universal PiP] All fallbacks failed:', displayError);
    setStatus('Unable to start PiP');
  }
}

boot();
