/* HLS engine: playlist parsing, segment download, AES-128 decryption, TS -> MP4 transmux.
 * Pure logic (no DOM, no chrome.*) so it runs in the service worker, the offscreen
 * document and Node (for tests). Dependencies are injected via `opts`. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.HLS = api;
})(typeof self !== "undefined" ? self : globalThis, function () {
  "use strict";

  const splitLines = (t) => t.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const resolve = (u, base) => new URL(u, base).href;

  function parseAttrs(s) {
    const out = {};
    const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
    let m;
    while ((m = re.exec(s))) {
      let v = m[2];
      if (v[0] === '"') v = v.slice(1, -1);
      out[m[1]] = v;
    }
    return out;
  }

  const isPlaylist = (t) => typeof t === "string" && t.includes("#EXTM3U");
  const isMaster = (t) => /#EXT-X-STREAM-INF:/.test(t);

  const VIDEO_CODEC = /(avc|hvc|hev|dvh|av01|vp0?9)/i;

  function variantLabel(v) {
    if (v.audioOnly) return "Audio only";
    if (v.height) {
      const fps = v.fps && v.fps > 30 ? Math.round(v.fps) : "";
      return `${v.height}p${fps}`;
    }
    if (v.bandwidth) return `${Math.round(v.bandwidth / 1000)} kbps`;
    return "Default";
  }

  /** Master playlist -> variants sorted best-first (resolution, then bitrate). */
  function parseMaster(text, baseUrl) {
    const lines = splitLines(text);
    const variants = [];
    const media = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.startsWith("#EXT-X-MEDIA:")) {
        const a = parseAttrs(line.slice(13));
        media.push({
          type: a.TYPE,
          groupId: a["GROUP-ID"],
          name: a.NAME,
          lang: a.LANGUAGE,
          isDefault: a.DEFAULT === "YES",
          url: a.URI ? resolve(a.URI, baseUrl) : null
        });
      } else if (line.startsWith("#EXT-X-STREAM-INF:")) {
        // NB: attribute match is anchored so AVERAGE-BANDWIDTH is never read as BANDWIDTH
        const a = parseAttrs(line.slice(18));
        let j = i + 1;
        while (j < lines.length && lines[j].startsWith("#")) j++;
        if (j >= lines.length) continue;
        const res = /^(\d+)x(\d+)$/i.exec(a.RESOLUTION || "");
        const codecs = a.CODECS || "";
        const v = {
          url: resolve(lines[j], baseUrl),
          bandwidth: parseInt(a.BANDWIDTH, 10) || parseInt(a["AVERAGE-BANDWIDTH"], 10) || 0,
          width: res ? +res[1] : 0,
          height: res ? +res[2] : 0,
          fps: a["FRAME-RATE"] ? parseFloat(a["FRAME-RATE"]) : 0,
          codecs,
          audioGroup: a.AUDIO || null,
          audioUrl: null,
          audioOnly: !res && !!codecs && !VIDEO_CODEC.test(codecs) && /mp4a|ac-3|ec-3|opus/i.test(codecs)
        };
        v.label = variantLabel(v);
        variants.push(v);
        i = j;
      }
    }

    // Demuxed audio: variant references an audio group whose renditions have their own playlist
    for (const v of variants) {
      if (!v.audioGroup) continue;
      const group = media.filter((m) => m.type === "AUDIO" && m.groupId === v.audioGroup && m.url);
      if (group.length) v.audioUrl = (group.find((m) => m.isDefault) || group[0]).url;
    }

    const seen = new Set();
    const unique = variants.filter((v) => {
      const k = v.url + "|" + (v.audioUrl || "");
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });

    unique.sort(
      (a, b) =>
        Number(a.audioOnly) - Number(b.audioOnly) ||
        b.height - a.height ||
        b.bandwidth - a.bandwidth
    );
    return { variants: unique, media };
  }

  function parseRange(spec) {
    if (!spec) return null;
    const m = /^(\d+)(?:@(\d+))?$/.exec(spec.trim());
    return m ? { length: +m[1], offset: m[2] != null ? +m[2] : null } : null;
  }

  /** Media playlist -> segments with per-segment key / init map / byte range. */
  function parseMedia(text, baseUrl) {
    const lines = splitLines(text);
    const out = {
      segments: [],
      endList: false,
      mediaSequence: 0,
      targetDuration: 0,
      playlistType: null,
      duration: 0
    };
    let key = null;
    let map = null;
    let dur = 0;
    let pendingRange = null;
    let lastEnd = 0;
    let disc = false;

    for (const line of lines) {
      if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
        out.mediaSequence = parseInt(line.slice(22), 10) || 0;
      } else if (line.startsWith("#EXT-X-TARGETDURATION:")) {
        out.targetDuration = parseInt(line.slice(22), 10) || 0;
      } else if (line.startsWith("#EXT-X-PLAYLIST-TYPE:")) {
        out.playlistType = line.slice(21).trim();
      } else if (line === "#EXT-X-ENDLIST") {
        out.endList = true;
      } else if (line.startsWith("#EXT-X-KEY:")) {
        const a = parseAttrs(line.slice(11));
        const method = (a.METHOD || "NONE").toUpperCase();
        key =
          method === "NONE"
            ? null
            : {
                method,
                uri: a.URI ? resolve(a.URI, baseUrl) : null,
                iv: a.IV || null,
                keyformat: (a.KEYFORMAT || "identity").toLowerCase()
              };
      } else if (line.startsWith("#EXT-X-MAP:")) {
        const a = parseAttrs(line.slice(11));
        map = a.URI ? { url: resolve(a.URI, baseUrl), range: parseRange(a.BYTERANGE) } : null;
      } else if (line.startsWith("#EXTINF:")) {
        dur = parseFloat(line.slice(8)) || 0;
      } else if (line.startsWith("#EXT-X-BYTERANGE:")) {
        pendingRange = parseRange(line.slice(17));
      } else if (line === "#EXT-X-DISCONTINUITY") {
        disc = true;
      } else if (!line.startsWith("#")) {
        let range = null;
        if (pendingRange) {
          const offset = pendingRange.offset != null ? pendingRange.offset : lastEnd;
          range = { offset, length: pendingRange.length };
          lastEnd = offset + pendingRange.length;
        }
        out.segments.push({
          url: resolve(line, baseUrl),
          duration: dur,
          range,
          key,
          map,
          discontinuity: disc,
          seq: out.mediaSequence + out.segments.length
        });
        out.duration += dur;
        dur = 0;
        pendingRange = null;
        disc = false;
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- helpers
  const hexToBytes = (hex) => {
    const h = hex.replace(/^0x/i, "").padStart(32, "0");
    const out = new Uint8Array(16);
    for (let i = 0; i < 16; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
    return out;
  };

  const seqToIv = (seq) => {
    const iv = new Uint8Array(16);
    new DataView(iv.buffer).setUint32(12, seq >>> 0, false);
    return iv;
  };

  function sniffFormat(b) {
    if (b.length > 188 && b[0] === 0x47 && b[188] === 0x47) return "ts";
    if (b[0] === 0x47) return "ts";
    const tag = String.fromCharCode(b[4] || 0, b[5] || 0, b[6] || 0, b[7] || 0);
    if (["ftyp", "styp", "moof", "moov", "sidx"].includes(tag)) return "fmp4";
    if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return "webm"; // EBML header
    if (b[0] === 0x1f && b[1] === 0x43 && b[2] === 0xb6 && b[3] === 0x75) return "webm"; // bare Cluster
    if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) return "aac"; // ID3 -> raw audio
    if (b[0] === 0xff && (b[1] & 0xf0) === 0xf0) return b[1] & 0x06 ? "aac" : "mp3";
    return "unknown";
  }


  // ------------------------------------------------------------ fMP4 timeline rebasing
  // CMAF/fMP4 streams usually carry the ORIGINAL timeline in each fragment's `tfdt` (often hours in).
  // Concatenating them verbatim yields a file whose duration reads "start + length" (e.g. 13:15:21 for a 48 s clip).
  const rd32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
  const wr32 = (b, o, v) => { b[o] = v >>> 24; b[o + 1] = (v >>> 16) & 255; b[o + 2] = (v >>> 8) & 255; b[o + 3] = v & 255; };
  const fourcc = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

  function* childBoxes(b, start, end) {
    let o = start;
    while (o + 8 <= end) {
      let size = rd32(b, o), hdr = 8;
      if (size === 1) { size = rd32(b, o + 8) * 4294967296 + rd32(b, o + 12); hdr = 16; }
      else if (size === 0) size = end - o;
      if (size < hdr || o + size > end) return;
      yield { type: fourcc(b, o + 4), hdr: o, start: o + hdr, end: o + size };
      o += size;
    }
  }

  /** track_id -> timescale, read from moov/trak/(tkhd, mdia/mdhd) */
  function readTimescales(b) {
    const out = {};
    for (const moov of childBoxes(b, 0, b.length)) {
      if (moov.type !== "moov") continue;
      for (const trak of childBoxes(b, moov.start, moov.end)) {
        if (trak.type !== "trak") continue;
        let id = 0, ts = 0;
        for (const c of childBoxes(b, trak.start, trak.end)) {
          if (c.type === "tkhd") id = rd32(b, c.start + (b[c.start] === 1 ? 20 : 12));
          else if (c.type === "mdia") {
            for (const m of childBoxes(b, c.start, c.end)) {
              if (m.type === "mdhd") ts = rd32(b, m.start + (b[m.start] === 1 ? 20 : 12));
            }
          }
        }
        if (id && ts) out[id] = ts;
      }
    }
    return out;
  }

  /** Visit every tfdt in a media segment: cb(trackId, {get(), set(v)}) */
  function eachTfdt(b, cb) {
    for (const bx of childBoxes(b, 0, b.length)) {
      if (bx.type === "sidx") { b[bx.hdr + 4] = 0x66; b[bx.hdr + 5] = 0x72; b[bx.hdr + 6] = 0x65; b[bx.hdr + 7] = 0x65; } // -> "free": stale presentation time
      if (bx.type !== "moof") continue;
      for (const traf of childBoxes(b, bx.start, bx.end)) {
        if (traf.type !== "traf") continue;
        let id = 0, tfdt = null;
        for (const c of childBoxes(b, traf.start, traf.end)) {
          if (c.type === "tfhd") id = rd32(b, c.start + 4);
          else if (c.type === "tfdt") tfdt = c;
        }
        if (!tfdt || !id) continue;
        const v1 = b[tfdt.start] === 1, o = tfdt.start + 4;
        cb(id, {
          get: () => (v1 ? rd32(b, o) * 4294967296 + rd32(b, o + 4) : rd32(b, o)),
          set: (val) => { val = Math.max(0, val); if (v1) { wr32(b, o, Math.floor(val / 4294967296)); wr32(b, o + 4, val % 4294967296); } else wr32(b, o, Math.min(val, 4294967295)); }
        });
      }
    }
  }


  /** Init segment: remove the leading "empty edit" delay shared by all tracks (keeps inter-track offsets). */
  function normalizeInit(init) {
    const b = new Uint8Array(init); // copy; never mutate the caller's buffer
    const edits = []; // { edts, elst, v, dur, offDur, others0 }
    for (const moov of childBoxes(b, 0, b.length)) {
      if (moov.type !== "moov") continue;
      for (const trak of childBoxes(b, moov.start, moov.end)) {
        if (trak.type !== "trak") continue;
        let info = null;
        for (const e of childBoxes(b, trak.start, trak.end)) {
          if (e.type !== "edts") continue;
          for (const l of childBoxes(b, e.start, e.end)) {
            if (l.type !== "elst") continue;
            const v = b[l.start], n = rd32(b, l.start + 4), stride = v === 1 ? 20 : 12;
            const first = l.start + 8;
            const mtOff = first + (v === 1 ? 8 : 4);
            const emptyFirst = n >= 1 && (v === 1 ? rd32(b, mtOff) === 0xffffffff && rd32(b, mtOff + 4) === 0xffffffff : rd32(b, mtOff) === 0xffffffff);
            let restPlain = true; // every remaining edit starts at media_time 0 (no priming-sample trims to lose)
            for (let i = 1; i < n; i++) {
              const o = first + i * stride + (v === 1 ? 8 : 4);
              if (rd32(b, v === 1 ? o + 4 : o) !== 0) restPlain = false;
            }
            const dur = v === 1 ? rd32(b, first) * 4294967296 + rd32(b, first + 4) : rd32(b, first);
            info = { edts: e, first, v, dur: emptyFirst ? dur : 0, emptyFirst, restPlain };
          }
        }
        edits.push(info);
      }
    }
    if (!edits.length || edits.some((x) => !x || !x.emptyFirst || !x.restPlain)) return b; // some track starts at 0 already
    const min = Math.min(...edits.map((x) => x.dur));
    if (!min) return b;
    for (const x of edits) {
      const nd = x.dur - min;
      if (nd === 0) { // whole edit list is now redundant: turn `edts` into `free` (same size, no re-layout)
        b[x.edts.hdr + 4] = 0x66; b[x.edts.hdr + 5] = 0x72; b[x.edts.hdr + 6] = 0x65; b[x.edts.hdr + 7] = 0x65;
      } else if (x.v === 1) { wr32(b, x.first, Math.floor(nd / 4294967296)); wr32(b, x.first + 4, nd % 4294967296); }
      else wr32(b, x.first, nd);
    }
    return b;
  }

  /** Stateful rebaser: first segment fixes the offset (earliest track start), later ones reuse it. */
  function makeRebaser(initBytes) {
    let offsets = null; // trackId -> ticks to subtract
    let scales = initBytes ? readTimescales(initBytes) : null;
    return function rebase(seg) {
      if (!scales || !Object.keys(scales).length) scales = readTimescales(seg);
      if (!offsets) {
        let min = Infinity;
        eachTfdt(seg, (id, t) => { if (scales[id]) min = Math.min(min, t.get() / scales[id]); });
        offsets = {};
        if (isFinite(min)) for (const id of Object.keys(scales)) offsets[id] = Math.round(min * scales[id]);
        else return seg;
      }
      eachTfdt(seg, (id, t) => { if (offsets[id]) t.set(t.get() - offsets[id]); });
      return seg;
    };
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function fetchText(url, fetchFn, signal) {
    const r = await fetchFn(url, { credentials: "include", signal });
    if (!r.ok) throw new Error(`HTTP ${r.status} for playlist`);
    const t = await r.text();
    if (!isPlaylist(t)) throw new Error("Response is not an HLS playlist");
    return t;
  }

  /**
   * Download a media playlist and build a single file.
   * opts: { fetch, muxjs, signal, onProgress(done,total,bytes), limit, codecs, concurrency }
   * Returns { blob, ext, mime, mode, segments }
   */
  async function download(mediaUrl, opts) {
    const f = opts.fetch;
    const signal = opts.signal;
    let url = mediaUrl;
    let text = await fetchText(url, f, signal);

    if (isMaster(text)) {
      const v = parseMaster(text, url).variants.filter((x) => !x.audioOnly)[0];
      if (!v) throw new Error("Master playlist has no usable variants");
      url = v.url;
      opts = { ...opts, codecs: opts.codecs || v.codecs };
      text = await fetchText(url, f, signal);
    }

    const pl = parseMedia(text, url);
    if (!pl.segments.length) throw new Error("No segments found in playlist");
    return downloadSegments(pl.segments, opts);
  }

  /**
   * Download an already-parsed segment list ({ url, range, key, map, seq }) and build one file.
   * Shared by HLS and DASH. Same opts / return value as download().
   */
  async function downloadSegments(allSegs, opts) {
    const f = opts.fetch;
    const signal = opts.signal;
    let segs = allSegs;
    if (opts.limit) segs = segs.slice(0, opts.limit);

    for (const s of segs) {
      if (!s.key) continue;
      if (s.key.method !== "AES-128") {
        throw new Error(`Encrypted stream (${s.key.method}) is not supported`);
      }
      if (s.key.keyformat !== "identity" || !s.key.uri) {
        throw new Error("DRM-protected stream (non-identity key format) is not supported");
      }
    }

    async function getBytes(u, range) {
      let lastErr;
      for (let attempt = 0; attempt < 4; attempt++) {
        if (signal && signal.aborted) throw new Error("Cancelled");
        try {
          const headers = {};
          if (range) headers.Range = `bytes=${range.offset}-${range.offset + range.length - 1}`;
          const r = await f(u, { credentials: "include", headers, signal });
          if (!r.ok) throw new Error(`HTTP ${r.status} for ${u.split("?")[0].split("/").pop()}`);
          let b = new Uint8Array(await r.arrayBuffer());
          if (range && r.status === 200) b = b.subarray(range.offset, range.offset + range.length);
          return b;
        } catch (e) {
          lastErr = e;
          if ((signal && signal.aborted) || /^HTTP 4(0[0134]|10)/.test(e.message)) throw e;
          await sleep(400 * 2 ** attempt);
        }
      }
      throw lastErr;
    }

    const keyCache = new Map();
    const getKey = (uri) => {
      if (!keyCache.has(uri)) {
        keyCache.set(
          uri,
          getBytes(uri).then((raw) => {
            if (raw.length !== 16) throw new Error("Unexpected AES key length " + raw.length);
            return crypto.subtle.importKey("raw", raw, { name: "AES-CBC" }, false, ["decrypt"]);
          })
        );
      }
      return keyCache.get(uri);
    };

    async function fetchSegment(seg) {
      let b = await getBytes(seg.url, seg.range);
      if (seg.key) {
        const k = await getKey(seg.key.uri);
        const iv = seg.key.iv ? hexToBytes(seg.key.iv) : seqToIv(seg.seq);
        try {
          b = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-CBC", iv }, k, b));
        } catch {
          throw new Error("AES-128 decryption failed (wrong key or corrupt segment)");
        }
      }
      return b;
    }

    // Sliding window: fetch `concurrency` ahead, consume strictly in order.
    const concurrency = opts.concurrency || 6;
    const tasks = new Map();
    let started = 0;
    let bytes = 0;
    const fill = (consumed) => {
      while (started < segs.length && started < consumed + concurrency) {
        const p = fetchSegment(segs[started]);
        p.catch(() => {}); // surfaced when awaited in order
        tasks.set(started++, p);
      }
    };

    // Init segment (fMP4)
    const firstMap = segs[0].map;
    let initBytes = null;
    if (firstMap) initBytes = await getBytes(firstMap.url, firstMap.range);

    const out = []; // Blob parts (the browser may spill these to disk)
    let mode = null; // "fmp4" | "ts-transmux" | "ts-raw" | "aac" | "mp3"
    let tx = null;
    let rebase = null;
    let initWritten = false;
    const writeInit = (seg) => {
      if (!initWritten && seg.initSegment && seg.initSegment.byteLength) {
        out.push(new Blob([seg.initSegment]));
        initWritten = true;
      }
    };
    const hevcLike = /(hvc|hev|dvh|av01|vp0?9)/i.test(opts.codecs || "");

    for (let i = 0; i < segs.length; i++) {
      fill(i);
      const b = await tasks.get(i);
      tasks.delete(i);
      bytes += b.length;

      if (mode === null) {
        const fmt = initBytes ? (sniffFormat(initBytes) === "webm" ? "webm" : "fmp4") : sniffFormat(b);
        if (fmt === "fmp4") {
          mode = "fmp4";
          if (initBytes) initBytes = normalizeInit(initBytes);
          rebase = makeRebaser(initBytes);
          if (initBytes) out.push(new Blob([initBytes]));
        } else if (fmt === "aac" || fmt === "mp3" || fmt === "webm") {
          mode = fmt;
          if (fmt === "webm" && initBytes) out.push(new Blob([initBytes])); // DASH WebM: header + Tracks
        } else if (fmt === "ts" || fmt === "unknown") {
          if (hevcLike || !opts.muxjs) {
            mode = "ts-raw";
          } else {
            tx = new opts.muxjs.mp4.Transmuxer();
            tx.on("data", (s) => {
              writeInit(s);
              if (s.data && s.data.byteLength) out.push(new Blob([s.data]));
            });
            tx.push(b);
            tx.flush();
            if (out.length) {
              mode = "ts-transmux";
              if (opts.onProgress) opts.onProgress(i + 1, segs.length, bytes);
              continue;
            }
            // Transmuxer could not understand the stream (e.g. HEVC / AC-3): keep raw TS
            tx = null;
            mode = "ts-raw";
          }
        }
      }

      if (mode === "ts-transmux") {
        tx.push(b);
        tx.flush();
      } else if (mode === "fmp4") {
        out.push(new Blob([rebase(b)]));
      } else {
        out.push(new Blob([b]));
      }
      if (opts.onProgress) opts.onProgress(i + 1, segs.length, bytes);
    }

    if (mode === "ts-transmux" && !out.length) throw new Error("Transmuxer produced no MP4 data");

    const audio = opts.kind === "audio";
    const table = {
      fmp4: [audio ? "m4a" : "mp4", audio ? "audio/mp4" : "video/mp4"],
      "ts-transmux": [audio ? "m4a" : "mp4", audio ? "audio/mp4" : "video/mp4"],
      "ts-raw": ["ts", "video/mp2t"],
      aac: ["aac", "audio/aac"],
      mp3: ["mp3", "audio/mpeg"],
      webm: [audio ? "weba" : "webm", audio ? "audio/webm" : "video/webm"]
    };
    const [ext, mime] = table[mode];
    return { blob: new Blob(out, { type: mime }), ext, mime, mode, segments: segs.length };
  }

  /** Summarise a playlist text for the UI / probe. */
  function analyze(text, url) {
    if (isMaster(text)) {
      const m = parseMaster(text, url);
      return { type: "master", variants: m.variants };
    }
    const p = parseMedia(text, url);
    const keyed = p.segments.find((s) => s.key);
    return {
      type: "media",
      duration: p.duration,
      segmentCount: p.segments.length,
      live: !p.endList && p.playlistType !== "VOD",
      encrypted: keyed ? keyed.key.method : null,
      segmentUrls: p.segments.map((s) => s.url)
    };
  }

  return {
    parseAttrs,
    parseMaster,
    parseMedia,
    isMaster,
    isPlaylist,
    analyze,
    download,
    downloadSegments,
    fetchText,
    sniffFormat,
    hexToBytes,
    seqToIv,
    makeRebaser,
    normalizeInit
  };
});
