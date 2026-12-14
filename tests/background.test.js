// Runs the REAL background.js against a fake chrome.* and real HLS/MP4 fixtures served over HTTP.
// node tests/background.test.js
const http = require("http"), fs = require("fs"), path = require("path"), vm = require("vm"), assert = require("assert");
const { spawnSync } = require("child_process");
const ROOT = path.join(__dirname, "..");
const SITE = process.env.SITE || "/home/claude/fx/site";

// ---------------------------------------------------------------- static server
const server = http.createServer((req, res) => {
  const p = path.join(SITE, decodeURIComponent(req.url.split("?")[0]));
  if (!fs.existsSync(p)) { res.writeHead(404); return res.end(); }
  const buf = fs.readFileSync(p);
  const type = p.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : p.endsWith(".mp4") ? "video/mp4" : "video/mp2t";
  const m = /bytes=(\d+)-(\d+)?/.exec(req.headers.range || "");
  if (m) { const s = +m[1], e = m[2] ? Math.min(+m[2], buf.length - 1) : buf.length - 1;
    res.writeHead(206, { "content-type": type, "content-range": `bytes ${s}-${e}/${buf.length}` }); return res.end(buf.subarray(s, e + 1)); }
  res.writeHead(200, { "content-type": type, "content-length": buf.length }); res.end(buf);
});

// ---------------------------------------------------------------- fake chrome
const evt = () => { const l = []; return { addListener: (f) => l.push(f), fire: (...a) => Promise.all(l.map((f) => f(...a))), _l: l }; };
const store = () => { let d = {}; return {
  async get(k) { if (k == null) return { ...d }; const ks = Array.isArray(k) ? k : [k]; const o = {}; for (const x of ks) if (x in d) o[x] = JSON.parse(JSON.stringify(d[x])); return o; },
  async set(o) { for (const [k, v] of Object.entries(o)) d[k] = JSON.parse(JSON.stringify(v)); },
  async remove(k) { for (const x of [].concat(k)) delete d[x]; }, _d: () => d }; };

const log = { rules: [], downloads: [], offscreenCalls: [], badge: {} };
let rulesNow = new Map();
let offscreenOpen = false;
let instantDownloads = false;            // fire "complete" before download() resolves
const savedBlobs = new Map();
let nextDl = 1;
const chrome = {
  storage: { local: store(), session: store() },
  webRequest: { onHeadersReceived: evt() },
  tabs: { onRemoved: evt(), async get(id) { return { id, title: "My: Cool/Video?", url: "https://site.example/watch?v=1" }; } },
  action: { async setBadgeText({ tabId, text }) { log.badge[tabId] = text; }, async setBadgeBackgroundColor() {} },
  scripting: { async executeScript() { return []; } },
  runtime: {
    onMessage: evt(), onInstalled: evt(), onStartup: evt(),
    async getContexts() { return offscreenOpen ? [{}] : []; },
    async sendMessage(msg) {
      if (msg.target === "offscreen") return fakeOffscreen(msg);
      return undefined; // popup broadcasts (stateChanged) have no receiver
    }
  },
  offscreen: { async createDocument() { offscreenOpen = true; }, async closeDocument() { offscreenOpen = false; } },
  declarativeNetRequest: {
    async updateSessionRules({ addRules = [], removeRuleIds = [] }) {
      for (const r of addRules) { assert.ok(!rulesNow.has(r.id), "duplicate rule id"); rulesNow.set(r.id, r); log.rules.push(r); }
      for (const id of removeRuleIds) rulesNow.delete(id);
    },
    async getSessionRules() { return [...rulesNow.values()]; }
  },
  downloads: {
    onChanged: evt(),
    async download(o) {
      const id = nextDl++;
      log.downloads.push({ id, ...o });
      if (o.url.startsWith("blob:")) { fs.writeFileSync(`/tmp/vdh_${id}_${path.basename(o.filename)}`, Buffer.from(await savedBlobs.get(o.url).arrayBuffer())); }
      const fire = () => chrome.downloads.onChanged.fire({ id, state: { current: "complete" } });
      if (instantDownloads) { await fire(); } else setTimeout(fire, 20);
      return id;
    },
    async search({ id }) { const d = log.downloads.find((x) => x.id === id); return d ? [{ id, state: "complete", filename: "/dl/" + d.filename, fileSize: 1234 }] : []; },
    show() {}, async cancel() {}
  }
};
// the fake offscreen document: same engine as the real one, minus DOM
const HLS = require(path.join(ROOT, "hls.js"));
const ctx = {}; ctx.window = ctx; ctx.globalThis = ctx; vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(ROOT, "mux.min.js"), "utf8"), ctx);
async function dispatchToBackground(m) {
  let out; for (const l of chrome.runtime.onMessage._l) { const r = l({ target: "background", ...m }, {}, (v) => (out = v)); }
  return out;
}
let cancelledJobs = new Set(), hold = null;
async function fakeOffscreen(msg) {
  log.offscreenCalls.push(msg.action + ":" + (msg.kind || ""));
  if (msg.action === "probe") return { ok: true, thumb: "data:image/jpeg;base64,/9j/FAKE", width: 640, height: 360, duration: 9 };
  if (msg.action === "job") {
    (async () => {
      try {
        if (hold) await hold;
        if (cancelledJobs.has(msg.jobId)) throw new Error("Cancelled");
        const files = [];
        for (const [i, tr] of msg.tracks.entries()) {
          const opts = { fetch: (u, o) => fetch(u, o), muxjs: ctx.muxjs, codecs: tr.codecs, kind: tr.role,
            onProgress: (done, total, bytes) => dispatchToBackground({ action: "jobProgress", jobId: msg.jobId, phase: tr.role, done, total, bytes }) };
          const res = msg.type === "dash" ? await HLS.downloadSegments(tr.segments, opts) : await HLS.download(tr.mediaUrl, opts);
          const blobUrl = `blob:test/${msg.jobId}/${i}`; savedBlobs.set(blobUrl, res.blob);
          files.push({ blobUrl, ext: res.ext, suffix: tr.role === "audio" && i > 0 ? " (audio)" : "", bytes: res.blob.size }); // fake: no ffmpeg merge
        }
        await dispatchToBackground({ action: "jobDone", jobId: msg.jobId, files });
      } catch (e) { await dispatchToBackground({ action: "jobError", jobId: msg.jobId, error: e.message }); }
    })();
    return { ok: true };
  }
  if (msg.action === "cancel") { cancelledJobs.add(msg.jobId); return { ok: true }; }
  return { ok: true };
}

// ---------------------------------------------------------------- load real background.js
global.chrome = chrome; global.importScripts = () => { global.HLS = HLS; global.DASH = require(path.join(ROOT, "dash.js")); };
vm.runInThisContext(fs.readFileSync(path.join(ROOT, "background.js"), "utf8"), { filename: "background.js" });

const rpc = (msg, sender = {}) => new Promise((resolve) => { for (const l of chrome.runtime.onMessage._l) { if (l(msg, sender, resolve) === true) return; } resolve(undefined); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what, ms = 8000) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) throw new Error("timeout waiting for " + what); await sleep(25); } };
const sniff = (tabId, url, ct, extra = {}) => chrome.webRequest.onHeadersReceived.fire({ tabId, url, statusCode: 200, type: "xmlhttprequest", documentUrl: "https://site.example/watch?v=1",
  responseHeaders: [{ name: "Content-Type", value: ct }, ...(extra.cl ? [{ name: "Content-Length", value: String(extra.cl) }] : [])], ...extra.d });
const state = (tabId) => rpc({ action: "getState", tabId });
const decode = (f) => spawnSync("ffmpeg", ["-v", "error", "-i", f, "-f", "null", "-"]).stderr.toString().trim();
const probeInfo = (f) => JSON.parse(spawnSync("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", f]).stdout.toString());

let passed = 0;
async function t(name, fn) { try { await fn(); passed++; console.log("  PASS", name); } catch (e) { console.log("  FAIL", name, "\n     ", (e.stack || e).toString().split("\n").slice(0, 4).join("\n      ")); process.exitCode = 1; } }

(async () => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const B = `http://127.0.0.1:${server.address().port}`;
  const TAB = 7;

  console.log("detection");
  await t("master playlist is detected, analysed (variants sorted best-first) and probed for a thumbnail", async () => {
    await sniff(TAB, `${B}/master.m3u8`, "application/vnd.apple.mpegurl");
    const s = await until(async () => { const s = await state(TAB); const v = s.videos[0]; return v && v.variants && v.thumb && s; }, "analysis+probe");
    assert.equal(s.videos.length, 1);
    assert.deepEqual(s.videos[0].variants.map((v) => v.label), ["360p", "180p"]);
    assert.ok(s.videos[0].variants[0].audioUrl.endsWith("aud/index.m3u8"), "demuxed audio group resolved");
    assert.equal(s.videos[0].thumb.startsWith("data:image"), true);
    assert.equal(s.videos[0].duration > 8, true, "duration derived from playlist");
  });
  await t("variant/audio playlists sniffed afterwards are hidden as children of the master", async () => {
    await sniff(TAB, `${B}/vid/index.m3u8`, "application/vnd.apple.mpegurl");
    await sniff(TAB, `${B}/aud/index.m3u8`, "application/vnd.apple.mpegurl");
    await sleep(150);
    assert.equal((await state(TAB)).videos.length, 1);
    assert.equal(log.badge[TAB], "1");
  });
  await t("direct MP4 is detected (+probe); HLS segments served as .mp4 are NOT listed", async () => {
    await sniff(TAB, `${B}/movie_720p.mp4`, "video/mp4", { cl: 2111221 });
    await sniff(TAB, `${B}/vid/s0.ts`, "video/mp2t", { cl: 700000 });                 // by extension + content type
    await sniff(TAB, `${B}/noext/chunk123`, "video/MP2T", { cl: 700000 });           // ts without extension
    await sniff(TAB, `${B}/tracker.mp4`, "video/mp4", { cl: 800 });                  // tiny
    await sniff(TAB, `${B}/page.mp4`, "text/html", { cl: 90000 });                   // wrong content-type
    await until(async () => (await state(TAB)).videos.find((v) => v.kind === "mp4" && v.thumb), "mp4 probe");
    const s = await state(TAB);
    assert.deepEqual(s.videos.map((v) => v.kind).sort(), ["hls", "mp4"]);
  });
  await t("a 206 range response reports the TOTAL size from Content-Range (old code used the slice size)", async () => {
    await sniff(TAB + 1, `${B}/movie_720p.mp4`, "video/mp4", { cl: 65536, d: { statusCode: 206, responseHeaders: [
      { name: "Content-Type", value: "video/mp4" }, { name: "Content-Length", value: "65536" }, { name: "Content-Range", value: "bytes 0-65535/2111221" }] } });
    const v = (await state(TAB + 1)).videos[0];
    assert.equal(v.size, 2111221);
  });
  await t("content-script report merges with network item (poster kept, nothing overwritten)", async () => {
    await rpc({ action: "addFromContent", videos: [{ url: `${B}/movie_720p.mp4`, kind: "mp4", size: 0, poster: "https://site.example/p.jpg", group: "g#v0", referer: "https://site.example/watch?v=1", hintHeight: 720 }],
      players: [{ id: "g#v0", poster: "https://site.example/p.jpg", width: 0, height: 0, duration: 0, blob: false }], pageImage: "" }, { tab: { id: TAB }, frameId: 0 });
    const v = (await state(TAB)).videos.find((x) => x.kind === "mp4");
    assert.equal(v.poster, "https://site.example/p.jpg"); assert.equal(v.size, 2111221); assert.equal(v.hintHeight, 720); assert.ok(v.thumb);
  });
  await t("DASH is surfaced as unsupported, not silently dropped", async () => {
    await sniff(TAB + 2, `${B}/x/manifest.mpd`, "application/dash+xml");
    const v = await until(async () => (await state(TAB + 2)).videos.find((x) => x.note), "dash note");
    assert.equal(v.kind, "dash");
  });

  console.log("downloads");
  await t("HLS best variant + separate audio track -> 2 files, both valid, rule added then removed", async () => {
    const s = await state(TAB); const m = s.videos.find((v) => v.kind === "hls"); const best = m.variants[0];
    const r = await rpc({ action: "startDownload", tabId: TAB, cardKey: "k1", kind: "hls", url: best.url, audioUrl: best.audioUrl, includeAudio: true, label: best.label, referer: m.referer, title: "My: Cool/Video?", thumb: m.thumb, pageUrl: "https://site.example/watch?v=1" });
    assert.ok(r.ok);
    await until(async () => (await state(TAB)).jobs.find((j) => j.id === r.jobId && j.state === "done"), "job done", 15000);
    const dls = log.downloads.filter((d) => d.url.startsWith("blob:") && d.url.includes(r.jobId));
    assert.equal(dls.length, 2, "video + audio files");
    assert.equal(dls[0].filename, "My CoolVideo (360p).mp4", "illegal chars stripped, quality in name");
    assert.equal(dls[1].filename, "My CoolVideo (360p) (audio).m4a");
    const vf = `/tmp/vdh_${dls[0].id}_${path.basename(dls[0].filename)}`, af = `/tmp/vdh_${dls[1].id}_${path.basename(dls[1].filename)}`;
    assert.equal(decode(vf), ""); assert.equal(decode(af), "");
    assert.deepEqual(probeInfo(vf).streams.map((x) => x.codec_type), ["video"]);
    assert.deepEqual(probeInfo(af).streams.map((x) => x.codec_type), ["audio"]);
    assert.equal(rulesNow.size, 0, "no header rules left behind");
    const rule = log.rules.find((r) => r.condition.requestDomains.includes("127.0.0.1"));
    assert.deepEqual(rule.action.requestHeaders.map((h) => [h.header, h.value]), [["referer", "https://site.example/watch?v=1"], ["origin", "https://site.example"]]);
    assert.deepEqual(rule.condition.tabIds, [-1], "rule only affects extension-originated requests");
  });
  await t("history entry created, completed, keeps thumbnail + request for re-download", async () => {
    const { history } = await rpc({ action: "getHistory" });
    assert.equal(history.length, 1); const h = history[0];
    assert.equal(h.status, "complete"); assert.ok(h.thumb.startsWith("data:image")); assert.equal(h.request.kind, "hls"); assert.ok(h.filename.includes("My CoolVideo"));
  });
  await t("direct MP4: browser download with sanitized, quality-tagged name and Referer rule that is removed afterwards", async () => {
    const m = (await state(TAB)).videos.find((v) => v.kind === "mp4");
    const r = await rpc({ action: "startDownload", tabId: TAB, cardKey: "k2", kind: "mp4", url: m.url, label: "720p", referer: m.referer, title: "Clip", size: m.size });
    await until(async () => (await state(TAB)).jobs.find((j) => j.id === r.jobId && j.state === "done"), "mp4 job done");
    const d = log.downloads.find((x) => x.url === m.url);
    assert.equal(d.filename, "Clip (720p).mp4"); assert.equal(d.conflictAction, "uniquify");
    assert.equal(rulesNow.size, 0);
  });
  await t("RACE: download that completes before download() resolves is still finalised", async () => {
    instantDownloads = true;
    const m = (await state(TAB)).videos.find((v) => v.kind === "mp4");
    const r = await rpc({ action: "startDownload", tabId: TAB, cardKey: "k3", kind: "mp4", url: m.url, label: "", referer: m.referer, title: "Instant" });
    await until(async () => (await state(TAB)).jobs.find((j) => j.id === r.jobId && j.state === "done"), "instant job done");
    instantDownloads = false;
    assert.equal(rulesNow.size, 0);
  });
  await t("re-download from history re-runs the same request and moves entry to top (no duplicate)", async () => {
    const { history } = await rpc({ action: "getHistory" });
    const entry = history.find((h) => h.kind === "hls"); const before = history.length;
    const r = await rpc({ action: "redownload", id: entry.id });
    assert.ok(r.ok);
    await until(async () => (await state(TAB)).jobs.find((j) => j.id === r.jobId && j.state === "done"), "redownload done", 15000);
    const after = (await rpc({ action: "getHistory" })).history;
    assert.equal(after.length, before); assert.equal(after[0].id, entry.id); assert.equal(after[0].status, "complete");
  });
  await t("cancel stops a running HLS job and cleans up rules", async () => {
    let release; hold = new Promise((r) => (release = r));
    const m = (await state(TAB)).videos.find((v) => v.kind === "hls");
    const r = await rpc({ action: "startDownload", tabId: TAB, cardKey: "k4", kind: "hls", url: m.variants[1].url, label: "180p", referer: m.referer, title: "ToCancel" });
    await until(async () => (await state(TAB)).jobs.find((j) => j.id === r.jobId && j.state === "running"), "running");
    assert.equal(rulesNow.size, 1, "rule present while running");
    await rpc({ action: "cancelJob", jobId: r.jobId });
    release(); hold = null; await sleep(300);
    const j = (await state(TAB)).jobs.find((x) => x.id === r.jobId);
    assert.equal(j.state, "cancelled"); assert.equal(rulesNow.size, 0);
    assert.equal(log.downloads.some((d) => d.filename && d.filename.startsWith("ToCancel")), false, "nothing saved");
  });
  await t("unsupported encrypted stream fails BEFORE downloading, with a readable error", async () => {
    fs.mkdirSync(path.join(SITE, "sa"), { recursive: true });
    fs.writeFileSync(path.join(SITE, "sa/index.m3u8"), '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="k"\n#EXTINF:1,\ns.ts\n#EXT-X-ENDLIST\n');
    const r = await rpc({ action: "startDownload", tabId: TAB, cardKey: "k5", kind: "hls", url: `${B}/sa/index.m3u8`, label: "x", referer: "https://site.example/", title: "Enc" });
    const j = await until(async () => (await state(TAB)).jobs.find((x) => x.id === r.jobId && x.state === "error"), "error state");
    assert.match(j.error, /SAMPLE-AES.*not supported/); assert.equal(rulesNow.size, 0);
    const h = (await rpc({ action: "getHistory" })).history.find((x) => x.title === "Enc"); assert.equal(h.status, "error");
  });
  await t("history delete / clear", async () => {
    const h0 = (await rpc({ action: "getHistory" })).history; await rpc({ action: "deleteHistory", id: h0[0].id });
    assert.equal((await rpc({ action: "getHistory" })).history.length, h0.length - 1);
    await rpc({ action: "clearHistory" }); assert.equal((await rpc({ action: "getHistory" })).history.length, 0);
  });

  console.log("lifecycle");
  await t("a new main-frame document resets the tab's list (SPA/no-request nav does not)", async () => {
    assert.ok((await state(TAB)).videos.length > 0);
    await chrome.webRequest.onHeadersReceived.fire({ tabId: TAB, url: "https://site.example/other", statusCode: 200, type: "main_frame", responseHeaders: [{ name: "Content-Type", value: "text/html" }] });
    assert.equal((await state(TAB)).videos.length, 0); assert.equal(log.badge[TAB], "");
  });
  await t("an attachment/204 main-frame response does NOT wipe the list", async () => {
    await sniff(TAB, `${B}/movie_720p.mp4`, "video/mp4", { cl: 2111221 });
    await chrome.webRequest.onHeadersReceived.fire({ tabId: TAB, url: "https://site.example/file.zip", statusCode: 200, type: "main_frame", responseHeaders: [{ name: "Content-Type", value: "application/zip" }, { name: "Content-Disposition", value: "attachment; filename=a.zip" }] });
    await chrome.webRequest.onHeadersReceived.fire({ tabId: TAB, url: "https://site.example/x", statusCode: 204, type: "main_frame", responseHeaders: [] });
    assert.equal((await state(TAB)).videos.length, 1);
  });
  await t("requests with tabId -1 (our own fetches) are ignored — no feedback loop", async () => {
    await sniff(-1, `${B}/master.m3u8`, "application/vnd.apple.mpegurl"); await sleep(50);
    assert.equal((await state(-1)).videos.length, 0);
  });
  await t("settings persist (saveAs is honoured by downloads)", async () => {
    await rpc({ action: "setSettings", settings: { saveAs: true } });
    const m = (await state(TAB)).videos[0];
    const r = await rpc({ action: "startDownload", tabId: TAB, cardKey: "k6", kind: "mp4", url: m.url, label: "", referer: m.referer, title: "AskMe" });
    await until(async () => (await state(TAB)).jobs.find((j) => j.id === r.jobId && j.state === "done"), "done");
    assert.equal(log.downloads.find((d) => d.filename === "AskMe.mp4").saveAs, true);
  });

  server.close();
  console.log(`\n${passed} passed${process.exitCode ? " — WITH FAILURES" : ""}`);
  process.exit(process.exitCode || 0);
})();
