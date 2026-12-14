/* Minimal MP4 box reader: pulls duration + frame size out of a `moov` box.
 * Used when a progressive MP4 keeps its index at the END of the file (not "faststart"),
 * in which case the head of the file can't be decoded for a thumbnail but the size can still be read. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.MP4Util = api;
})(typeof self !== "undefined" ? self : globalThis, function () {
  "use strict";
  const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
  const u64 = (b, o) => u32(b, o) * 4294967296 + u32(b, o + 4);
  const tag = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

  function* boxes(b, start, end) {
    let o = start;
    while (o + 8 <= end) {
      let size = u32(b, o);
      const type = tag(b, o + 4);
      let hdr = 8;
      if (size === 1) { size = u64(b, o + 8); hdr = 16; }
      else if (size === 0) size = end - o;
      if (size < hdr || o + size > end) return;
      yield { type, start: o + hdr, end: o + size };
      o += size;
    }
  }

  function parseMoov(b, start, end) {
    const out = { duration: 0, width: 0, height: 0 };
    for (const bx of boxes(b, start, end)) {
      if (bx.type === "mvhd") {
        const v = b[bx.start];
        const ts = v === 1 ? u32(b, bx.start + 20) : u32(b, bx.start + 12);
        const dur = v === 1 ? u64(b, bx.start + 24) : u32(b, bx.start + 16);
        if (ts) out.duration = dur / ts;
      } else if (bx.type === "trak") {
        for (const t of boxes(b, bx.start, bx.end)) {
          if (t.type !== "tkhd" || out.width) continue;
          const o = t.start + (b[t.start] === 1 ? 88 : 76);
          const w = u32(b, o) >>> 16, h = u32(b, o + 4) >>> 16;
          if (w && h) { out.width = w; out.height = h; }
        }
      }
    }
    return out;
  }

  /** Search a buffer (e.g. the last 2 MB of a file) for a complete moov box. Returns {duration,width,height} or null. */
  function findMoov(b) {
    for (let i = 4; i + 4 <= b.length; i++) {
      if (b[i] !== 0x6d || tag(b, i) !== "moov") continue;
      let start = i - 4;
      let size = u32(b, start);
      let hdr = 8;
      if (size === 1) { size = u64(b, i + 4); hdr = 16; }
      if (size < hdr + 8 || start + size > b.length) continue;
      const info = parseMoov(b, start + hdr, start + size);
      if (info.duration || info.width) return info;
    }
    return null;
  }

  return { findMoov, parseMoov };
});
