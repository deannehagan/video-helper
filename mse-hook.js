// Runs in the PAGE's JavaScript world (manifest: "world": "MAIN") at document_start, in every frame.
// Players that use Media Source Extensions (src="blob:...": most embedded players, DASH/HLS players,
// iframe players) never expose a downloadable URL. This hook keeps a copy of the media data the player
// appends to its SourceBuffers so it can be saved afterwards.
//  - fMP4 fragments / WebM clusters are keyed by their timestamp: re-appends after seeking are dropped
//    and the file is written in timeline order.
//  - A new, different init segment (quality switch) starts a new "part"; the largest part is saved.
// Talks to content.js (isolated world) via window.postMessage({ __vdhMse: ... }).
(() => {
  if (window.__vdhMseHooked) return;
  window.__vdhMseHooked = true;
  const MS = window.MediaSource || window.WebKitMediaSource;
  const SB = window.SourceBuffer || window.WebKitSourceBuffer;
  if (!MS || !SB) return;

  const MAX_TOTAL = 3 * 1024 * 1024 * 1024; // stop recording beyond 3 GB per page
  const MIN_REPORT = 256 * 1024; // ignore tiny sources (ads, probes)
  const post = (msg) => window.postMessage({ __vdhMse: "toContent", ...msg }, "*");

  const recs = []; // { id, ms, objectUrl, buffers: [], created }
  const byMs = new WeakMap();
  const bySb = new WeakMap();
  let nextId = 1;
  let total = 0;
  let limitHit = false;

  // ---------------------------------------------------------------- byte helpers
  const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
  const fourcc = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
  const VALID = /^[a-z0-9 ]{4}$/i;

  function mp4Boxes(b, start, end) {
    const out = [];
    let o = start;
    while (o + 8 <= end) {
      let size = u32(b, o);
      const t = fourcc(b, o + 4);
      let hdr = 8;
      if (!VALID.test(t)) return out.length ? out : null;
      if (size === 1) {
        if (o + 16 > end) break;
        size = u32(b, o + 8) * 4294967296 + u32(b, o + 12);
        hdr = 16;
      } else if (size === 0) size = end - o;
      if (size < hdr) return out.length ? out : null;
      out.push({ t, o, size, hdr });
      o += size;
    }
    return out;
  }

  function tfdtOf(b, moof) {
    const end = Math.min(b.length, moof.o + moof.size);
    for (const traf of mp4Boxes(b, moof.o + moof.hdr, end) || []) {
      if (traf.t !== "traf") continue;
      for (const c of mp4Boxes(b, traf.o + traf.hdr, Math.min(end, traf.o + traf.size)) || []) {
        if (c.t !== "tfdt" || c.o + 16 > b.length) continue;
        const p = c.o + c.hdr;
        return b[p] === 1 ? u32(b, p + 4) * 4294967296 + u32(b, p + 8) : u32(b, p + 4);
      }
    }
    return null;
  }

  // EBML (WebM)
  const vlen = (x) => (x ? Math.clz32(x) - 23 : 9);
  function vint(b, o, keepMarker) {
    const n = vlen(b[o]);
    if (n > 8 || o + n > b.length) return null;
    let v = keepMarker ? b[o] : b[o] & (0xff >> n);
    for (let i = 1; i < n; i++) v = v * 256 + b[o + i];
    return { v, n };
  }
  const isEbml = (b, o) => b[o] === 0x1a && b[o + 1] === 0x45 && b[o + 2] === 0xdf && b[o + 3] === 0xa3;
  const isCluster = (b, o) => b[o] === 0x1f && b[o + 1] === 0x43 && b[o + 2] === 0xb6 && b[o + 3] === 0x75;

  function clusterTime(b, o) {
    const size = vint(b, o + 4, false);
    if (!size) return null;
    let p = o + 4 + size.n;
    for (let k = 0; k < 4 && p < b.length; k++) {
      const id = vint(b, p, true);
      if (!id) return null;
      const sz = vint(b, p + id.n, false);
      if (!sz) return null;
      const dataAt = p + id.n + sz.n;
      if (id.v === 0xe7) {
        let t = 0;
        for (let i = 0; i < sz.v && dataAt + i < b.length; i++) t = t * 256 + b[dataAt + i];
        return t;
      }
      p = dataAt + sz.v;
    }
    return null;
  }

  /** -> { init: Uint8Array|null, media: Uint8Array|null, key: number|null } (media=null: continuation) */
  function classify(u8, container) {
    if (container === "webm") {
      if (isEbml(u8, 0)) {
        for (let i = 4; i + 4 <= u8.length; i++) {
          if (isCluster(u8, i)) return { init: u8.subarray(0, i), media: u8.subarray(i), key: clusterTime(u8, i) };
        }
        return { init: u8, media: null, key: null };
      }
      if (isCluster(u8, 0)) return { init: null, media: u8, key: clusterTime(u8, 0) };
      return { init: null, media: null, key: null };
    }
    if (container === "mp4") {
      const boxes = mp4Boxes(u8, 0, u8.length);
      if (!boxes || !boxes.length) return { init: null, media: null, key: null };
      const first = boxes[0].t;
      if (first === "ftyp" || first === "moov") {
        const mediaBox = boxes.find((x) => ["moof", "styp", "sidx", "emsg", "prft"].includes(x.t));
        if (!mediaBox) return { init: u8, media: null, key: null };
        const moof = boxes.find((x) => x.t === "moof");
        return {
          init: u8.subarray(0, mediaBox.o),
          media: u8.subarray(mediaBox.o),
          key: moof ? tfdtOf(u8, moof) : null
        };
      }
      if (["moof", "styp", "sidx", "emsg", "prft"].includes(first)) {
        const moof = boxes.find((x) => x.t === "moof");
        return { init: null, media: u8, key: moof ? tfdtOf(u8, moof) : null };
      }
    }
    return { init: null, media: null, key: null };
  }

  const sameBytes = (a, b) => {
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  };

  // ---------------------------------------------------------------- recording
  function newPart(init) {
    return { init: init ? init.slice() : null, groups: [], byKey: new Map(), bytes: 0, cur: null };
  }

  function record(buf, data) {
    if (!buf || limitHit) return;
    let u8;
    if (data instanceof ArrayBuffer) u8 = new Uint8Array(data);
    else if (ArrayBuffer.isView(data)) u8 = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    else return;
    if (!u8.length) return;
    if (total + u8.length > MAX_TOTAL) {
      limitHit = true;
      return;
    }
    const c = classify(u8, buf.container);
    let part = buf.parts[buf.parts.length - 1];
    if (c.init) {
      // same init re-appended (seek / reload) -> keep the part that already has it
      const match = buf.parts.find((p) => sameBytes(p.init, c.init));
      if (match) part = match;
      else if (part && !part.init && !part.groups.length) part.init = c.init.slice();
      else {
        part = newPart(c.init);
        buf.parts.push(part);
      }
      buf.active = part;
      part.cur = null;
      if (!c.media) return;
    }
    part = buf.active || part;
    if (!part) {
      part = newPart(null);
      buf.parts.push(part);
      buf.active = part;
    }
    const chunk = c.media || u8;
    if (c.media) {
      if (c.key != null && part.byKey.has(c.key)) {
        part.cur = { skip: true }; // a fragment we already have (player re-buffered after a seek)
        return;
      }
      const g = { key: c.key != null ? c.key : null, order: part.groups.length, blobs: [], bytes: 0 };
      if (c.key != null) part.byKey.set(c.key, g);
      part.groups.push(g);
      part.cur = g;
    } else if (!part.cur) {
      const g = { key: null, order: part.groups.length, blobs: [], bytes: 0 };
      part.groups.push(g);
      part.cur = g;
    }
    if (part.cur.skip) return;
    part.cur.blobs.push(new Blob([chunk])); // copied: the player may reuse its buffer
    part.cur.bytes += chunk.length;
    part.bytes += chunk.length;
    buf.bytes += chunk.length;
    total += chunk.length;
    scheduleReport();
  }

  const origAdd = MS.prototype.addSourceBuffer;
  MS.prototype.addSourceBuffer = function (mime) {
    const sb = origAdd.apply(this, arguments);
    try {
      let rec = byMs.get(this);
      if (!rec) {
        rec = { id: nextId++, ms: this, objectUrl: null, buffers: [], created: Date.now(), thumb: "" };
        byMs.set(this, rec);
        recs.push(rec);
      }
      const m = String(mime || "").toLowerCase();
      const buf = {
        mime: m,
        container: /webm/.test(m) ? "webm" : /mp4/.test(m) ? "mp4" : "other",
        role: /^audio\//.test(m) ? "audio" : "video",
        parts: [],
        active: null,
        bytes: 0
      };
      rec.buffers.push(buf);
      bySb.set(sb, buf);
    } catch {
      /* never break the player */
    }
    return sb;
  };

  const origAppend = SB.prototype.appendBuffer;
  SB.prototype.appendBuffer = function (data) {
    try {
      record(bySb.get(this), data);
    } catch {
      /* never break the player */
    }
    return origAppend.apply(this, arguments);
  };

  const origCreate = URL.createObjectURL;
  URL.createObjectURL = function (obj) {
    const url = origCreate.apply(this, arguments);
    try {
      const rec = obj && byMs.get(obj);
      if (rec) rec.objectUrl = url;
      else if (obj instanceof MS) {
        const r = { id: nextId++, ms: obj, objectUrl: url, buffers: [], created: Date.now(), thumb: "" };
        byMs.set(obj, r);
        recs.push(r);
      }
    } catch {
      /* ignore */
    }
    return url;
  };

  // ---------------------------------------------------------------- reporting
  function videoOf(rec) {
    const vids = document.querySelectorAll("video,audio");
    for (const v of vids) if (rec.objectUrl && (v.src === rec.objectUrl || v.currentSrc === rec.objectUrl)) return v;
    return null;
  }

  function thumbOf(v) {
    try {
      if (!v || v.readyState < 2 || !v.videoWidth) return "";
      const w = 160;
      const h = Math.max(1, Math.round((w * v.videoHeight) / v.videoWidth));
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      c.getContext("2d").drawImage(v, 0, 0, w, h);
      return c.toDataURL("image/jpeg", 0.6);
    } catch {
      return "";
    }
  }

  function summary(rec) {
    const v = videoOf(rec);
    if (!rec.thumb && v) rec.thumb = thumbOf(v);
    let msDur = 0;
    try {
      msDur = isFinite(rec.ms.duration) ? rec.ms.duration : 0;
    } catch {
      /* detached */
    }
    let buffered = 0;
    try {
      if (v && v.buffered) for (let i = 0; i < v.buffered.length; i++) buffered += v.buffered.end(i) - v.buffered.start(i);
    } catch {
      /* ignore */
    }
    return {
      id: rec.id,
      bytes: rec.buffers.reduce((s, b) => s + b.bytes, 0),
      tracks: rec.buffers.map((b) => ({ role: b.role, mime: b.mime, parts: b.parts.length })),
      duration: msDur || (v && isFinite(v.duration) ? v.duration : 0),
      width: (v && v.videoWidth) || 0,
      height: (v && v.videoHeight) || 0,
      poster: (v && v.poster) || "",
      thumb: rec.thumb,
      buffered: Math.round(buffered),
      encrypted: !!(v && v.mediaKeys),
      limitHit
    };
  }

  let reportTimer = null;
  function scheduleReport() {
    if (reportTimer) return;
    reportTimer = setTimeout(() => {
      reportTimer = null;
      const streams = recs.map(summary).filter((s) => s.bytes >= MIN_REPORT);
      if (streams.length) post({ type: "summary", streams });
    }, 1000);
  }

  // ---------------------------------------------------------------- export
  const EXT = (mime) =>
    /webm/.test(mime) ? "webm" : /mp4/.test(mime) ? "mp4" : /mp2t/.test(mime) ? "ts" : /mpeg/.test(mime) ? "mp3" : /aac/.test(mime) ? "aac" : "bin";

  function exportRec(rec) {
    const files = [];
    for (const role of ["video", "audio"]) {
      const bufs = rec.buffers.filter((b) => b.role === role && b.bytes > 0);
      if (!bufs.length) continue;
      const buf = bufs.reduce((a, b) => (b.bytes > a.bytes ? b : a));
      const part = buf.parts.reduce((a, b) => (b.bytes > a.bytes ? b : a));
      // timeline order; groups without a timestamp stay after the group they followed
      let lastKey = -Infinity;
      const ordered = part.groups.map((g) => {
        const k = g.key != null ? g.key : lastKey;
        lastKey = k;
        return { g, k };
      });
      ordered.sort((a, b) => a.k - b.k || a.g.order - b.g.order);
      const blobs = [];
      if (part.init) blobs.push(new Blob([part.init]));
      for (const { g } of ordered) blobs.push(...g.blobs);
      files.push({
        role,
        ext: EXT(buf.mime),
        mime: buf.mime,
        blob: new Blob(blobs),
        partsDropped: buf.parts.length - 1
      });
    }
    return files;
  }

  // ---------------------------------------------------------------- site data (Facebook / Instagram)
  // These sites never put a plain video URL in the DOM, but their page data / GraphQL responses carry
  // progressive MP4 links (video+audio in one file) and a DASH manifest with the full-quality tracks.
  const SITE = /(^|\.)(facebook|instagram|fb|messenger)\.(com|watch)$/i.test((window.location && window.location.hostname) || "");
  const seenSite = new Set();
  const pick = (...v) => v.find((x) => typeof x === "string" && /^https?:\/\//.test(x)) || "";

  function walk(o, out, depth) {
    if (!o || typeof o !== "object" || depth > 60 || out.length > 200) return;
    if (Array.isArray(o)) {
      for (const x of o) walk(x, out, depth + 1);
      return;
    }
    const hd = pick(o.browser_native_hd_url, o.playable_url_quality_hd, o.hd_src_no_ratelimit, o.hd_src);
    const sd = pick(o.browser_native_sd_url, o.playable_url, o.sd_src_no_ratelimit, o.sd_src);
    const ig = pick(o.video_url, Array.isArray(o.video_versions) && o.video_versions[0] && o.video_versions[0].url);
    const dash =
      (typeof o.dash_manifest === "string" && o.dash_manifest) ||
      (typeof o.video_dash_manifest === "string" && o.video_dash_manifest) ||
      (Array.isArray(o.dash_manifests) && o.dash_manifests[0] && o.dash_manifests[0].manifest_xml) ||
      "";
    if (hd || sd || ig || /<MPD[\s>]/.test(dash)) {
      const dur =
        (o.playable_duration_in_ms && o.playable_duration_in_ms / 1000) ||
        o.length_in_second ||
        o.video_duration ||
        (o.playable_duration && +o.playable_duration) ||
        0;
      const thumb = pick(
        o.preferred_thumbnail && o.preferred_thumbnail.image && o.preferred_thumbnail.image.uri,
        o.thumbnailImage && o.thumbnailImage.uri,
        o.image && o.image.uri,
        o.display_url,
        Array.isArray(o.image_versions2 && o.image_versions2.candidates) && o.image_versions2.candidates[0] && o.image_versions2.candidates[0].url
      );
      out.push({
        id: String(o.videoId || o.video_id || o.id || o.pk || hd || sd || ig).slice(0, 200),
        hd: hd || ig,
        sd: sd !== hd ? sd : "",
        dash: /<MPD[\s>]/.test(dash) ? dash : "",
        duration: +dur || 0,
        width: o.original_width || o.width || 0,
        height: o.original_height || o.height || 0,
        thumb
      });
    }
    for (const k in o) {
      const v = o[k];
      if (v && typeof v === "object") walk(v, out, depth + 1);
    }
  }

  function scanText(text) {
    if (!text || text.length < 50 || !/browser_native|playable_url|hd_src|sd_src|video_url|video_versions|dash_manifest/.test(text)) return;
    const found = [];
    const body = text.replace(/^for \(;;\);/, "");
    // GraphQL answers are often several JSON documents, one per line
    for (const chunk of body.split(/\r?\n(?=[{[])/)) {
      try {
        walk(JSON.parse(chunk), found, 0);
      } catch {
        /* not JSON */
      }
    }
    const fresh = found.filter((v) => {
      const k = v.id + "|" + v.hd + "|" + v.sd + "|" + (v.dash ? v.dash.length : 0);
      if (seenSite.has(k)) return false;
      seenSite.add(k);
      return true;
    });
    if (fresh.length) post({ type: "siteVideos", videos: fresh });
  }

  if (SITE) {
    const origFetch = window.fetch;
    window.fetch = function (input) {
      const p = origFetch.apply(this, arguments);
      try {
        const u = typeof input === "string" ? input : (input && input.url) || "";
        if (/graphql|\/api\/|\/ajax\//i.test(u)) {
          p.then((r) => r.clone().text().then(scanText)).catch(() => {});
        }
      } catch {
        /* ignore */
      }
      return p;
    };
    const XO = XMLHttpRequest.prototype.open;
    const XS = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (m, u) {
      this.__vdhUrl = String(u || "");
      return XO.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      if (/graphql|\/api\/|\/ajax\//i.test(this.__vdhUrl || "")) {
        this.addEventListener("load", () => {
          try {
            if (this.responseType === "" || this.responseType === "text") scanText(this.responseText);
            else if (this.responseType === "json") scanText(JSON.stringify(this.response));
          } catch {
            /* ignore */
          }
        });
      }
      return XS.apply(this, arguments);
    };
    const scanScripts = () => {
      for (const s of document.querySelectorAll('script[type="application/json"],script[type="application/ld+json"],script:not([src])')) {
        if (s.__vdhSeen) continue;
        s.__vdhSeen = true;
        scanText(s.textContent);
      }
    };
    document.addEventListener("DOMContentLoaded", scanScripts);
    setTimeout(scanScripts, 3000);
    setInterval(scanScripts, 5000);
  }

  window.addEventListener("message", (e) => {
    const m = e.data;
    if (e.source !== window || !m || m.__vdhMse !== "toPage") return;
    if (m.type === "rescanSite" && SITE) {
      document.querySelectorAll("script").forEach((s) => (s.__vdhSeen = false));
      seenSite.clear();
      for (const s of document.querySelectorAll("script:not([src])")) scanText(s.textContent);
      return;
    }
    const rec = recs.find((r) => r.id === m.id);
    if (m.type === "export") {
      if (!rec) return post({ type: "exported", req: m.req, error: "Captured stream is gone (page reloaded?)" });
      try {
        const files = exportRec(rec);
        if (!files.length) return post({ type: "exported", req: m.req, error: "Nothing has been captured yet — play the video first" });
        post({ type: "exported", req: m.req, files });
      } catch (err) {
        post({ type: "exported", req: m.req, error: String((err && err.message) || err) });
      }
    } else if (m.type === "turbo") {
      const v = (rec && videoOf(rec)) || [...document.querySelectorAll("video")].find((x) => !x.paused) || document.querySelector("video");
      if (!v) return;
      try {
        v.muted = true;
        v.playbackRate = 16;
        const p = v.play();
        if (p && p.catch) p.catch(() => {});
      } catch {
        /* ignore */
      }
    }
  });
})();
