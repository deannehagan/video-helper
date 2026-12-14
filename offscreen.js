// Offscreen document: runs with the extension's origin, so host_permissions let fetch() bypass CORS,
// and (unlike the service worker) it has DOM, Blob URLs, <video> and <canvas>.
"use strict";

const active = new Map(); // jobId -> { ac, blobUrl }
const toBackground = (msg) => chrome.runtime.sendMessage({ target: "background", ...msg }).catch(() => {});
const xfetch = (u, o) => fetch(u, o);

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== "offscreen") return;
  switch (msg.action) {
    case "probe":
      probe(msg).then(sendResponse, (e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
      return true;
    case "job":
      runJob(msg); // long-running: progress/result are reported via messages
      sendResponse({ ok: true });
      return;
    case "cancel": {
      const j = active.get(msg.jobId);
      if (j && j.ac) j.ac.abort();
      sendResponse({ ok: true });
      return;
    }
    case "revoke": {
      const j = active.get(msg.jobId);
      if (j) for (const u of j.blobUrls) URL.revokeObjectURL(u);
      active.delete(msg.jobId);
      sendResponse({ ok: true });
      return;
    }
  }
});

// ------------------------------------------------------------------ download jobs
// msg: { jobId, type: "hls" | "dash" | "direct", toMp4, tracks: [{ role: "video"|"audio", mediaUrl?, codecs?, segments?, url? }] }
// Every track is downloaded, then (toMp4) merged / remuxed into ONE .mp4 by ffmpeg.wasm (stream copy).
// Result: { action: "jobDone", files: [{ blobUrl, ext, suffix }], warning }
async function runJob(m) {
  const ac = new AbortController();
  const entry = { ac, blobUrls: [] };
  active.set(m.jobId, entry);
  let last = 0;
  const progress = (phase, done, total, bytes, force) => {
    const now = Date.now();
    if (force || now - last > 250) {
      last = now;
      toBackground({ action: "jobProgress", jobId: m.jobId, phase, done, total, bytes });
    }
  };
  try {
    const parts = [];
    for (const t of m.tracks) {
      const onProgress = (done, total, bytes) => progress(t.role, done, total, bytes, done === total);
      const opts = { fetch: xfetch, muxjs: self.muxjs, signal: ac.signal, codecs: t.codecs, kind: t.role, onProgress };
      let res;
      if (m.type === "hls") res = await HLS.download(t.mediaUrl, opts);
      else if (m.type === "dash") res = await HLS.downloadSegments(t.segments, opts);
      else res = await fetchWhole(t.url, ac.signal, (got, total) => progress(t.role, got, total, got, false));
      parts.push({ ...res, role: t.role });
    }

    let files;
    let warning = null;
    const video = parts.find((p) => p.role === "video");
    const audio = parts.find((p) => p.role === "audio");
    const isMp4 = (p) => p.ext === "mp4" || p.ext === "m4a";

    if (m.toMp4 && video && audio) {
      try {
        progress("merge", 0, 100, 0, true);
        const blob = await FFMux.toMp4(
          [
            { name: "video." + video.ext, blob: video.blob },
            { name: "audio." + audio.ext, blob: audio.blob }
          ],
          { signal: ac.signal, onProgress: (r) => progress("merge", Math.round(r * 100), 100, 0, false) }
        );
        files = [{ blob, ext: "mp4", suffix: "" }];
      } catch (e) {
        if (ac.signal.aborted) throw e;
        warning = "Could not merge audio into the video (" + e.message + "); saved as two files";
        files = [
          { blob: video.blob, ext: video.ext, suffix: "" },
          { blob: audio.blob, ext: audio.ext, suffix: " (audio)" }
        ];
      }
    } else if (
      m.toMp4 &&
      video &&
      (!isMp4(video) || video.mode === "ts-raw" || (video.mode === "ts-transmux" && video.blob.size < 1.7e9))
    ) {
      // ts-transmux: mux.js writes fragmented MP4 with a bogus 13-hour header duration; remux to a normal MP4
      try {
        progress("merge", 0, 100, 0, true);
        const blob = await FFMux.toMp4([{ name: "video." + video.ext, blob: video.blob }], {
          signal: ac.signal,
          onProgress: (r) => progress("merge", Math.round(r * 100), 100, 0, false)
        });
        files = [{ blob, ext: "mp4", suffix: "" }];
      } catch (e) {
        if (ac.signal.aborted) throw e;
        warning = `Could not convert to MP4 (${e.message}); saved as .${video.ext}`;
        files = [{ blob: video.blob, ext: video.ext, suffix: "" }];
      }
    } else {
      files = parts.map((p) => ({ blob: p.blob, ext: p.ext, suffix: p.role === "audio" && video ? " (audio)" : "" }));
    }

    const out = files.map((f) => {
      const blobUrl = URL.createObjectURL(f.blob);
      entry.blobUrls.push(blobUrl);
      return { blobUrl, ext: f.ext, suffix: f.suffix, bytes: f.blob.size };
    });
    toBackground({ action: "jobDone", jobId: m.jobId, files: out, warning });
  } catch (e) {
    active.delete(m.jobId);
    toBackground({
      action: "jobError",
      jobId: m.jobId,
      cancelled: ac.signal.aborted,
      error: ac.signal.aborted ? "Cancelled" : String((e && e.message) || e)
    });
  }
}

/** Plain file download (WebM/MKV/MOV that will be converted to MP4) with byte progress. */
async function fetchWhole(url, signal, onProgress) {
  const r = await fetch(url, { credentials: "include", signal });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const total = parseInt(r.headers.get("content-length"), 10) || 0;
  const reader = r.body.getReader();
  const parts = [];
  let got = 0;
  let pending = [];
  let pendingBytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    pending.push(value);
    pendingBytes += value.length;
    got += value.length;
    if (pendingBytes > 16 * 1024 * 1024) {
      parts.push(new Blob(pending)); // let the browser page big files out to disk
      pending = [];
      pendingBytes = 0;
    }
    onProgress(got, total);
  }
  if (pending.length) parts.push(new Blob(pending));
  const ext = (/\.(webm|mkv|mov|m4v|mp4|ogv|avi|flv)(\?|#|$)/i.exec(url) || [])[1] || "";
  const ct = (r.headers.get("content-type") || "").toLowerCase();
  const guessed = ext ? ext.toLowerCase() : /webm/.test(ct) ? "webm" : /matroska/.test(ct) ? "mkv" : /quicktime/.test(ct) ? "mov" : "mp4";
  return { blob: new Blob(parts), ext: guessed === "m4v" ? "mp4" : guessed, mode: "direct" };
}

// ------------------------------------------------------------------ probing (thumbnail + size + duration)
async function fetchRange(url, rangeHeader, maxBytes) {
  const ac = new AbortController();
  const r = await fetch(url, { headers: { Range: rangeHeader }, credentials: "include", signal: ac.signal });
  if (!r.ok) throw new Error("HTTP " + r.status);
  const partial = r.status === 206;
  const reader = r.body.getReader();
  const chunks = [];
  let got = 0;
  while (got < maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
  }
  ac.abort(); // never pull a whole 2 GB file just for a thumbnail
  const bytes = new Uint8Array(Math.min(got, maxBytes));
  let o = 0;
  for (const c of chunks) {
    const take = Math.min(c.length, bytes.length - o);
    bytes.set(c.subarray(0, take), o);
    o += take;
  }
  return { bytes, partial };
}

function grabFrame(srcUrl, { cors = false, wantFrame = true } = {}) {
  return new Promise((resolve, reject) => {
    const v = document.createElement("video");
    v.muted = true;
    v.preload = "auto";
    v.playsInline = true;
    if (cors) v.crossOrigin = "anonymous";
    let meta = null;
    let timer = null;
    const finish = (val, err) => {
      clearTimeout(timer);
      v.onerror = v.onloadedmetadata = v.onseeked = null;
      v.removeAttribute("src");
      v.load();
      err ? reject(err) : resolve(val);
    };
    timer = setTimeout(
      () => (meta ? finish({ ...meta, thumb: "" }) : finish(null, new Error("video load timeout"))),
      9000
    );
    v.onloadedmetadata = () => {
      meta = {
        width: v.videoWidth,
        height: v.videoHeight,
        duration: isFinite(v.duration) ? v.duration : 0
      };
      if (!wantFrame) return finish({ ...meta, thumb: "" });
      v.currentTime = Math.min(1, (meta.duration || 2) / 2);
    };
    v.onseeked = () => {
      try {
        const w = 160;
        const h = Math.max(1, Math.round((w * v.videoHeight) / v.videoWidth));
        const c = document.createElement("canvas");
        c.width = w;
        c.height = h;
        c.getContext("2d").drawImage(v, 0, 0, w, h);
        finish({ ...meta, thumb: c.toDataURL("image/jpeg", 0.6) });
      } catch {
        finish({ ...meta, thumb: "" }); // tainted canvas
      }
    };
    v.onerror = () => (meta ? finish({ ...meta, thumb: "" }) : finish(null, new Error("cannot decode")));
    v.src = srcUrl;
  });
}

const MIME_BY_EXT = { mp4: "video/mp4", m4v: "video/mp4", mov: "video/mp4", webm: "video/webm", mkv: "video/webm" };

async function probeDirect(url) {
  const ext = (/\.(mp4|webm|mov|m4v|mkv)(\?|#|$)/i.exec(url) || [])[1];
  const mime = MIME_BY_EXT[(ext || "mp4").toLowerCase()];
  let result = null;

  // 1) decode the first few MB (works whenever the index/moov is at the start)
  try {
    const { bytes } = await fetchRange(url, "bytes=0-4194303", 4 * 1024 * 1024);
    const obj = URL.createObjectURL(new Blob([bytes], { type: mime }));
    try {
      result = await grabFrame(obj);
    } finally {
      URL.revokeObjectURL(obj);
    }
  } catch {
    /* fall through */
  }
  if (result && result.thumb) return { ok: true, ...result };

  // 2) read width/height/duration from a trailing moov box (index at end of file)
  let info = result && result.width ? result : null;
  if (!info) {
    try {
      const { bytes, partial } = await fetchRange(url, "bytes=-2097152", 2 * 1024 * 1024);
      const m = partial ? self.MP4Util.findMoov(bytes) : null;
      if (m) info = { width: m.width, height: m.height, duration: m.duration, thumb: "" };
    } catch {
      /* ignore */
    }
  }

  // 3) let the media stack stream it itself (needs CORS-clean frames; host permissions usually allow it)
  try {
    const r = await grabFrame(url, { cors: true });
    if (r && (r.thumb || !info)) info = { ...(info || {}), ...r };
  } catch {
    /* ignore */
  }
  return info ? { ok: true, ...info } : { ok: false, error: "Could not read video" };
}

async function probeHls(m) {
  const res = await HLS.download(m.url, { fetch: xfetch, muxjs: self.muxjs, limit: 1, codecs: m.codecs });
  if (res.ext !== "mp4") return { ok: true, thumb: "" }; // e.g. raw TS (HEVC): Chrome can't render it
  const obj = URL.createObjectURL(res.blob);
  try {
    const r = await grabFrame(obj);
    return { ok: true, ...r };
  } finally {
    URL.revokeObjectURL(obj);
  }
}

async function probeDash(m) {
  const res = await HLS.downloadSegments(m.segments, { fetch: xfetch, muxjs: self.muxjs, limit: 1, codecs: m.codecs });
  if (res.ext !== "mp4" && res.ext !== "webm") return { ok: true, thumb: "" };
  const obj = URL.createObjectURL(res.blob);
  try {
    const r = await grabFrame(obj);
    return { ok: true, ...r };
  } finally {
    URL.revokeObjectURL(obj);
  }
}

function probe(m) {
  const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error("probe timeout")), 25000));
  const run = m.kind === "hls" ? probeHls(m) : m.kind === "dash" ? probeDash(m) : probeDirect(m.url);
  return Promise.race([run, timeout]);
}
