/* MPEG-DASH (.mpd) support: manifest parsing -> per-representation segment lists.
 * Pure logic (own tiny XML reader, no DOMParser) so it runs in the service worker, offscreen and Node.
 * Handles SegmentTemplate ($Number$ / $Time$ + SegmentTimeline), SegmentList and SegmentBase / plain
 * BaseURL files, nested BaseURLs, multi-period VOD (longest period is used). DRM (ContentProtection)
 * is detected and refused. Segments come out in the same shape hls.js uses: { url, range, map }. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.DASH = api;
})(typeof self !== "undefined" ? self : globalThis, function () {
  "use strict";

  // ------------------------------------------------------------------ minimal XML
  const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  const unescape = (s) =>
    s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) =>
      e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : +e.slice(1)) : ENT[e] ?? m
    );

  function parseXml(text) {
    const rootNode = { name: "#root", attrs: {}, children: [], text: "" };
    const stack = [rootNode];
    const re = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<\/\s*([^\s>]+)\s*>|<([^\s/>]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/gi;
    let m;
    while ((m = re.exec(text))) {
      const top = stack[stack.length - 1];
      if (m[1] != null) top.text += m[1];
      else if (m[2]) {
        const name = m[2].replace(/^.*:/, "");
        for (let i = stack.length - 1; i > 0; i--) {
          if (stack[i].name === name) {
            stack.length = i;
            break;
          }
        }
      } else if (m[3]) {
        const attrs = {};
        const ar = /([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
        let a;
        while ((a = ar.exec(m[4] || ""))) attrs[a[1].replace(/^.*:/, "")] = unescape(a[3] ?? a[4] ?? "");
        const node = { name: m[3].replace(/^.*:/, ""), attrs, children: [], text: "" };
        top.children.push(node);
        if (!m[5]) stack.push(node);
      } else if (m[6]) top.text += unescape(m[6]);
    }
    return rootNode;
  }
  const kids = (n, name) => (n ? n.children.filter((c) => c.name === name) : []);
  const kid = (n, name) => kids(n, name)[0] || null;

  // ------------------------------------------------------------------ helpers
  /** ISO-8601 duration (PT1H2M3.5S, P1DT2H) -> seconds */
  function parseDuration(s) {
    const m = /^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(
      String(s || "").trim()
    );
    if (!m) return 0;
    const n = (i) => parseFloat(m[i] || 0);
    return n(1) * 31536000 + n(2) * 2592000 + n(3) * 86400 + n(4) * 3600 + n(5) * 60 + n(6);
  }

  const resolveUrl = (u, base) => new URL(u, base).href;

  function baseOf(node, base) {
    const b = kid(node, "BaseURL");
    return b && b.text.trim() ? resolveUrl(b.text.trim(), base) : base;
  }

  function parseRange(s) {
    const m = /^(\d+)-(\d+)$/.exec(String(s || "").trim());
    return m ? { offset: +m[1], length: +m[2] - +m[1] + 1 } : null;
  }

  /** $Number%05d$, $Time$, $RepresentationID$, $Bandwidth$, $$ */
  function fillTemplate(tpl, vars) {
    return tpl.replace(/\$(\w*)(?:%0(\d+)d)?\$/g, (all, name, width) => {
      if (name === "") return "$";
      const v = vars[name];
      if (v === undefined) return all;
      const s = String(v);
      return width ? s.padStart(+width, "0") : s;
    });
  }

  /** Inherit SegmentTemplate/List/Base attributes + children from Period -> AdaptationSet -> Representation. */
  function mergedSeg(name, ...levels) {
    let out = null;
    for (const lvl of levels) {
      const n = kid(lvl, name);
      if (!n) continue;
      out = out
        ? { name, attrs: { ...out.attrs, ...n.attrs }, children: n.children.length ? n.children : out.children, text: "" }
        : n;
    }
    return out;
  }

  // ------------------------------------------------------------------ segment lists
  function segmentsFromTemplate(t, rep, base, periodDur) {
    const a = t.attrs;
    const timescale = +a.timescale || 1;
    const startNumber = a.startNumber != null ? +a.startNumber : 1;
    const pto = +a.presentationTimeOffset || 0;
    const vars = { RepresentationID: rep.id, Bandwidth: rep.bandwidth };
    const map = a.initialization ? { url: resolveUrl(fillTemplate(a.initialization, vars), base), range: null } : null;
    const media = a.media;
    if (!media) return { map, segments: [] };
    const segments = [];
    const tl = kid(t, "SegmentTimeline");
    if (tl) {
      let time = 0;
      let num = startNumber;
      const ss = kids(tl, "S");
      ss.forEach((s, i) => {
        if (s.attrs.t != null) time = +s.attrs.t;
        const d = +s.attrs.d;
        let r = s.attrs.r != null ? +s.attrs.r : 0;
        if (r < 0) {
          // repeat until the next S@t, or the end of the period
          const next = ss[i + 1];
          const until = next && next.attrs.t != null ? +next.attrs.t : pto + periodDur * timescale;
          r = Math.max(0, Math.ceil((until - time) / d) - 1);
        }
        for (let k = 0; k <= r; k++) {
          segments.push({
            url: resolveUrl(fillTemplate(media, { ...vars, Number: num, Time: time }), base),
            duration: d / timescale,
            range: null,
            map
          });
          time += d;
          num++;
        }
      });
    } else {
      const d = +a.duration;
      if (!d) return { map, segments: [] };
      const count = Math.max(1, Math.ceil((periodDur * timescale) / d - 1e-6));
      for (let i = 0; i < count; i++) {
        segments.push({
          url: resolveUrl(fillTemplate(media, { ...vars, Number: startNumber + i, Time: pto + i * d }), base),
          duration: d / timescale,
          range: null,
          map
        });
      }
    }
    return { map, segments };
  }

  function segmentsFromList(l, base) {
    const ts = +l.attrs.timescale || 1;
    const d = +l.attrs.duration || 0;
    const init = kid(l, "Initialization");
    const map = init
      ? { url: resolveUrl(init.attrs.sourceURL || "", base), range: parseRange(init.attrs.range) }
      : null;
    const segments = kids(l, "SegmentURL").map((s) => ({
      url: resolveUrl(s.attrs.media || "", base),
      range: parseRange(s.attrs.mediaRange),
      duration: d / ts,
      map
    }));
    return { map, segments };
  }

  // ------------------------------------------------------------------ manifest
  const VIDEO_CODEC = /^(avc|hvc|hev|dvh|av01|vp0?[89])/i;
  const AUDIO_CODEC = /^(mp4a|ac-3|ec-3|opus|vorbis|flac|mp3|dtsc)/i;

  function kindOf(as, rep) {
    const mime = rep.attrs.mimeType || as.attrs.mimeType || "";
    const ct = as.attrs.contentType || "";
    const codecs = rep.attrs.codecs || as.attrs.codecs || "";
    if (/^video/.test(mime) || ct === "video" || VIDEO_CODEC.test(codecs)) return "video";
    if (/^audio/.test(mime) || ct === "audio" || AUDIO_CODEC.test(codecs)) return "audio";
    return "other";
  }

  /**
   * Parse a manifest. Returns { live, duration, drm, video: [rep], audio: [rep] } with reps sorted best-first.
   * Each rep: { id, kind, width, height, bandwidth, codecs, mime, label, lang, map, segments, single }
   */
  function parse(text, url) {
    const doc = parseXml(text);
    const mpd = kid(doc, "MPD");
    if (!mpd) throw new Error("Not a DASH manifest");
    const live = mpd.attrs.type === "dynamic";
    const total = parseDuration(mpd.attrs.mediaPresentationDuration);
    const mpdBase = baseOf(mpd, url);

    // longest period (multi-period VOD usually = ads + main content)
    const periods = kids(mpd, "Period").map((p, i, all) => {
      let dur = parseDuration(p.attrs.duration);
      if (!dur) {
        const start = parseDuration(p.attrs.start);
        const next = all[i + 1] && parseDuration(all[i + 1].attrs.start);
        dur = next ? next - start : Math.max(0, total - start);
      }
      return { p, dur: dur || total };
    });
    if (!periods.length) throw new Error("Manifest has no periods");
    const { p: period, dur: periodDur } = periods.reduce((a, b) => (b.dur > a.dur ? b : a));
    const pBase = baseOf(period, mpdBase);

    let drm = false;
    const video = [];
    const audio = [];
    for (const as of kids(period, "AdaptationSet")) {
      const asBase = baseOf(as, pBase);
      const asDrm = kids(as, "ContentProtection").length > 0;
      for (const rep of kids(as, "Representation")) {
        const kind = kindOf(as, rep);
        if (kind === "other") continue;
        if (asDrm || kids(rep, "ContentProtection").length) {
          drm = true;
          continue;
        }
        const rBase = baseOf(rep, asBase);
        const r = {
          id: rep.attrs.id || "",
          kind,
          width: +(rep.attrs.width || as.attrs.width || 0),
          height: +(rep.attrs.height || as.attrs.height || 0),
          bandwidth: +(rep.attrs.bandwidth || 0),
          codecs: rep.attrs.codecs || as.attrs.codecs || "",
          mime: rep.attrs.mimeType || as.attrs.mimeType || "",
          lang: as.attrs.lang || "",
          fps: parseFloat((rep.attrs.frameRate || as.attrs.frameRate || "0").split("/")[0]) || 0,
          role: (kid(as, "Role") || { attrs: {} }).attrs.value || "",
          map: null,
          segments: [],
          single: false
        };
        const tpl = mergedSeg("SegmentTemplate", period, as, rep);
        const list = mergedSeg("SegmentList", period, as, rep);
        let res = null;
        if (tpl) res = segmentsFromTemplate(tpl, { id: r.id, bandwidth: r.bandwidth }, rBase, periodDur);
        else if (list) res = segmentsFromList(list, rBase);
        if (res && res.segments.length) {
          r.map = res.map;
          r.segments = res.segments;
        } else {
          // SegmentBase / plain BaseURL: the representation is one self-contained file
          r.single = true;
          r.segments = [{ url: rBase, range: null, duration: periodDur, map: null }];
        }
        r.label =
          kind === "audio"
            ? [r.lang, r.bandwidth ? Math.round(r.bandwidth / 1000) + " kbps" : ""].filter(Boolean).join(" ") || "Audio"
            : r.height
              ? `${r.height}p${r.fps > 30 ? Math.round(r.fps) : ""}`
              : r.bandwidth
                ? Math.round(r.bandwidth / 1000) + " kbps"
                : "Video";
        (kind === "video" ? video : audio).push(r);
      }
    }
    video.sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
    // audio: prefer main/default role, then MP4-friendly codecs, then bitrate
    const aScore = (r) => (r.role === "main" ? 4 : 0) + (/^mp4a|ac-3|ec-3/i.test(r.codecs) ? 2 : 0) + (/^opus/i.test(r.codecs) ? 1 : 0);
    audio.sort((a, b) => aScore(b) - aScore(a) || b.bandwidth - a.bandwidth);
    return { live, duration: periodDur || total, drm, video, audio, periods: periods.length };
  }

  /** Pick the audio rep that best fits a video rep (same container family when possible). */
  function pickAudio(manifest, videoRep) {
    if (!manifest.audio.length) return null;
    const webm = /webm/.test((videoRep && videoRep.mime) || "");
    return manifest.audio.find((a) => /webm/.test(a.mime) === webm) || manifest.audio[0];
  }

  return { parse, parseXml, parseDuration, fillTemplate, pickAudio };
});
