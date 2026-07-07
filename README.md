# Universal Picture-in-Picture

A cross-browser web extension (Chrome / Chromium + Firefox) that adds a Picture-in-Picture button to any `<video>` on the web, using the WebExtensions API and [`webextension-polyfill`](https://github.com/mozilla/webextension-polyfill) for compatibility.

## Features

- Detects all `<video>` elements on the current page (including dynamically added ones).
- Shows a PiP button overlay when the cursor hovers over a video.
- Click the button, or press **P** while hovering, to toggle Picture-in-Picture.
- While a PiP window is open, press **P** anywhere on the page to hide it — the video keeps playing in the tab (audio continues). Press **P** again to bring the same video back into PiP.
- On Chromium (Chrome / Edge / Brave): uses the native `video.requestPictureInPicture()` API.
- On Firefox (no native PiP API on videos): falls back to a small floating popup window that plays the video stream captured via `video.captureStream()`.
  - Secondary fallback: `tabs.captureVisibleTab` snapshots.
  - Last resort: `getDisplayMedia` screen/tab capture.
- Toolbar popup with an enable/disable toggle (synced across tabs).

## Structure

```
manifest.json              # Manifest V3 (Chromium)
manifest.firefox.json      # Manifest V3 + browser_specific_settings (Firefox)
background.js              # Service worker (popup window creation, captureVisibleTab)
content_script.js          # Video detection, hover overlay, PiP trigger, stream piping
content_style.css          # Overlay button styles
popup.html + popup.js      # Toolbar toggle UI
pip_window.html + pip_window.js  # Firefox fallback player
polyfill/browser-polyfill.min.js # webextension-polyfill v0.12.0
icons/                     # 16/48/128 PNG icons
```

## Load the extension

### Chrome / Edge / Brave

1. Open `chrome://extensions`
2. Enable **Developer mode**
3. Click **Load unpacked** and select this folder.

### Firefox

1. Open `about:debugging#/runtime/this-firefox`
2. Click **Load Temporary Add-on** and select `manifest.firefox.json`.

## Permissions

- `tabs`, `storage`, `scripting`, `activeTab`
- Host permissions: `<all_urls>`

## Notes

- On Firefox, the source video must be playing (or unblocked) for `captureStream()` to produce frames.
- DRM-protected videos may not work with any PiP approach.
- No frameworks, no bundler, no build step — plain vanilla JS.

## License

The extension code is released under the MIT License.
`webextension-polyfill` is licensed under the Mozilla Public License 2.0.
