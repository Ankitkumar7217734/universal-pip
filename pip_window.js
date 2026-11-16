/**
 * pip_window.js — floating PiP fallback player
 * Playback: captureStream() piped from the content script into MSE (primary),
 * tabs.captureVisibleTab snapshots (fallback), getDisplayMedia tab mirror
 * (last resort, explicit click). The player chrome — control bar, mode badge,
 * center status card — is fully custom so no control ever overlaps another.
 */

const params = new URLSearchParams(window.location.search);
const tabId = Number(params.get('tabId'));
const videoId = params.get('videoId');
const frameId = Number(params.get('frameId') || '0');
// Window id of the source tab, passed by the background script so the
// snapshot fallback can capture without the "tabs" permission.
const sourceWindowId = Number(params.get('windowId') || '0');
// Hostname of the source page, used for the OS window title.
const sourceHost = params.get('src');

const player = document.getElementById('player');
const snapshot = document.getElementById('snapshot');
const badge = document.getElementById('badge');
const badgeText = document.getElementById('badge-text');
const center = document.getElementById('center');
const centerMsg = document.getElementById('center-msg');
const centerSpinner = document.getElementById('center-spinner');
const shareBtn = document.getElementById('share-btn');
const playBtn = document.getElementById('play-btn');
const iconPlay = document.getElementById('icon-play');
const iconPause = document.getElementById('icon-pause');
const seek = document.getElementById('seek');
const seekBuffered = document.getElementById('seek-buffered');
const seekPlayed = document.getElementById('seek-played');
const seekThumb = document.getElementById('seek-thumb');
const liveChip = document.getElementById('live-chip');
const timeEl = document.getElementById('time');
const muteBtn = document.getElementById('mute-btn');
const iconVol = document.getElementById('icon-vol');
const iconMuted = document.getElementById('icon-muted');
const closeBtn = document.getElementById('close-btn');

let streamPort = null;
let mediaSource = null;
let sourceBuffer = null;
let mediaSourceUrl = null;
let chunkQueue = [];
let isAppending = false;
let snapshotTimer = null;
let failStreamWait = null;
let controlsHideTimer = null;
let seeking = false;
let snapshotErrorShown = false;
let streamDead = false;

// How much already-played media stays buffered before pruning (seconds).
// Without this, a long session accumulates the entire recording in memory.
const BUFFER_KEEP_SECONDS = 15;

// Auto-hide delay for the control bar while a video is playing.
const CONTROLS_HIDE_MS = 2600;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

// ---------- window chrome: modes, badge, center card ----------

const MODES = {
  idle: { badge: null, tone: null },
  stream: { badge: 'Streaming', tone: 'var(--tone-live)' },
  snapshot: { badge: 'Snapshots', tone: 'var(--tone-warn)' },
  capture: { badge: 'Tab mirror', tone: 'var(--tone-info)' }
};

function setMode(mode) {
  for (const name of Object.keys(MODES)) {
    document.body.classList.toggle(`mode-${name}`, name === mode);
  }

  const info = MODES[mode];
  badge.classList.toggle('on', Boolean(info?.badge));
  if (info?.badge) {
    badgeText.textContent = info.badge;
    if (info.tone) {
      badge.style.setProperty('--dot', info.tone);
    }
  }
}

function showCenter({ message, spinner = false, cta = false, error = false }) {
  centerMsg.textContent = message;
  centerMsg.classList.toggle('error', error);
  centerSpinner.hidden = !spinner;
  shareBtn.hidden = !cta;
  center.classList.add('on');
}

function hideCenter() {
  center.classList.remove('on');
}

/**
 * Resolves on the share button's next click — used to hand getDisplayMedia the
 * user activation it requires (the boot sequence runs without any gesture).
 */
function waitForClick(button) {
  return new Promise((resolve) => {
    button.addEventListener('click', resolve, { once: true });
  });
}

function setStatus(text) {
  showCenter({ message: text });
}

function hideStatusSoon(delayMs = 2500) {
  window.setTimeout(() => {
    hideCenter();
  }, delayMs);
}

closeBtn.addEventListener('click', () => {
  window.close();
});

// ---------- controls visibility (auto-hide while playing) ----------

function videoDrivenMode() {
  return (
    document.body.classList.contains('mode-stream') ||
    document.body.classList.contains('mode-capture')
  );
}

function scheduleControlsHide() {
  if (controlsHideTimer) {
    clearTimeout(controlsHideTimer);
    controlsHideTimer = null;
  }

  // Keep chrome visible when paused, booting, or showing a status card.
  if (!videoDrivenMode() || player.paused || center.classList.contains('on')) {
    return;
  }

  controlsHideTimer = window.setTimeout(() => {
    document.body.classList.add('controls-hidden');
  }, CONTROLS_HIDE_MS);
}

function revealControls() {
  document.body.classList.remove('controls-hidden');
  scheduleControlsHide();
}

document.addEventListener('pointermove', revealControls);
document.addEventListener('pointerdown', revealControls);

// ---------- play / mute / seek ----------

function updatePlayIcon() {
  iconPlay.hidden = !player.paused;
  iconPause.hidden = !player.paused;
  playBtn.title = player.paused ? 'Play (Space)' : 'Pause (Space)';
}

function updateMuteIcon() {
  iconVol.hidden = player.muted;
  iconMuted.hidden = !player.muted;
  muteBtn.title = player.muted ? 'Unmute (M)' : 'Mute (M)';
}

function togglePlay() {
  if (player.paused) {
    player.play().catch(() => {});
  } else {
    player.pause();
  }
}

function toggleMute() {
  player.muted = !player.muted;
  // A paused stream stays paused after unmuting; nudge playback only if the
  // browser blocked the muted autoplay boot.
  if (!player.muted && player.paused && player.readyState >= 2) {
    player.play().catch(() => {});
  }
}

/**
 * The buffered window that playback can move within. MediaRecorder streams
 * have an infinite duration, so the seek bar is expressed relative to this
 * window (like a live stream scrubber) instead of a 0..duration scale.
 */
function seekWindow() {
  const seekable = player.seekable;
  if (!seekable || seekable.length === 0) {
    return null;
  }
  return { start: seekable.start(0), end: seekable.end(seekable.length - 1) };
}

function seekableSpan() {
  const win = seekWindow();
  if (!win || win.end - win.start < 0.5) {
    return null;
  }
  return win;
}

function updateSeekUI() {
  timeEl.textContent = formatTime(player.currentTime);

  const win = seekableSpan();
  if (!win) {
    // Live sources (screen/tab mirror) have no seekable range: show LIVE chip
    seek.classList.add('is-live');
    liveChip.hidden = false;
    return;
  }

  seek.classList.remove('is-live');
  liveChip.hidden = true;

  const span = win.end - win.start;
  const current = clamp(player.currentTime, win.start, win.end);
  const playedFrac = (current - win.start) / span;

  let bufferedEnd = win.start;
  const buffered = player.buffered;
  for (let i = 0; i < buffered.length; i++) {
    if (buffered.end(i) > current) {
      bufferedEnd = Math.min(buffered.end(i), win.end);
      break;
    }
  }
  const bufferedFrac = (bufferedEnd - win.start) / span;

  seekPlayed.style.width = `${playedFrac * 100}%`;
  seekBuffered.style.width = `${bufferedFrac * 100}%`;
  seekThumb.style.left = `${playedFrac * 100}%`;
}

function seekFromPointer(event) {
  const win = seekableSpan();
  if (!win) {
    return;
  }

  const rect = seek.getBoundingClientRect();
  const frac = clamp((event.clientX - rect.left) / Math.max(rect.width, 1), 0, 1);
  player.currentTime = clamp(
    win.start + frac * (win.end - win.start),
    win.start + 0.05,
    win.end - 0.3
  );
}

seek.addEventListener('pointerdown', (event) => {
  if (seek.classList.contains('is-live')) {
    return;
  }
  seeking = true;
  seek.classList.add('dragging');
  seek.setPointerCapture(event.pointerId);
  seekFromPointer(event);
});

seek.addEventListener('pointermove', (event) => {
  if (seeking) {
    seekFromPointer(event);
  }
});

const endSeek = (event) => {
  if (!seeking) {
    return;
  }
  seekFromPointer(event);
  seeking = false;
  seek.classList.remove('dragging');
};

seek.addEventListener('pointerup', endSeek);
seek.addEventListener('pointercancel', () => {
  seeking = false;
  seek.classList.remove('dragging');
});

function nudge(deltaSeconds) {
  const win = seekableSpan();
  if (!win) {
    return;
  }
  player.currentTime = clamp(
    player.currentTime + deltaSeconds,
    win.start + 0.05,
    win.end - 0.3
  );
}

playBtn.addEventListener('click', togglePlay);
muteBtn.addEventListener('click', toggleMute);
player.addEventListener('click', togglePlay);

player.addEventListener('play', () => {
  updatePlayIcon();
  scheduleControlsHide();
});
player.addEventListener('pause', () => {
  updatePlayIcon();
  revealControls();
});
player.addEventListener('volumechange', updateMuteIcon);
player.addEventListener('timeupdate', updateSeekUI);
player.addEventListener('progress', updateSeekUI);
player.addEventListener('seeked', updateSeekUI);
player.addEventListener('error', () => {
  if (videoDrivenMode()) {
    failStream('media playback failed');
  }
});

// ---------- keyboard shortcuts ----------

document.addEventListener('keydown', (event) => {
  revealControls();

  // Don't hijack Space/M when the user is operating a focused button.
  const onButton = event.target instanceof HTMLElement && event.target.closest('button');

  if (event.key === ' ' && !onButton) {
    event.preventDefault();
    togglePlay();
  } else if ((event.key === 'm' || event.key === 'M') && !onButton) {
    event.preventDefault();
    toggleMute();
  } else if (event.key === 'ArrowRight' && !onButton) {
    event.preventDefault();
    nudge(5);
  } else if (event.key === 'ArrowLeft' && !onButton) {
    event.preventDefault();
    nudge(-5);
  } else if (event.key === 'Escape') {
    window.close();
  }
});

// ---------- misc helpers ----------

function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) {
    seconds = 0;
  }
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = String(total % 60).padStart(2, '0');
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${secs}`
    : `${minutes}:${secs}`;
}

/**
 * Decodes the base64 chunk payloads sent by the content script. Port messages
 * leaving content scripts are JSON-serialized on Chromium, so raw ArrayBuffers
 * cannot be used as the transport.
 */
function base64ToBytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

window.addEventListener('beforeunload', () => {
  if (controlsHideTimer) {
    clearTimeout(controlsHideTimer);
  }
  if (streamPort) {
    streamPort.disconnect();
  }
  if (snapshotTimer) {
    clearInterval(snapshotTimer);
  }
  if (mediaSourceUrl) {
    URL.revokeObjectURL(mediaSourceUrl);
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
 * Drops buffered data the playhead has already moved past so memory stays
 * flat during long sessions.
 */
function pruneBuffer() {
  if (
    !mediaSource ||
    mediaSource.readyState !== 'open' ||
    !sourceBuffer ||
    sourceBuffer.updating
  ) {
    return;
  }

  const buffered = sourceBuffer.buffered;
  if (buffered.length === 0) {
    return;
  }

  const removeEnd = player.currentTime - BUFFER_KEEP_SECONDS;
  if (removeEnd > 0 && buffered.start(0) < removeEnd) {
    try {
      mediaSource.remove(buffered.start(0), Math.min(removeEnd, buffered.end(0)));
    } catch {
      // Removal races resolve themselves on the next updateend.
    }
  }
}

/**
 * Marks the stream path as dead, clearing queued chunks and escalating to the
 * next boot fallback (or surfacing the error when playback already started).
 */
function failStream(message) {
  if (streamDead) {
    return;
  }
  streamDead = true;
  chunkQueue.length = 0;
  const error = new Error(message);
  if (failStreamWait) {
    failStreamWait(error);
  } else {
    showCenter({ message: `Stream error: ${message}`, error: true });
  }
}

/**
 * Drains queued WebM chunks into the MediaSource buffer sequentially.
 */
function drainChunkQueue() {
  if (streamDead) {
    return;
  }

  if (!sourceBuffer || isAppending || chunkQueue.length === 0) {
    return;
  }

  if (mediaSource.readyState !== 'open') {
    // The media element rejected the stream and tore the source down — treat
    // the stream path as failed so boot escalates to the next fallback.
    failStream('media playback failed');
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
    failStream('media playback failed');
  }
}

/**
 * Primary playback path: MSE fed by MediaRecorder chunks from the content script.
 */
function setupMediaSource(mimeType) {
  mediaSource = new MediaSource();
  mediaSourceUrl = URL.createObjectURL(mediaSource);
  player.src = mediaSourceUrl;

  // This window has no user gesture, so starting unmuted would trip the
  // autoplay policy. Stay muted until the user opts in via the control bar.
  player.muted = true;
  updateMuteIcon();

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
      pruneBuffer();
      drainChunkQueue();
    });

    // Muted autoplay is allowed without a gesture
    player.play().catch(() => {});

    drainChunkQueue();
  });
}

/**
 * Opens a long-lived port so the content script can push captureStream() chunks.
 */
async function startStreamFromContentScript() {
  showCenter({ message: 'Requesting video stream…', spinner: true });

  // Nudge the source video to play so captureStream() produces frames
  await sendToContentScript({ action: 'playVideo', videoId }).catch(() => {});

  // tabs.connect targets the source tab's content script directly and works
  // on both Chromium and Firefox. The older runtime.connect() approach only
  // ever reached content scripts on Firefox — on Chromium the port dies
  // immediately (no in-process listener), forcing the snapshot fallback.
  streamPort = browser.tabs.connect(tabId, {
    frameId,
    // Unique name per window: the content script keys its recorders by port
    // name, so a constant name would let a second floater kill the first
    // window's stream.
    name: `pip-stream:${crypto.randomUUID()}`
  });

  streamPort.onMessage.addListener((message) => {
    if (message.type === 'stream-started') {
      setupMediaSource(message.mimeType);
      setMode('stream');
      hideCenter();
      return;
    }

    if (message.type === 'chunk' && message.b64) {
      chunkQueue.push(base64ToBytes(message.b64));
      drainChunkQueue();
      return;
    }

    if (message.type === 'stream-error') {
      const error = new Error(message.message || 'Stream error');
      if (failStreamWait) {
        // Still booting: escalate to the next fallback right away.
        failStreamWait(error);
      } else {
        showCenter({ message: `Stream error: ${error.message}`, error: true });
      }
    }
  });

  streamPort.onDisconnect.addListener(() => {
    if (failStreamWait) {
      failStreamWait(new Error('Stream port disconnected'));
      return;
    }
    setMode('idle');
    showCenter({ message: 'Stream ended' });
  });

  streamPort.postMessage({ action: 'startStream', videoId });

  // Resolve as soon as data flows; fail fast on error/disconnect; otherwise
  // escalate to the snapshot/display-media fallbacks after a grace period.
  await new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      failStreamWait = null;
      if (chunkQueue.length > 0) {
        resolve();
      } else {
        reject(new Error('No stream data received'));
      }
    }, 2000);

    failStreamWait = (error) => {
      window.clearTimeout(timeout);
      failStreamWait = null;
      reject(error);
    };
  });
}

/**
 * Secondary fallback: poll captureVisibleTab and show JPEG snapshots.
 */
async function startSnapshotFallback() {
  player.style.display = 'none';
  snapshot.style.display = 'block';
  setMode('snapshot');
  hideCenter();

  // Prefer the window id from the URL; if absent, resolve it fresh via
  // tabs.get() — windowId is exposed without the "tabs" permission.
  let windowId = sourceWindowId;
  if (!windowId) {
    const tab = await browser.tabs.get(tabId);
    windowId = tab.windowId;
  }

  // Chromium quotas captureVisibleTab at 2 calls/second, so start below that
  // and back off further if the quota still bites.
  let snapshotIntervalMs = 600;

  const captureOnce = async () => {
    try {
      const response = await browser.runtime.sendMessage({
        action: 'captureVisibleTab',
        windowId
      });

      if (response?.ok && response.dataUrl) {
        snapshot.src = response.dataUrl;
        snapshotErrorShown = false;
        if (center.classList.contains('on')) {
          hideCenter();
        }
        return;
      }

      const errorText = response?.error || '';
      // Chromium caps captureVisibleTab at MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND;
      // slow the polling down instead of surfacing the quota as an error.
      if (/quota/i.test(errorText)) {
        if (snapshotIntervalMs < 2000) {
          snapshotIntervalMs = Math.min(2000, snapshotIntervalMs + 250);
          clearInterval(snapshotTimer);
          snapshotTimer = window.setInterval(captureOnce, snapshotIntervalMs);
        }
        return;
      }

      if (!snapshotErrorShown) {
        // Firefox MV3 withholds host permissions until the user grants them;
        // surface this once instead of flashing on every failed poll.
        snapshotErrorShown = true;
        showCenter({
          message: errorText || 'Snapshot capture failed — check the extension’s site access',
          error: true
        });
      }
    } catch (error) {
      if (!snapshotErrorShown) {
        snapshotErrorShown = true;
        showCenter({ message: `Snapshot capture failed: ${error.message}`, error: true });
      }
    }
  };

  await captureOnce();
  snapshotTimer = window.setInterval(captureOnce, snapshotIntervalMs);
}

/**
 * Last-resort fallback: ask the user to share the tab/window via getDisplayMedia.
 */
async function startDisplayMediaFallback() {
  snapshot.style.display = 'none';
  player.style.display = 'block';
  setMode('capture');
  showCenter({
    message: 'Mirror this tab in the floating player',
    cta: true
  });

  // getDisplayMedia needs a user gesture; boot runs without one, so wait for
  // an explicit click before prompting.
  await waitForClick(shareBtn);
  hideCenter();
  showCenter({ message: 'Select the tab to share…' });

  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: 30 },
    audio: true
  });

  player.srcObject = stream;
  player.muted = false;
  updateMuteIcon();
  await player.play();
  hideCenter();
  scheduleControlsHide();

  // Close the popup when the user stops sharing from the browser UI
  stream.getVideoTracks()[0]?.addEventListener('ended', () => window.close());
}

/**
 * Boot sequence: stream → snapshots → getDisplayMedia.
 */
async function boot() {
  if (sourceHost) {
    document.title = `Picture in Picture — ${sourceHost}`;
  }

  setMode('idle');
  updatePlayIcon();
  updateMuteIcon();

  if (!tabId || !videoId) {
    showCenter({ message: 'Missing tab or video parameters', error: true });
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
    showCenter({ message: 'Unable to start PiP', error: true });
  }
}

boot();
