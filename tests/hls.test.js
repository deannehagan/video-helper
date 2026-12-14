// Run: node tests/hls.test.js   (needs ffmpeg/ffprobe on PATH; fixtures built by tests/make-fixtures.sh)
const http = require("http");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const crypto = require("crypto");
const { execFileSync } = require("child_process");
const assert = require("assert");

const FX = process.env.FX || "/home/claude/fx";
const HLS = require("../hls.js");

// load mux.js the way the offscreen document does (plain <script>)
const ctx = {}; ctx.window = ctx; ctx.globalThis = ctx; vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, "../mux.min.js"), "utf8"), ctx);
const muxjs = ctx.muxjs;

// --- build an extra fixture: AES-128 with IV derived from media-sequence (no IV attr)
const seqDir = path.join(FX, "aesseq");
fs.mkdirSync(seqDir, { recursive: true });
{
  const key = crypto.randomBytes(16);
  fs.writeFileSync(path.join(seqDir, "key.bin"), key);
  let pl = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:3\n#EXT-X-MEDIA-SEQUENCE:7\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\n";
  for (let i = 0; i < 4; i++) {
    const plain = fs.readFileSync(path.join(FX, "ts", `s${i}.ts`));
    const iv = Buffer.alloc(16); iv.writeUInt32BE(7 + i, 12);
    const c = crypto.createCipheriv("aes-128-cbc", key, iv);
    fs.writeFileSync(path.join(seqDir, `s${i}.ts`), Buffer.concat([c.update(plain), c.final()]));
    pl += `#EXTINF:3.0,\ns${i}.ts\n`;
  }
  fs.writeFileSync(path.join(seqDir, "index.m3u8"), pl + "#EXT-X-ENDLIST\n");
}

// --- tiny static server with Range support and request log (to assert Referer plumbing etc.)
const hits = [];
const server = http.createServer((req, res) => {
  const p = path.join(FX, decodeURIComponent(req.url.split("?")[0]));
  hits.push({ url: req.url, range: req.headers.range || null });
  if (!fs.existsSync(p)) { res.writeHead(404); return res.end(); }
  const buf = fs.readFileSync(p);
  const type = p.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : "application/octet-stream";
  const m = /bytes=(\d+)-(\d+)?/.exec(req.headers.range || "");
  if (m) {
    const s = +m[1], e = m[2] ? +m[2] : buf.length - 1;
    res.writeHead(206, { "content-type": type, "content-range": `bytes ${s}-${e}/${buf.length}` });
    return res.end(buf.subarray(s, e + 1));
  }
  res.writeHead(200, { "content-type": type });
  res.end(buf);
});

function probe(file) {
  const j = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", file]).toString());
  return j;
}
function decodeClean(file) {
  // full decode; any error text on stderr = corrupt output
  const r = require("child_process").spawnSync("ffmpeg", ["-v", "error", "-i", file, "-f", "null", "-"]);
  return r.stderr.toString().trim();
}

let passed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log("  PASS", name); }
  catch (e) { console.log("  FAIL", name, "\n      ", e.stack.split("\n").slice(0, 3).join("\n       ")); process.exitCode = 1; }
}

(async () => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const dlOpts = { fetch: (u, o) => fetch(u, o), muxjs };
  const save = async (name, res) => {
    const f = path.join("/tmp", `${name}.${res.ext}`);
    fs.writeFileSync(f, Buffer.from(await res.blob.arrayBuffer()));
    return f;
  };

  console.log("parser");
  await t("attrs: quoted values with commas", () => {
    const a = HLS.parseAttrs('BANDWIDTH=800000,CODECS="avc1.4d401f,mp4a.40.2",RESOLUTION=640x360');
    assert.equal(a.CODECS, "avc1.4d401f,mp4a.40.2"); assert.equal(a.RESOLUTION, "640x360");
  });
  await t("master: AVERAGE-BANDWIDTH listed first is not mistaken for BANDWIDTH", () => {
    const m = HLS.parseMaster('#EXTM3U\n#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=111,BANDWIDTH=999,RESOLUTION=1280x720\nhi.m3u8\n', "http://x/a/m.m3u8");
    assert.equal(m.variants[0].bandwidth, 999);
  });
  await t("master: sorted best-first, audio-only last, labels", () => {
    const m = HLS.parseMaster(`#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=200000,CODECS="mp4a.40.2"
a.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=640x360,FRAME-RATE=30
360.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1920x1080,FRAME-RATE=60
1080.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720
720.m3u8`, "http://x/m.m3u8");
    assert.deepEqual(m.variants.map((v) => v.label), ["1080p60", "720p", "360p", "Audio only"]);
  });
  await t("master: demuxed audio group resolves to default rendition", () => {
    const m = HLS.parseMaster(`#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="de",LANGUAGE="de",URI="de.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="en",LANGUAGE="en",DEFAULT=YES,URI="en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=900,RESOLUTION=1280x720,AUDIO="aud"
v.m3u8`, "http://x/dir/m.m3u8");
    assert.equal(m.variants[0].audioUrl, "http://x/dir/en.m3u8");
  });
  await t("media: byte-range without offset continues previous range", () => {
    const p = HLS.parseMedia("#EXTM3U\n#EXTINF:1,\n#EXT-X-BYTERANGE:100@0\na.ts\n#EXTINF:1,\n#EXT-X-BYTERANGE:50\na.ts\n", "http://x/p.m3u8");
    assert.deepEqual(p.segments[1].range, { offset: 100, length: 50 });
  });

  console.log("downloads (decoded with ffmpeg to prove the output is valid)");
  await t("plain TS -> MP4 (transmux)", async () => {
    const r = await HLS.download(`${base}/ts/index.m3u8`, dlOpts);
    assert.equal(r.mode, "ts-transmux"); assert.equal(r.ext, "mp4");
    const f = await save("ts", r); assert.equal(decodeClean(f), "");
    const j = probe(f);
    assert.ok(j.streams.some((s) => s.codec_type === "video") && j.streams.some((s) => s.codec_type === "audio"), "A/V present");
    assert.ok(Math.abs(parseFloat(j.format.duration) - 12) < 0.6, "duration " + j.format.duration);
  });
  await t("AES-128 with explicit IV", async () => {
    const r = await HLS.download(`${base}/aes/index.m3u8`, dlOpts);
    const f = await save("aes", r); assert.equal(decodeClean(f), "");
    assert.ok(Math.abs(parseFloat(probe(f).format.duration) - 12) < 0.6);
  });
  await t("AES-128 with IV derived from media sequence", async () => {
    const r = await HLS.download(`${base}/aesseq/index.m3u8`, dlOpts);
    const f = await save("aesseq", r); assert.equal(decodeClean(f), "");
    assert.ok(parseFloat(probe(f).format.duration) > 11);
  });
  await t("fMP4 (EXT-X-MAP)", async () => {
    const r = await HLS.download(`${base}/fmp4/index.m3u8`, dlOpts);
    assert.equal(r.mode, "fmp4");
    const f = await save("fmp4", r); assert.equal(decodeClean(f), "");
    assert.ok(Math.abs(parseFloat(probe(f).format.duration) - 12) < 0.6);
  });
  await t("EXT-X-BYTERANGE single-file TS (previous code downloaded the whole file N times)", async () => {
    hits.length = 0;
    const r = await HLS.download(`${base}/br/index.m3u8`, dlOpts);
    const f = await save("br", r); assert.equal(decodeClean(f), "");
    assert.ok(Math.abs(parseFloat(probe(f).format.duration) - 12) < 0.6);
    assert.ok(hits.filter((h) => h.url.includes("all.ts")).every((h) => h.range), "every request used Range");
  });
  await t("master URL passed in -> picks best video variant", async () => {
    fs.writeFileSync(path.join(FX, "master.m3u8"), "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100,RESOLUTION=320x180\nts/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=999,RESOLUTION=640x360\nfmp4/index.m3u8\n");
    const r = await HLS.download(`${base}/master.m3u8`, dlOpts);
    assert.equal(r.mode, "fmp4");
  });
  await t("progress callback is monotonic and reaches total", async () => {
    const seen = [];
    await HLS.download(`${base}/ts/index.m3u8`, { ...dlOpts, onProgress: (d, n) => seen.push([d, n]) });
    assert.deepEqual(seen.map((s) => s[0]), [1, 2, 3, 4]); assert.equal(seen[0][1], 4);
  });
  await t("limit option (used for thumbnails) fetches only first segment", async () => {
    hits.length = 0;
    const r = await HLS.download(`${base}/ts/index.m3u8`, { ...dlOpts, limit: 1 });
    assert.equal(hits.filter((h) => h.url.endsWith(".ts")).length, 1);
    const f = await save("limit", r); assert.equal(decodeClean(f), "");
  });
  await t("HEVC codecs hint -> raw .ts fallback instead of broken MP4", async () => {
    const r = await HLS.download(`${base}/ts/index.m3u8`, { ...dlOpts, codecs: "hvc1.1.6.L93.B0,mp4a.40.2" });
    assert.equal(r.ext, "ts");
    const f = await save("raw", r); assert.equal(decodeClean(f), "");
  });
  await t("SAMPLE-AES is rejected with a clear message", async () => {
    fs.mkdirSync(path.join(FX, "sa"), { recursive: true });
    fs.writeFileSync(path.join(FX, "sa/index.m3u8"), '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="k"\n#EXTINF:1,\ns.ts\n#EXT-X-ENDLIST\n');
    await assert.rejects(() => HLS.download(`${base}/sa/index.m3u8`, dlOpts), /SAMPLE-AES.*not supported/);
  });
  await t("HTTP 404 on a segment fails fast with a readable error", async () => {
    fs.mkdirSync(path.join(FX, "bad"), { recursive: true });
    fs.writeFileSync(path.join(FX, "bad/index.m3u8"), "#EXTM3U\n#EXTINF:1,\nmissing.ts\n#EXT-X-ENDLIST\n");
    await assert.rejects(() => HLS.download(`${base}/bad/index.m3u8`, dlOpts), /HTTP 404/);
  });
  await t("abort signal cancels", async () => {
    const ac = new AbortController(); ac.abort();
    await assert.rejects(() => HLS.download(`${base}/ts/index.m3u8`, { ...dlOpts, signal: ac.signal }));
  });


  console.log("timeline offsets (a 48 s clip must not become a 13-hour file)");
  // fixture A: offset carried by an empty edit in the init segment (ffmpeg -output_ts_offset)  -> FX/off/fmp4
  // fixture B: offset carried by fragment tfdt values (typical live-origin CMAF)
  const tdir = path.join(FX, "off", "tfdt"); fs.mkdirSync(tdir, { recursive: true });
  fs.copyFileSync(path.join(FX, "fmp4/init.mp4"), path.join(tdir, "init.mp4"));
  for (let i = 0; i < 4; i++) {
    const b = Buffer.from(fs.readFileSync(path.join(FX, "fmp4", `s${i}.m4s`))); let k = 0, at = -1;
    while ((at = b.indexOf("tfdt", at + 1, "latin1")) >= 0) { const o = at + 8; b.writeUInt32BE(b.readUInt32BE(o) + 47673 * (k++ % 2 === 0 ? 12800 : 44100), o); }
    fs.writeFileSync(path.join(tdir, `s${i}.m4s`), b);
  }
  fs.writeFileSync(path.join(tdir, "index.m3u8"), fs.readFileSync(path.join(FX, "fmp4/index.m3u8"), "utf8"));
  for (const [name, dir] of [["init-edit-list offset", "off/fmp4"], ["fragment tfdt offset", "off/tfdt"], ["TS with PTS offset", "off/ts"]]) {
    await t(`${name}: output starts at 0 with the true duration`, async () => {
      const r = await HLS.download(`${base}/${dir}/index.m3u8`, dlOpts);
      const f = await save("off_" + dir.replace("/", "_"), r); assert.equal(decodeClean(f), "");
      const j = probe(f);
      assert.ok(parseFloat(j.format.start_time) < 0.1, "start_time " + j.format.start_time);
      assert.ok(Math.abs(parseFloat(j.format.duration) - 12) < 0.6, "duration " + j.format.duration);
      for (const st of j.streams) assert.ok(parseFloat(st.start_time) < 0.1, st.codec_type + " start " + st.start_time);
    });
  }

  server.close();
  console.log(`\n${passed} passed${process.exitCode ? ", with FAILURES" : ""}`);
})();
