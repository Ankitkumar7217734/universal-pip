/**
 * Universal Picture-in-Picture — content script
 * Detects <video> elements, injects a hover PiP button, and routes to native PiP
 * or the Firefox popup-window fallback via the background service worker.
 */

// Tracks active MediaRecorder instances keyed by port sender tab (Firefox stream piping)
const activeRecorders = new Map();

// Global on/off switch mirrored from popup.html (default: enabled)
let extensionEnabled = true;

// Monotonic id assigned to each detected video so the pip window can target the right element
let nextVideoId = 1;

// Stores videos we have already enhanced without moving them in the page DOM
const enhancedVideos = new WeakSet();

// Iterable list used for pointer-position hover detection through player overlays
const enhancedVideoElements = new Set();

// One global overlay follows whichever video is currently hovered
let overlayContainer = null;
let activeVideo = null;
let hideOverlayTimer = null;
let pointerMoveFrame = 0;
let lastPointerClientX = null;
let lastPointerClientY = null;

// Remembers the most recent PiP video so "P" can restore it after hiding
let lastPipVideo = null;

// SVG icon markup for the PiP button (inline to avoid extra network requests)
const PIP_ICON_SVG = `
  <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <rect x="2" y="4" width="14" height="10" rx="1"></rect>
    <rect x="10" y="12" width="12" height="10" rx="1"></rect>
  </svg>
`;

/**
 * Returns true when the browser exposes the standard Picture-in-Picture API on videos.
 */
function supportsNativePictureInPicture() {
  return (
    typeof document !== 'undefined' &&
    document.pictureInPictureEnabled !== false &&
    typeof HTMLVideoElement.prototype.requestPictureInPicture === 'function'
  );
}

/**
 * Builds the single clickable PiP overlay button.
 */
function createPipButton() {
  const container = document.createElement('div');
  container.className = 'pip-button-container';

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'pip-button';
  button.title = 'Picture in Picture';
  button.setAttribute('aria-label', 'Picture in Picture');
  button.innerHTML = PIP_ICON_SVG;

  button.addEventListener('click', async (event) => {
    // Prevent the click from bubbling to underlying page handlers (e.g. play/pause)
    event.preventDefault();
    event.stopPropagation();

    if (activeVideo) {
      await handlePipRequest(activeVideo, button);
    }
  });

  container.addEventListener('mouseenter', () => {
    if (hideOverlayTimer) {
      clearTimeout(hideOverlayTimer);
      hideOverlayTimer = null;
    }
  });

  container.addEventListener('mouseleave', scheduleOverlayHide);

  container.appendChild(button);
  return container;
}

/**
 * Creates the page-level overlay once without changing any site video layout.
 */
function getOverlayContainer() {
  if (!overlayContainer || !overlayContainer.isConnected) {
    overlayContainer = createPipButton();
    (document.body || document.documentElement).appendChild(overlayContainer);
  }

  return overlayContainer;
}

function applyEnabledState() {
  const overlay = getOverlayContainer();
  overlay.classList.toggle('pip-extension-disabled', !extensionEnabled);
  if (!extensionEnabled) {
    hideOverlay();
  }
}

/**
 * Restores videos moved by older versions of this script.
 */
function unwrapLegacyVideos() {
  document.querySelectorAll('.pip-video-wrapper').forEach((wrapper) => {
    const video = wrapper.querySelector('video');
    const parent = wrapper.parentNode;

    if (!video || !parent) {
      wrapper.remove();
      return;
    }

    // Put the video back exactly where the wrapper sat, then remove our old overlay.
    delete video.dataset.pipEnhanced;
    parent.insertBefore(video, wrapper);
    wrapper.remove();
  });
}

/**
 * Positions the overlay over the current video using viewport coordinates.
 */
function positionOverlay(video) {
  const rect = video.getBoundingClientRect();
  const overlay = getOverlayContainer();

  if (rect.width <= 0 || rect.height <= 0) {
    hideOverlay();
    return;
  }

  const visibleLeft = Math.max(0, rect.left);
  const visibleTop = Math.max(0, rect.top);
  const visibleRight = Math.min(window.innerWidth, rect.right);
  const visibleBottom = Math.min(window.innerHeight, rect.bottom);
  const visibleWidth = visibleRight - visibleLeft;
  const visibleHeight = visibleBottom - visibleTop;

  if (visibleWidth <= 0 || visibleHeight <= 0) {
    hideOverlay();
    return;
  }

  const inset = 8;
  const button = overlay.querySelector('.pip-button');
  const overlayWidth = button?.offsetWidth || overlay.offsetWidth || 44;
  const overlayHeight = button?.offsetHeight || overlay.offsetHeight || 44;
  const left =
    visibleWidth > overlayWidth + inset * 2
      ? visibleRight - overlayWidth - inset
      : visibleLeft + Math.max(0, (visibleWidth - overlayWidth) / 2);
  const top =
    visibleHeight > overlayHeight + inset * 2
      ? visibleTop + inset
      : visibleTop + Math.max(0, (visibleHeight - overlayHeight) / 2);

  overlay.style.top = `${top}px`;
  overlay.style.left = `${left}px`;
  overlay.classList.add('pip-visible');
}

function hideOverlay() {
  if (overlayContainer) {
    overlayContainer.classList.remove('pip-visible');
  }
  activeVideo = null;
}

function scheduleOverlayHide() {
  if (hideOverlayTimer) {
    clearTimeout(hideOverlayTimer);
  }

  // Small delay lets the pointer move from the video to the overlay button.
  hideOverlayTimer = window.setTimeout(hideOverlay, 120);
}

function isYouTubePage() {
  return location.hostname === 'youtube.com' || location.hostname.endsWith('.youtube.com');
}

function isVisibleInViewport(element) {
  const rect = element.getBoundingClientRect();
  const style = window.getComputedStyle(element);

  return (
    rect.width > 0 &&
    rect.height > 0 &&
    rect.right > 0 &&
    rect.bottom > 0 &&
    rect.left < window.innerWidth &&
    rect.top < window.innerHeight &&
    style.display !== 'none' &&
    style.visibility !== 'hidden' &&
    style.opacity !== '0'
  );
}

/**
 * YouTube renders its floating mini player inside <ytd-miniplayer>. While it is
 * open, suppress our overlay across the whole page so it cannot overlap the
 * mini player's close button or controls.
 */
function isYouTubeMiniPlayerActive() {
  if (!isYouTubePage()) {
    return false;
  }

  const miniPlayer = document.querySelector('ytd-miniplayer');
  if (!miniPlayer) {
    return false;
  }

  const hasActiveState =
    miniPlayer.hasAttribute('active') ||
    miniPlayer.hasAttribute('enabled') ||
    miniPlayer.hasAttribute('is-active') ||
    miniPlayer.hasAttribute('opened') ||
    miniPlayer.classList.contains('active');

  if (hasActiveState) {
    return isVisibleInViewport(miniPlayer);
  }

  // Some YouTube builds do not expose a stable active attribute; geometry is a
  // practical fallback because the mini player is fixed in the viewport.
  return Boolean(miniPlayer.querySelector('video')) && isVisibleInViewport(miniPlayer);
}

/**
 * YouTube plays muted inline previews when the cursor rests on a thumbnail
 * (home page, search results, related videos, shorts shelves). Those are
 * throwaway preview players, not the real video, so the PiP button should
 * only appear on actual player surfaces such as the watch page.
 */
function isYouTubeInlinePreview(video) {
  if (!isYouTubePage()) {
    return false;
  }

  return Boolean(
    video.closest(
      'ytd-video-preview, #inline-preview-player, ytd-moving-thumbnail-renderer, ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2'
    )
  );
}

function showOverlayForVideo(video) {
  if (!extensionEnabled) {
    return;
  }

  if (isYouTubeInlinePreview(video)) {
    hideOverlay();
    return;
  }

  if (isYouTubeMiniPlayerActive()) {
    hideOverlay();
    return;
  }

  activeVideo = video;
  positionOverlay(video);
}

/**
 * Finds the visible video rectangle under the cursor, even if another player
 * control layer is receiving the actual mouse event.
 */
function findVideoAtPoint(clientX, clientY) {
  let bestVideo = null;
  let bestArea = Number.POSITIVE_INFINITY;

  enhancedVideoElements.forEach((video) => {
    if (!video.isConnected) {
      enhancedVideoElements.delete(video);
      return;
    }

    if (isYouTubeInlinePreview(video)) {
      return;
    }

    const rect = video.getBoundingClientRect();
    const isInside =
      clientX >= rect.left &&
      clientX <= rect.right &&
      clientY >= rect.top &&
      clientY <= rect.bottom;

    if (!isInside || rect.width <= 0 || rect.height <= 0) {
      return;
    }

    const area = rect.width * rect.height;
    if (area < bestArea) {
      bestArea = area;
      bestVideo = video;
    }
  });

  return bestVideo;
}

function handlePointerMove(event) {
  lastPointerClientX = event.clientX;
  lastPointerClientY = event.clientY;

  if (overlayContainer?.contains(event.target)) {
    return;
  }

  if (pointerMoveFrame) {
    return;
  }

  pointerMoveFrame = window.requestAnimationFrame(() => {
    pointerMoveFrame = 0;

    if (!extensionEnabled) {
      hideOverlay();
      return;
    }

    if (isYouTubeMiniPlayerActive()) {
      hideOverlay();
      return;
    }

    const video = findVideoAtPoint(lastPointerClientX, lastPointerClientY);
    if (video) {
      if (hideOverlayTimer) {
        clearTimeout(hideOverlayTimer);
        hideOverlayTimer = null;
      }
      showOverlayForVideo(video);
      return;
    }

    scheduleOverlayHide();
  });
}

function enhanceVideoElement(video) {
  // Skip videos already enhanced in this page lifetime.
  if (enhancedVideos.has(video)) {
    return;
  }

  // Stable id lets pip_window.html ask this tab for the correct stream later
  if (!video.dataset.pipVideoId) {
    video.dataset.pipVideoId = String(nextVideoId++);
  }
  video.dataset.pipEnhanced = 'true';
  enhancedVideos.add(video);
  enhancedVideoElements.add(video);

  video.addEventListener('mouseenter', () => showOverlayForVideo(video));
  video.addEventListener('mousemove', () => {
    if (activeVideo === video) {
      if (isYouTubeMiniPlayerActive()) {
        hideOverlay();
        return;
      }
      positionOverlay(video);
    }
  });
  video.addEventListener('mouseleave', scheduleOverlayHide);
}

/**
 * Scans the document (or a subtree) for videos and enhances any new ones.
 */
function scanForVideos(root = document) {
  const videos = root.querySelectorAll('video');
  videos.forEach(enhanceVideoElement);
}

/**
 * Entry point when the user clicks the PiP button on a video.
 */
async function handlePipRequest(video, button) {
  if (button?.disabled) {
    return;
  }

  if (isYouTubeMiniPlayerActive()) {
    hideOverlay();
    return;
  }

  if (button) {
    button.disabled = true;
  }

  try {
    if (supportsNativePictureInPicture()) {
      // Chromium / Edge / Brave path — use the built-in PiP API
      if (document.pictureInPictureElement === video) {
        await document.exitPictureInPicture();
      } else {
        await video.requestPictureInPicture();
        lastPipVideo = video;
      }
      return;
    }

    // Firefox fallback — ask the background worker to open the floating popup window
    const videoId = video.dataset.pipVideoId;
    if (!videoId) {
      throw new Error('Video is missing a PiP id');
    }

    await browser.runtime.sendMessage({
      action: 'openPipWindow',
      videoId,
      videoRect: video.getBoundingClientRect(),
      pageUrl: window.location.href
    });
  } catch (error) {
    console.error('[Universal PiP] Failed to enter Picture-in-Picture:', error);
  } finally {
    if (button) {
      button.disabled = false;
    }
  }
}

/**
 * Avoid stealing "P" from editable fields and page-level typing shortcuts.
 */
function shouldIgnorePipKeyboardShortcut(event) {
  const target = event.target;
  const editableTags = ['INPUT', 'TEXTAREA', 'SELECT'];

  return (
    event.defaultPrevented ||
    event.repeat ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    target?.isContentEditable ||
    editableTags.includes(target?.tagName)
  );
}

document.addEventListener('keydown', (event) => {
  // Some sites dispatch synthetic KeyboardEvents without a `key` property.
  if (event.key?.toLowerCase() !== 'p' || shouldIgnorePipKeyboardShortcut(event)) {
    return;
  }

  if (!extensionEnabled) {
    return;
  }

  // A PiP window is open: "P" hides it from anywhere on the page. The video
  // keeps playing in the tab (audio continues) — press "P" again to restore.
  if (document.pictureInPictureElement) {
    event.preventDefault();
    event.stopPropagation();
    document.exitPictureInPicture().catch(() => {});
    return;
  }

  const hoveredVideo =
    lastPointerClientX === null || lastPointerClientY === null
      ? activeVideo
      : findVideoAtPoint(lastPointerClientX, lastPointerClientY);

  // Prefer the video under the cursor; otherwise fall back to the video that
  // was last shown in PiP so a hidden window can be restored without hovering.
  const targetVideo = hoveredVideo?.isConnected
    ? hoveredVideo
    : lastPipVideo?.isConnected
      ? lastPipVideo
      : null;

  if (!targetVideo) {
    return;
  }

  if (isYouTubeMiniPlayerActive()) {
    return;
  }

  event.preventDefault();
  event.stopPropagation();

  if (targetVideo === hoveredVideo) {
    showOverlayForVideo(targetVideo);
  }

  handlePipRequest(targetVideo, overlayContainer?.querySelector('.pip-button'));
}, true);

/**
 * Finds a video by the data attribute written during enhancement.
 */
function findVideoById(videoId) {
  return document.querySelector(`video[data-pip-video-id="${CSS.escape(videoId)}"]`);
}

/**
 * Picks a MediaRecorder mime type supported in this browser.
 */
function getSupportedRecorderMimeType() {
  const candidates = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm'
  ];
  return candidates.find((type) => MediaRecorder.isTypeSupported(type)) || '';
}

/**
 * Firefox fallback stream path: pipe captureStream() chunks to the pip window over a port.
 */
function startStreamingToPort(video, port) {
  const existing = activeRecorders.get(port.name);
  if (existing) {
    existing.stop();
    activeRecorders.delete(port.name);
  }

  // captureStream() is the spec-required way to clone live video frames into a MediaStream
  const stream = typeof video.captureStream === 'function'
    ? video.captureStream()
    : typeof video.mozCaptureStream === 'function'
      ? video.mozCaptureStream()
      : null;

  if (!stream) {
    port.postMessage({ type: 'stream-error', message: 'captureStream is not supported' });
    return;
  }

  const mimeType = getSupportedRecorderMimeType();
  const recorderOptions = mimeType ? { mimeType } : undefined;
  const recorder = new MediaRecorder(stream, recorderOptions);

  recorder.addEventListener('dataavailable', (event) => {
    if (!event.data || event.data.size === 0) {
      return;
    }

    // ArrayBuffers are structured-cloneable across extension ports
    event.data.arrayBuffer().then((buffer) => {
      port.postMessage({ type: 'chunk', buffer, mimeType: mimeType || event.data.type });
    });
  });

  recorder.addEventListener('error', () => {
    port.postMessage({ type: 'stream-error', message: 'MediaRecorder error' });
  });

  // 250 ms timeslices keep latency low for the popup player
  recorder.start(250);
  activeRecorders.set(port.name, recorder);

  port.postMessage({
    type: 'stream-started',
    mimeType: mimeType || 'video/webm'
  });

  port.onDisconnect.addListener(() => {
    if (recorder.state !== 'inactive') {
      recorder.stop();
    }
    stream.getTracks().forEach((track) => track.stop());
    activeRecorders.delete(port.name);
  });
}

/**
 * Handles runtime messages from background.js and pip_window.html.
 */
function handleRuntimeMessage(message, sender) {
  if (message.action === 'setEnabled') {
    extensionEnabled = message.enabled !== false;
    applyEnabledState();

    if (extensionEnabled) {
      scanForVideos();
    }

    return { ok: true };
  }

  if (message.action === 'getVideoMeta') {
    const video = findVideoById(message.videoId);
    if (!video) {
      return { found: false };
    }

    return {
      found: true,
      paused: video.paused,
      currentTime: video.currentTime,
      videoWidth: video.videoWidth,
      videoHeight: video.videoHeight,
      src: video.currentSrc || video.src || ''
    };
  }

  if (message.action === 'playVideo') {
    const video = findVideoById(message.videoId);
    if (video && video.paused) {
      video.play().catch(() => {});
    }
    return { ok: true };
  }

  return undefined;
}

/**
 * Long-lived port used by pip_window.html to receive streamed video chunks.
 */
browser.runtime.onConnect.addListener((port) => {
  if (port.name !== 'pip-stream') {
    return;
  }

  port.onMessage.addListener((message) => {
    if (message.action !== 'startStream') {
      return;
    }

    const video = findVideoById(message.videoId);
    if (!video) {
      port.postMessage({ type: 'stream-error', message: 'Video not found in tab' });
      return;
    }

    // Unmuted playback is required for many sites before captureStream includes audio
    if (video.paused) {
      video.play().catch(() => {});
    }

    startStreamingToPort(video, port);
  });
});

browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const result = handleRuntimeMessage(message, sender);
  if (result !== undefined) {
    sendResponse(result);
    return true;
  }
  return false;
});

// Read persisted toggle state, then enhance any videos already in the DOM
browser.storage.sync.get('enabled').then((stored) => {
  extensionEnabled = stored.enabled !== false;
  unwrapLegacyVideos();
  scanForVideos();
  applyEnabledState();
});

// Watch for dynamically inserted videos (SPAs, infinite scroll, etc.)
const observer = new MutationObserver((mutations) => {
  for (const mutation of mutations) {
    mutation.addedNodes.forEach((node) => {
      if (node.nodeType !== Node.ELEMENT_NODE) {
        return;
      }

      if (node.matches && node.matches('video')) {
        enhanceVideoElement(node);
      }

      if (node.querySelectorAll) {
        scanForVideos(node);
      }
    });
  }
});

observer.observe(document.documentElement, {
  childList: true,
  subtree: true
});

document.addEventListener('pointermove', handlePointerMove, true);
document.addEventListener('mousemove', handlePointerMove, true);

window.addEventListener('scroll', () => {
  if (activeVideo) {
    positionOverlay(activeVideo);
  }
}, true);

window.addEventListener('resize', () => {
  if (activeVideo) {
    positionOverlay(activeVideo);
  }
});
