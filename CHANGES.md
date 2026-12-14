# Video Download Helper v4.0 — "any video as MP4"

## What's new
* **Everything is saved as one `.mp4`** (setting *Always save as MP4*, on by default). Bundled **ffmpeg.wasm 0.12.10**
  (`ffmpeg/`, run in `ffworker.js`) stream-copies (no re-encode, no quality loss):
  * separate HLS/DASH video + audio tracks are **merged into one MP4** (no more `… (audio).m4a` side file);
  * HEVC / AC-3 TS streams (previously saved as `.ts`) are remuxed to MP4;
  * direct **WebM / MKV / MOV / OGV** files are downloaded and converted to MP4.
  Fallbacks: audio re-encoded to AAC if the codec can't live in MP4 (Vorbis), then full H.264/AAC re-encode (VP8).
  If ffmpeg still fails, the original files are saved and the card says why.
* **DASH (`.mpd`) support** (`dash.js`): SegmentTemplate ($Number$/$Time$, SegmentTimeline), SegmentList, SegmentBase,
  nested BaseURL, multi-period (longest period). Quality dropdown + best audio picked automatically.
  Widevine/PlayReady (ContentProtection) is detected and reported, not attempted.
* **Embedded / `blob:` players** (`mse-hook.js`, page world, every frame incl. iframes): copies what the player appends
  to its MediaSource buffers. Appears as a **"Captured from player"** card. Fragments are ordered by timestamp,
  re-appends after seeking are dropped, quality switches keep the largest continuous part.
  The capture is merged to MP4 inside a hidden extension frame (`capture.html`), then downloaded.
  **⏩ ×16** mutes the player and plays it at 16× so the whole video loads quickly.

## How to use embedded players
1. Open the page (reload it once after installing/updating the extension, so the hook is in place from the start).
2. Play the video. Use ⏩ ×16 or let it play to the end; only what the player has loaded is saved.
3. Open the popup → "Captured from player" card → Download.
If the same video also shows up as an HLS/DASH/MP4 card, prefer that one (it downloads the whole file directly).

## Install (Chrome, Vivaldi, Helium, any Chromium ≥ 116)
`chrome://extensions` (Vivaldi: `vivaldi://extensions`) → Developer mode → *Load unpacked* → this folder.
After updating the files, press the reload icon on the extension card and refresh open tabs.

## Tests
* `node tests/dash-mse.test.js` — 11 tests, no external tools: DASH parsing (templates, timelines, lists, ranges,
  DRM, multi-period, XML edge cases), the shared segment downloader with WebM, and the capture hook driven through a
  fake MediaSource (ordering, seek de-duplication, quality switch, WebM clusters, player transparency).
* The background worker was exercised end to end with a fake `chrome.*` (DASH → offscreen job → named MP4,
  WebM → conversion job, capture → tab message → download → frame cleanup).
* `tests/background.test.js` was ported to the new offscreen protocol (`job` / `jobProgress` / `jobDone` / `jobError`);
  it and the older suites still need the Linux fixtures + system ffmpeg they were written for.

## Not verified in a real browser — please check
* ffmpeg.wasm loading in the offscreen document and in the capture frame (needs `'wasm-unsafe-eval'`, set in the manifest).
* `chrome.downloads` from the capture frame inside a web page (there is an `<a download>` fallback).
* Real-world MSE players (YouTube-style partial appends, players that create MediaSource in a Worker are not capturable).

## Limits
* DRM-protected video (Netflix, Disney+, Prime, Spotify… Widevine/PlayReady/FairPlay, SAMPLE-AES) cannot be downloaded.
* Merging/conversion happens in memory: outputs over ≈ 1.8 GB can't be converted (wasm heap limit); plain MP4 files
  have no limit (they go straight to the browser's downloader).
* Captures are capped at 3 GB per page; MediaSource inside Web Workers is not visible to the hook.
* The extension is ~33 MB because of ffmpeg-core.wasm.

---

# Video Download Helper v3.0 — debug report

## Bugs found in v2.2 (and what was done)

### Extension would not load / core feature dead on arrival
1. **`icon.png` missing** (referenced twice in manifest) → Chrome refuses to load. Added real 16/32/48/128 icons.
2. **`mux.min.js` vs uploaded `mux_min.js`** → every TS-based HLS download failed with "Could not inject mux.min.js". File is now `mux.min.js` and loaded where it works.
3. **`popup.js` corrupted character** (`�` where `…` was meant) in `short()`.

### Architecture problems (root cause of many symptoms)
4. **Downloads ran inside the web page** (`executeScript` + page `fetch`). That forced rewriting CORS *response* headers for whole hosts, breaks on strict page CSP, and the rules were cleared globally in `finally`, so two concurrent downloads (or a download + a playlist read) deleted each other's rules. → Work now runs in an **offscreen document** (extension origin; host permissions bypass CORS). Only a per-job, per-host **Referer/Origin request-header rule** is used, limited to extension-originated requests (`tabIds:[-1]`), with unique ids, removed when the job ends.
9. **`debugger` permission** (yellow "debugging this browser" bar, conflicts with DevTools, only captured manifests loaded *after* the popup was opened). Redundant: the worker can fetch playlists itself. Removed.

### HLS correctness
5. `AVERAGE-BANDWIDTH` matched as `BANDWIDTH` by the regex → wrong "best" variant.
6. "Best" was chosen by bandwidth only; no user choice. Now sorted by resolution then bitrate; dropdown lets you pick.
7. **`#EXT-X-BYTERANGE` ignored** → single-file streams downloaded the whole file once per segment.
8. **AES-128 refused**; now decrypted (explicit IV and media-sequence IV). SAMPLE-AES/DRM gives a clear error *before* downloading.
10. **Demuxed audio** (`#EXT-X-MEDIA` audio group) ignored → silent video. Now detected; audio saved as a second file (`… (audio).m4a`).
11. All segments held in memory as `Uint8Array`, then re-copied. Now ordered sliding-window download, output kept as Blob parts.
12. No retries; one failed segment killed the job. 4 attempts with back-off (not for 401/403/404/410).
13. HEVC/AC-3 TS silently produced an empty/broken MP4 → falls back to a valid `.ts` file with a notice.
14. Audio-only/ADTS/MP3 HLS and EXT-X-MAP byte ranges handled.

15b. **Wrong duration (e.g. a 48 s clip showing 13:15:21)** — fMP4/CMAF streams carry their original timeline either in each fragment's `tfdt` or as an initial *empty edit* in the init segment's edit list; segments were concatenated with it untouched, so players read "start + length". Both are now rebased to 0 (inter-track A/V offset preserved, stale `sidx` neutralised). Regression tests cover both variants plus TS.

### Detection
15. **206 responses**: `Content-Length` is the slice, so size was wrong and real videos could be dropped by the 100 KB filter. Total now read from `Content-Range`.
16. `video/mp2t`, `video/iso.segment`, audio and `text/*` responses were listed as videos; `.mp4`-named fMP4 segments polluted the list. Filtered; segments of parsed playlists are remembered and hidden.
17. Variant/audio playlists were listed next to their master → duplicates. Now hidden as children.
18. `addMedia` replaced an entry wholesale (lost poster/size). Now merged.
19. `scan` message reached **only the top frame** (iframe players missed) and the popup read results before the content script's report had arrived (race). Rescan now runs in all frames and waits.
20. Content script missed `currentSrc` changes (media events don't bubble), shadow-DOM videos, `<a href=*.mp4>` links, `og:video`; it could throw synchronously after an extension reload. All handled.
21. Tab list only cleared if `changeInfo.url` was present (reloads kept stale, expired URLs). Now reset when a new main-frame document responds (not for attachments/204).
22. `.mpd` (DASH) silently ignored → now shown as unsupported.

### Popup
23. **All MP4 downloads shared one filename** and always got `.mp4`, even for webm. Now `Title (1080p).ext`, sanitized (control chars, reserved names, trailing dots), `uniquify`.
24. Thumbnails were `<video src=…>` elements per item (HLS can't play natively → black; every video preloaded). Replaced by real thumbnails (below).
25. Download state lived in the popup: closing it lost progress/result. State is in the worker; popup shows live progress and Cancel.
26. Concurrency race in `getTabMap`; session-storage write storms (now debounced).

## New features
* **Best quality by default, or choose**: videos that are the same (same `<video>` or same duration) are merged into one card; dropdown lists every MP4 file / HLS variant, best first (★), resolution read from the actual file.
* **Thumbnails**: poster → frame decoded from the first MBs of the file (or first HLS segment) → live page frame → page `og:image`. Files with the index at the end are handled (size/duration read from `moov`).
* **History tab**: persisted (200 entries, with thumbnail); Re-download, Show file, Open page, Remove, Clear.
* Options: ask where to save; include separate audio track.

## Tests (run in this sandbox)
* `tests/hls.test.js` – 17 tests on ffmpeg-made streams (plain TS, AES-128 ×2, fMP4, byte-range, HEVC fallback…); outputs decoded with ffmpeg.
* `tests/background.test.js` – real `background.js` against a fake `chrome.*` and real streams: 18 tests (detection, probe, 2-file video+audio job, history, redownload, cancel, races, rule cleanup).
* `tests/popup.test.js` – real `popup.js` in jsdom.
* `tests/mp4util.test.js`, ESLint clean.

## NOT verified (no Chrome in the sandbox) — please try these
* Loading the unpacked extension and the offscreen document / `BLOBS` reason.
* `chrome.downloads.download` of a `blob:` URL created in the offscreen document.
* That DNR really injects `Referer` for downloads-API requests (fetches from offscreen should work; if a site 403s plain MP4 downloads, that is the place to look).
* Thumbnail rendering (`<video>`/canvas) — logic covered by mocks only.

## Known limitations
* Separate audio + video HLS tracks are saved as two files (no ffmpeg-style remux in the browser).
* TS→MP4 output is fragmented MP4 (plays everywhere; some editors prefer a remux).
* DASH, SAMPLE-AES/DRM, MSE-only (blob:) players with no sniffable URL are not downloadable.
* Cookies with SameSite restrictions may not be sent on extension-originated fetches.
* After reloading the extension in `chrome://extensions`, refresh the open tab once.
