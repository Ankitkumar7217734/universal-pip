/**
 * Toolbar popup — optional global enable/disable toggle stored in sync storage.
 */

const toggle = document.getElementById('enabled-toggle');
const browserHint = document.getElementById('browser-hint');

const STORAGE_KEY = 'enabled';

async function loadState() {
  const stored = await browser.storage.sync.get(STORAGE_KEY);
  // Default to enabled when the key has never been set
  const enabled = stored[STORAGE_KEY] !== false;
  toggle.checked = enabled;
}

async function saveState(enabled) {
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

toggle.addEventListener('change', () => {
  saveState(toggle.checked);
});

// Surface which PiP path this browser will use
if (typeof document !== 'undefined' && document.pictureInPictureEnabled !== false) {
  browserHint.textContent = 'This browser supports native Picture-in-Picture.';
} else {
  browserHint.textContent = 'Firefox mode: videos open in a floating popup window.';
}

loadState();
