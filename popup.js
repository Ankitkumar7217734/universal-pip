/**
 * Toolbar popup — optional global enable/disable toggle stored in sync storage.
 */

const toggle = document.getElementById('enabled-toggle');
const floatingToggle = document.getElementById('floating-toggle');
const browserHint = document.getElementById('browser-hint');

const STORAGE_KEY = 'enabled';
const FLOATING_KEY = 'preferFloatingPip';

async function loadState() {
  const stored = await browser.storage.sync.get([STORAGE_KEY, FLOATING_KEY]);
  // Default to enabled when the key has never been set
  toggle.checked = stored[STORAGE_KEY] !== false;
  // Floating player is opt-in; native PiP stays the default on Chromium
  floatingToggle.checked = stored[FLOATING_KEY] === true;
}

async function saveEnabled(enabled) {
  await browser.storage.sync.set({ [STORAGE_KEY]: enabled });

  // Notify all tabs so they can show/hide overlays without a reload
  const tabs = await browser.tabs.query({});
  await Promise.all(
    tabs.map((tab) =>
      browser.tabs
        .sendMessage(tab.id, { action: 'setEnabled', enabled })
        .catch(() => {
          // Tabs without a content script (chrome://, etc.) will reject — ignore
        })
    )
  );
}

async function saveFloatingPreference(prefer) {
  await browser.storage.sync.set({ [FLOATING_KEY]: prefer });
  // The content script reads this preference fresh on every PiP request,
  // so no tab messaging is needed here.
}

toggle.addEventListener('change', () => {
  saveEnabled(toggle.checked);
});

floatingToggle.addEventListener('change', () => {
  saveFloatingPreference(floatingToggle.checked);
});

// Surface which PiP path this browser will use. Firefox defines neither
// pictureInPictureEnabled nor requestPictureInPicture, so both checks are
// needed — testing only the flag would report native support on Firefox.
const supportsNativePip =
  document.pictureInPictureEnabled !== false &&
  typeof HTMLVideoElement.prototype.requestPictureInPicture === 'function';

if (supportsNativePip) {
  browserHint.textContent =
    'Native Picture-in-Picture is available. Tick "Use floating PiP player" for the extension’s own player window instead.';
} else {
  browserHint.textContent = 'Firefox mode: videos open in a floating player window.';
}

loadState();
