# Universal Picture-in-Picture

A cross-browser web extension (Chrome / Chromium + Firefox) that adds a Picture-in-Picture button to any `<video>` on the web, using the WebExtensions API and [`webextension-polyfill`](https://github.com/mozilla/webextension-polyfill) for compatibility.

## Features

- Detects all `<video>` elements on the current page (including dynamically added ones).
- Shows a PiP button overlay when the cursor hovers over a video.
- Click the button, or press **P** while hovering, to toggle Picture-in-Picture.
- While a PiP window is open, press **P** anywhere on the page to hide it — the video keeps playing in the tab (audio continues). Press **P** again to bring the same video back into PiP. (Restore is armed only by hiding with **P**; closing the PiP window itself doesn't leave a keyboard trigger behind.)
- On Chromium (Chrome / Edge / Brave): uses the native `video.requestPictureInPicture()` API.
- On Firefox (no native PiP API on videos): falls back to a floating player window that plays the video stream captured via `video.captureStream()`.
  - The floater has a fully custom player chrome: a glassy control bar with play/pause, a seek bar that scrubs within the buffered stream, elapsed time, mute, and close — auto-hidden while playing, revealed on mouse movement. Keyboard: `Space` play/pause, `M` mute, `←`/`→` skip, `Esc` close. A mode badge shows what the window is displaying (Streaming / Snapshots / Tab mirror), and status or call-to-action cards appear centered while connecting.
  - The floater starts muted (browsers block audible autoplay without a user gesture there) — click the speaker icon in the control bar to enable sound.
  - Secondary fallback: `tabs.captureVisibleTab` snapshots.
  - Last resort: `getDisplayMedia` screen/tab capture, triggered by an explicit click (browsers require a user gesture for the prompt).
- Chromium users can opt out of native PiP via the popup's **Use floating PiP player** toggle to get the custom player window everywhere; if streaming fails (DRM, CORS-tainted media), it falls back to native PiP automatically.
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

- `storage` — remembers the on/off toggle and the ids of open PiP windows (session-scoped, cleared when the browser closes).
- Host permissions: `<all_urls>` — lets the PiP button appear on every site and enables the snapshot fallback (`tabs.captureVisibleTab`). This is the only install warning the extension asks for; there is no `tabs` permission, so the extension cannot read your browsing history.

## Notes

- On Firefox, the source video must be playing (or unblocked) for `captureStream()` to produce frames.
- On Firefox, MV3 host permissions are opt-in: if the snapshot fallback reports capture failures, enable the extension's site access in `about:addons` → Extensions → Universal Picture-in-Picture → Permissions.
- On recent Chromium versions the browser's WebM demuxer rejects `MediaRecorder` output fed into `MediaSource`, so the floating player's stream path escalates to the snapshot fallback there; Firefox (the stream path's designed target) is unaffected. The **Share this tab** mirror works everywhere at full frame rate.
- DRM-protected videos may not work with any PiP approach.
- No frameworks, no bundler, no build step — plain vanilla JS.

## Changelog

- **1.3.0**
  - Redesigned the floating PiP player: one custom control bar (play/pause, seek-within-buffer, elapsed time, mute, close) replaces the old mix of native video controls and floating buttons that overlapped and misaligned. Controls auto-hide while playing and reappear on mouse movement.
  - Mode badge (Streaming / Snapshots / Tab mirror), centered status card while connecting, and a proper call-to-action card for the screen-capture fallback.
  - New **Use floating PiP player** toggle in the popup: on Chromium, route PiP through the extension's own professional player window instead of the browser's native one (with automatic native fallback if the stream can't be captured).
  - Window title now names the source site; default window size increased to 448×252.
  - Keyboard shortcuts in the player: `Space`, `M`, `←`/`→`, `Esc`.
- **1.2.0**
  - Warning-free install on Chromium: each browser now gets a manifest that only declares what it supports — `manifest.json` (Chromium) declares only `background.service_worker`, `manifest.firefox.json` (Firefox) declares only `background.scripts`. Declaring both keys in one manifest was the source of install warnings (and newer Chromium builds reject the combination outright).
  - Dropped the `tabs` and `activeTab` permissions, removing the "Read your browsing history" install warning. PiP-window reuse now uses `storage.session`, and the snapshot fallback receives the source window id through the PiP window URL.
  - The hover overlay is created lazily — no DOM is injected into a page until the user actually hovers a video.
  - Clearer user-facing description.
- **1.1.0**
  - Firefox: declare `background.scripts` (event page) alongside `service_worker` — Firefox has no MV3 service-worker support, so the fallback previously never ran there.
  - Removed `web_accessible_resources` (the pip window is opened via `windows.create`, which doesn't need it) and the unused `scripting` permission.
  - Multiple PiP floaters can stream simultaneously (unique stream ports).
  - The Firefox floater prunes played media from its buffer, so memory stays flat in long sessions.
  - PiP window reuse survives Chrome's service-worker shutdown (windows are looked up live, not cached).
  - "P" no longer re-opens PiP after the window was closed by other means.
  - Trimmed redundant listeners and throttled the YouTube mini-player check.

## License

The extension code is released under the MIT License.
`webextension-polyfill` is licensed under the Mozilla Public License 2.0.
