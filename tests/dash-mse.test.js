// node tests/dash-mse.test.js  — no external tools needed
const fs = require("fs"), path = require("path"), vm = require("vm"), assert = require("assert");
const DASH = require("../dash.js");
const HLS = require("../hls.js");

let passed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log("  PASS", name); }
  catch (e) { console.log("  FAIL", name, "\n     ", (e.stack || e).toString().split("\n").slice(0, 5).join("\n      ")); process.exitCode = 1; }
}

const MPD_TEMPLATE = `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT0H0M20.0S" minBufferTime="PT2S">
  <BaseURL>https://cdn.example/v/</BaseURL>
  <Period id="0">
    <AdaptationSet mimeType="video/mp4" segmentAlignment="true">
      <SegmentTemplate timescale="1000" duration="4000" startNumber="1" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/seg-$Number%05d$.m4s"/>
      <Representation id="v360" bandwidth="800000" width="640" height="360" codecs="avc1.4d401e"/>
      <Representation id="v1080" bandwidth="5000000" width="1920" height="1080" codecs="avc1.640028" frameRate="60"/>
      <Representation id="v720" bandwidth="2500000" width="1280" height="720" codecs="avc1.64001f"/>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" lang="en">
      <Role schemeIdUri="urn:mpeg:dash:role:2011" value="main"/>
      <SegmentTemplate timescale="48000" initialization="a/$Bandwidth$/init.mp4" media="a/$Bandwidth$/$Time$.m4s">
        <SegmentTimeline><S t="0" d="192000" r="3"/><S d="96000"/></SegmentTimeline>
      </SegmentTemplate>
      <Representation id="a128" bandwidth="128000" codecs="mp4a.40.2"/>
    </AdaptationSet>
  </Period>
</MPD>`;

const MPD_LIST = `<MPD type="static" mediaPresentationDuration="PT9S">
  <Period>
    <AdaptationSet contentType="video">
      <Representation id="1" bandwidth="1000" height="480" width="854" mimeType="video/webm" codecs="vp9">
        <BaseURL>video/</BaseURL>
        <SegmentList timescale="1" duration="3">
          <Initialization sourceURL="file.webm" range="0-499"/>
          <SegmentURL media="file.webm" mediaRange="500-999"/>
          <SegmentURL media="file.webm" mediaRange="1000-1499"/>
        </SegmentList>
      </Representation>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/webm"><Representation id="2" bandwidth="64000" codecs="opus"><BaseURL>audio.webm</BaseURL><SegmentBase indexRange="100-200"/></Representation></AdaptationSet>
    <AdaptationSet mimeType="audio/mp4"><Representation id="3" bandwidth="96000" codecs="mp4a.40.2"><BaseURL>audio.m4a</BaseURL></Representation></AdaptationSet>
  </Period>
</MPD>`;

const MPD_DRM = `<MPD type="static" mediaPresentationDuration="PT10S"><Period><AdaptationSet mimeType="video/mp4">
  <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/>
  <Representation id="v" bandwidth="1" height="720"><BaseURL>v.mp4</BaseURL></Representation></AdaptationSet></Period></MPD>`;

(async () => {
  console.log("dash.js");
  await t("SegmentTemplate $Number%05d$: reps sorted best-first, labels, URLs, segment count from duration", () => {
    const m = DASH.parse(MPD_TEMPLATE, "https://site.example/manifest.mpd");
    assert.equal(m.live, false);
    assert.equal(m.duration, 20);
    assert.deepEqual(m.video.map((r) => r.label), ["1080p60", "720p", "360p"]);
    const v = m.video[0];
    assert.equal(v.map.url, "https://cdn.example/v/v1080/init.mp4");
    assert.equal(v.segments.length, 5);
    assert.equal(v.segments[0].url, "https://cdn.example/v/v1080/seg-00001.m4s");
    assert.equal(v.segments[4].url, "https://cdn.example/v/v1080/seg-00005.m4s");
    assert.equal(v.segments[0].map, v.map, "every segment carries its init (hls.js contract)");
  });
  await t("SegmentTimeline $Time$ with repeats, $Bandwidth$, audio role + lang", () => {
    const m = DASH.parse(MPD_TEMPLATE, "https://site.example/manifest.mpd");
    const a = m.audio[0];
    assert.equal(a.label, "en 128 kbps");
    assert.deepEqual(a.segments.map((s) => s.url.split("/").pop()), ["0.m4s", "192000.m4s", "384000.m4s", "576000.m4s", "768000.m4s"]);
    assert.equal(a.map.url, "https://cdn.example/v/a/128000/init.mp4");
    assert.equal(DASH.pickAudio(m, m.video[0]), a);
  });
  await t("SegmentList with byte ranges; SegmentBase/BaseURL-only reps become single-file downloads", () => {
    const m = DASH.parse(MPD_LIST, "https://h.example/x/manifest.mpd");
    const v = m.video[0];
    assert.equal(v.map.url, "https://h.example/x/video/file.webm");
    assert.deepEqual(v.map.range, { offset: 0, length: 500 });
    assert.deepEqual(v.segments.map((s) => s.range), [{ offset: 500, length: 500 }, { offset: 1000, length: 500 }]);
    assert.equal(m.audio.length, 2);
    assert.ok(m.audio.every((a) => a.single && a.segments.length === 1));
    assert.equal(DASH.pickAudio(m, v).id, "2", "webm video prefers webm audio");
    assert.equal(m.audio[0].id, "3", "MP4-friendly audio ranks first by default");
  });
  await t("DRM-protected representations are refused and flagged", () => {
    const m = DASH.parse(MPD_DRM, "https://h.example/m.mpd");
    assert.equal(m.drm, true);
    assert.equal(m.video.length, 0);
  });
  await t("multi-period: the longest period is used; S@r=-1 fills to the period end", () => {
    const mpd = `<MPD type="static" mediaPresentationDuration="PT40S">
      <Period id="ad" duration="PT10S"><AdaptationSet mimeType="video/mp4"><Representation id="ad" bandwidth="1" height="360"><BaseURL>ad.mp4</BaseURL></Representation></AdaptationSet></Period>
      <Period id="main" start="PT10S"><AdaptationSet mimeType="video/mp4">
        <SegmentTemplate timescale="10" media="m/$Number$.m4s" initialization="m/i.mp4"><SegmentTimeline><S t="0" d="50" r="-1"/></SegmentTimeline></SegmentTemplate>
        <Representation id="main" bandwidth="2" height="720"/></AdaptationSet></Period></MPD>`;
    const m = DASH.parse(mpd, "https://h.example/m.mpd");
    assert.equal(m.periods, 2);
    assert.equal(m.video[0].id, "main");
    assert.equal(m.video[0].segments.length, 6, "30 s / 5 s");
  });
  await t("XML details: namespaces, entities, comments, ISO durations", () => {
    const x = DASH.parseXml(`<a:MPD xmlns:a="x"><!-- c --><BaseURL>https://e.x/?a=1&amp;b=2</BaseURL></a:MPD>`);
    assert.equal(x.children[0].name, "MPD");
    assert.equal(x.children[0].children[0].text, "https://e.x/?a=1&b=2");
    assert.equal(DASH.parseDuration("PT1H2M3.5S"), 3723.5);
    assert.equal(DASH.parseDuration("P1DT1S"), 86401);
    assert.equal(DASH.fillTemplate("$$x$Number%03d$", { Number: 7 }), "$x007");
  });

  console.log("hls.js shared segment downloader");
  await t("downloadSegments() fetches byte ranges in order and recognises WebM", async () => {
    const body = new Uint8Array(1500);
    body.set([0x1a, 0x45, 0xdf, 0xa3], 0); // EBML header at the init range
    for (let i = 500; i < 1500; i++) body[i] = i & 255;
    const calls = [];
    const fake = async (u, o) => {
      const m = /bytes=(\d+)-(\d+)/.exec((o.headers || {}).Range || "");
      calls.push(m ? `${m[1]}-${m[2]}` : "all");
      const part = m ? body.subarray(+m[1], +m[2] + 1) : body;
      return { ok: true, status: m ? 206 : 200, arrayBuffer: async () => part.slice().buffer };
    };
    const v = DASH.parse(MPD_LIST, "https://h.example/x/manifest.mpd").video[0];
    const res = await HLS.downloadSegments(v.segments, { fetch: fake });
    assert.equal(res.ext, "webm");
    assert.deepEqual(calls, ["0-499", "500-999", "1000-1499"]);
    assert.equal(res.blob.size, 1500);
  });

  console.log("mse-hook.js (captured MediaSource streams)");
  // fMP4 helpers
  const box = (type, ...payload) => {
    const body = Buffer.concat(payload.map((p) => Buffer.from(p)));
    const h = Buffer.alloc(8); h.writeUInt32BE(8 + body.length); h.write(type, 4, "latin1");
    return Buffer.concat([h, body]);
  };
  const tfdt = (t) => { const b = Buffer.alloc(8); b.writeUInt32BE(0); b.writeUInt32BE(t, 4); return box("tfdt", b); };
  const frag = (t, fill) => Buffer.concat([box("moof", box("mfhd", Buffer.alloc(8)), box("traf", box("tfhd", Buffer.alloc(8)), tfdt(t))), box("mdat", Buffer.alloc(300000, fill))]);
  const init = (tag) => Buffer.concat([box("ftyp", Buffer.from("isom0000")), box("moov", Buffer.from(tag))]);

  function loadHook() {
    const out = [];
    class SourceBuffer { appendBuffer(d) { (this.got = this.got || []).push(d); } }
    class MediaSource { addSourceBuffer() { return new SourceBuffer(); } get duration() { return 42; } }
    const listeners = [];
    const win = {
      MediaSource, SourceBuffer, Blob, ArrayBuffer, Uint8Array,
      URL: { createObjectURL: () => "blob:x/1" },
      document: { querySelectorAll: () => [], querySelector: () => null, createElement: () => ({}) },
      addEventListener: (_t, f) => listeners.push(f),
      // inside a vm context `window` is the context's global proxy, not `win`: use that as the source
      postMessage: (m) => { if (m.__vdhMse === "toContent") out.push(m); else listeners.forEach((f) => f({ source: self, data: m })); },
      setTimeout: (f) => setTimeout(f, 5), isFinite, Math, String, Map, WeakMap, Number, Array, Object
    };
    win.window = win;
    const ctx = vm.createContext(win);
    const self = vm.runInContext("window", ctx);
    vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "mse-hook.js"), "utf8"), ctx);
    return { win, out, MediaSource, ask: (msg) => win.postMessage({ __vdhMse: "toPage", ...msg }) };
  }
  const tick = () => new Promise((r) => setTimeout(r, 30));
  const blobBytes = async (b) => Buffer.from(await b.arrayBuffer());

  await t("records appends, drops re-appended fragments after a seek, exports in timeline order", async () => {
    const h = loadHook();
    const ms = new h.MediaSource();
    h.win.URL.createObjectURL(ms);
    const vsb = ms.addSourceBuffer('video/mp4; codecs="avc1.64001f"');
    const asb = ms.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
    vsb.appendBuffer(init("V1"));
    vsb.appendBuffer(frag(0, 1));
    vsb.appendBuffer(frag(2000, 3)); // user seeked forward
    vsb.appendBuffer(init("V1"));     // player re-sends the same init
    vsb.appendBuffer(frag(1000, 2)); // ...and fills the gap
    vsb.appendBuffer(frag(2000, 3)); // duplicate: must be dropped
    asb.appendBuffer(init("A1"));
    asb.appendBuffer(new Uint8Array(frag(0, 9)));
    await tick();
    const sum = h.out.filter((m) => m.type === "summary").pop();
    assert.ok(sum, "summary posted");
    assert.equal(sum.streams.length, 1);
    assert.deepEqual(sum.streams[0].tracks.map((x) => x.role), ["video", "audio"]);
    assert.equal(sum.streams[0].duration, 42);

    h.ask({ type: "export", id: sum.streams[0].id, req: 1 });
    const ex = h.out.find((m) => m.type === "exported");
    assert.ok(!ex.error, ex.error);
    const v = ex.files.find((f) => f.role === "video");
    assert.equal(v.ext, "mp4");
    const bytes = await blobBytes(v.blob);
    const expected = Buffer.concat([init("V1"), frag(0, 1), frag(1000, 2), frag(2000, 3)]);
    assert.equal(bytes.length, expected.length, "3 unique fragments + 1 init");
    assert.ok(bytes.equals(expected), "ordered by tfdt");
    assert.equal(ex.files.find((f) => f.role === "audio").blob.size, init("A1").length + frag(0, 9).length);
  });

  await t("quality switch (new init) starts a new part; the larger part is exported", async () => {
    const h = loadHook();
    const ms = new h.MediaSource();
    const sb = ms.addSourceBuffer("video/mp4");
    sb.appendBuffer(init("LO"));
    sb.appendBuffer(frag(0, 1));
    sb.appendBuffer(Buffer.concat([init("HI"), frag(1000, 2)])); // init + first fragment in one append
    sb.appendBuffer(frag(2000, 2));
    await tick();
    h.ask({ type: "export", id: 1, req: 7 });
    const ex = h.out.find((m) => m.type === "exported");
    const f = ex.files[0];
    assert.equal(f.partsDropped, 1);
    const bytes = await blobBytes(f.blob);
    assert.ok(bytes.equals(Buffer.concat([init("HI"), frag(1000, 2), frag(2000, 2)])));
  });

  await t("WebM clusters are keyed by their Timecode", async () => {
    const h = loadHook();
    const ms = new h.MediaSource();
    const sb = ms.addSourceBuffer('video/webm; codecs="vp9"');
    const ebml = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x80 | 4, 1, 2, 3, 4]);
    const cluster = (tc, fill) => Buffer.concat([Buffer.from([0x1f, 0x43, 0xb6, 0x75, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]), Buffer.from([0xe7, 0x82, tc >> 8, tc & 255]), Buffer.alloc(300000, fill)]);
    sb.appendBuffer(ebml);
    sb.appendBuffer(cluster(5000, 2));
    sb.appendBuffer(cluster(0, 1));
    sb.appendBuffer(cluster(5000, 2));
    await tick();
    h.ask({ type: "export", id: 1, req: 3 });
    const f = h.out.find((m) => m.type === "exported").files[0];
    assert.equal(f.ext, "webm");
    assert.ok((await blobBytes(f.blob)).equals(Buffer.concat([ebml, cluster(0, 1), cluster(5000, 2)])));
  });

  await t("the player still receives every append (hook is transparent), unknown id gives a clear error", async () => {
    const h = loadHook();
    const ms = new h.MediaSource();
    const sb = ms.addSourceBuffer("video/mp4");
    const chunks = [init("X"), frag(0, 1), new Uint8Array([1, 2, 3])];
    for (const c of chunks) sb.appendBuffer(c);
    assert.equal(sb.got.length, 3);
    assert.ok(chunks.every((c, i) => sb.got[i] === c), "same objects forwarded to the real SourceBuffer");
    h.ask({ type: "export", id: 99, req: 5 });
    assert.match(h.out.find((m) => m.type === "exported").error, /gone/);
  });

  console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
})();
