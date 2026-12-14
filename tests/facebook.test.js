// node tests/facebook.test.js — Facebook/Instagram paths without a login:
//  1) byte-range track URLs (&bytestart=&byteend=) -> whole files, video paired with its audio track
//  2) page data / GraphQL JSON -> progressive HD/SD links and the DASH manifest
const fs = require("fs"), path = require("path"), vm = require("vm"), assert = require("assert");
const ROOT = path.join(__dirname, "..");
let passed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log("  PASS", name); }
  catch (e) { console.log("  FAIL", name, "\n     ", (e.stack || e).toString().split("\n").slice(0, 5).join("\n      ")); process.exitCode = 1; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- fake chrome + real background.js
const evt = () => { const l = []; return { addListener: (f) => l.push(f), fire: (...a) => Promise.all(l.map((f) => f(...a))), _l: l }; };
const store = () => { let d = {}; return { async get(k) { const o = {}; for (const x of [].concat(k)) if (x in d) o[x] = JSON.parse(JSON.stringify(d[x])); return o; }, async set(o) { Object.assign(d, JSON.parse(JSON.stringify(o))); }, async remove() {} }; };
const offscreen = [];
global.chrome = {
  storage: { local: store(), session: store() }, webRequest: { onHeadersReceived: evt() },
  tabs: { onRemoved: evt(), async get(id) { return { id, title: "FB", url: "https://www.facebook.com/watch/?v=1" }; }, async sendMessage() { return null; }, async query() { return []; } },
  action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} }, scripting: { async executeScript() { return []; } },
  runtime: { onMessage: evt(), onInstalled: evt(), onStartup: evt(), async getContexts() { return [{}]; }, async sendMessage(m) { if (m.target === "offscreen") { offscreen.push(m); return m.action === "probe" ? { ok: false } : { ok: true }; } } },
  offscreen: { async createDocument() {}, async closeDocument() {} },
  declarativeNetRequest: { async updateSessionRules() {}, async getSessionRules() { return []; } },
  downloads: { onChanged: evt(), async download() { return 1; }, async search() { return []; } },
  contextMenus: { onClicked: evt(), removeAll(cb) { cb && cb(); }, create() {} },
  notifications: { create() {} }
};
global.importScripts = () => { global.HLS = require(path.join(ROOT, "hls.js")); global.DASH = require(path.join(ROOT, "dash.js")); };
vm.runInThisContext(fs.readFileSync(path.join(ROOT, "background.js"), "utf8"), { filename: "background.js" });
const rpc = (msg, sender = {}) => new Promise((res) => { for (const l of chrome.runtime.onMessage._l) if (l(msg, sender, res) === true) return; res(); });

const efg = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
const fbUrl = (file, tag, vid, a, b) => `https://video.xx.fbcdn.net/v/t42.1790-2/${file}.mp4?_nc_cat=1&efg=${encodeURIComponent(efg({ vencode_tag: tag, video_id: vid }))}&oh=sig&bytestart=${a}&byteend=${b}`;
const sniff = (tabId, url, ct = "video/mp4") => chrome.webRequest.onHeadersReceived.fire({ tabId, url, statusCode: 206, type: "media", documentUrl: "https://www.facebook.com/watch/?v=1",
  responseHeaders: [{ name: "content-type", value: ct }, { name: "content-range", value: "bytes 0-999/5000000" }] });

// ---------------------------------------------------------------- page hook in a fake Facebook page
function loadHook(scripts) {
  const out = [];
  const win = {
    location: { hostname: "www.facebook.com", href: "https://www.facebook.com/watch/?v=1" },
    MediaSource: class { addSourceBuffer() { return {}; } }, SourceBuffer: class { appendBuffer() {} },
    XMLHttpRequest: class { open() {} send() {} addEventListener() {} },
    fetch: async () => ({ clone: () => ({ text: async () => win.__nextBody }) }),
    URL: { createObjectURL: () => "blob:x" }, Blob, JSON, Map, Set, WeakMap, Array, Object, String, Number, Math, isFinite,
    document: { querySelectorAll: (sel) => (/script/.test(sel) ? scripts : []), addEventListener() {} },
    addEventListener() {}, setTimeout: (f) => setTimeout(f, 1), setInterval() {},
    postMessage: (m) => { if (m.__vdhMse === "toContent") out.push(m); }
  };
  win.window = win;
  vm.createContext(win);
  vm.runInContext(fs.readFileSync(path.join(ROOT, "mse-hook.js"), "utf8"), win);
  return { win, out };
}

(async () => {
  console.log("byte-range tracks (logged-in Facebook / Instagram)");
  await t("pieces become one whole-file entry; the audio track is paired, not listed", async () => {
    await sniff(5, fbUrl("v720", "dash_baseline_1_v1_720p", "77", 0, 999));
    await sniff(5, fbUrl("v720", "dash_baseline_1_v1_720p", "77", 1000, 1999)); // same file, next piece
    await sniff(5, fbUrl("aud", "dash_ln_heaac_vbr3_audio", "77", 0, 999), "audio/mp4");
    await sleep(100);
    const s = await rpc({ action: "getState", tabId: 5 });
    assert.equal(s.videos.length, 1, JSON.stringify(s.videos.map((v) => v.url)));
    const v = s.videos[0];
    assert.ok(!/bytestart|byteend/.test(v.url), "range params removed");
    assert.ok(/_nc_cat=1/.test(v.url) && /oh=sig/.test(v.url), "signature kept");
    assert.ok(v.audioUrl && /aud\.mp4/.test(v.audioUrl) && !/bytestart/.test(v.audioUrl), "audio paired");
    assert.equal(v.hintHeight, 720);
  });
  await t("downloading it merges the whole video file + whole audio file into one MP4", async () => {
    const s = await rpc({ action: "getState", tabId: 5 });
    const v = s.videos[0];
    await rpc({ action: "startDownload", tabId: 5, cardKey: "x", kind: "mp4", url: v.url, audioUrl: v.audioUrl, includeAudio: true, referer: v.referer, title: "FB" });
    await sleep(100);
    const job = offscreen.find((m) => m.action === "job");
    assert.equal(job.type, "direct");
    assert.equal(job.toMp4, true);
    assert.deepEqual(job.tracks.map((x) => x.role), ["video", "audio"]);
    assert.ok(job.tracks.every((x) => !/bytestart/.test(x.url)));
  });
  await t("right-click on the blob: player picks that video (duration match) with audio", async () => {
    const map = await getTabMap(5);
    for (const it of map.values()) it.duration = 74.3;
    const target = await resolveClicked(5, 0, {}, { blob: true, src: "", sources: [], duration: 74.31 });
    assert.equal(target.kind, "mp4");
    assert.ok(target.audioUrl);
  });

  console.log("page data / GraphQL (Facebook, Instagram)");
  const graphql = [
    JSON.stringify({ data: { video: { id: "123", playable_duration_in_ms: 74311, browser_native_hd_url: "https://video.fbcdn.net/hd.mp4?x=1", browser_native_sd_url: "https://video.fbcdn.net/sd.mp4?x=1",
      preferred_thumbnail: { image: { uri: "https://scontent/t.jpg" } },
      dash_manifest: '<?xml version="1.0"?><MPD type="static" mediaPresentationDuration="PT74.3S"><Period><AdaptationSet mimeType="video/mp4"><Representation id="v1080" bandwidth="4000000" height="1080" width="1920" codecs="avc1.640028"><BaseURL>https://video.fbcdn.net/v1080.mp4?sig=1</BaseURL><SegmentBase indexRange="800-1200"/></Representation></AdaptationSet><AdaptationSet mimeType="audio/mp4"><Representation id="a" bandwidth="128000" codecs="mp4a.40.5"><BaseURL>https://video.fbcdn.net/a.mp4?sig=2</BaseURL></Representation></AdaptationSet></Period></MPD>' } } }),
    JSON.stringify({ label: "next", data: {} })
  ].join("\n");
  await t("GraphQL fetch responses are scanned: HD, SD and DASH manifest found", async () => {
    const h = loadHook([]);
    h.win.__nextBody = graphql;
    await h.win.fetch("/api/graphql/");
    await sleep(20);
    const msg = h.out.find((m) => m.type === "siteVideos");
    assert.ok(msg, "reported");
    const v = msg.videos[0];
    assert.equal(v.hd, "https://video.fbcdn.net/hd.mp4?x=1");
    assert.equal(v.sd, "https://video.fbcdn.net/sd.mp4?x=1");
    assert.equal(v.duration, 74.311);
    assert.ok(/<MPD/.test(v.dash));
    assert.equal(v.thumb, "https://scontent/t.jpg");
  });
  await t("inline page-data scripts (incl. escaped URLs) and Instagram video_versions are scanned", async () => {
    const fbScript = { textContent: '{"require":[["x",{"__bbox":{"result":{"data":{"id":"9","playable_url_quality_hd":"https:\\/\\/video.fbcdn.net\\/p.mp4?a=1&amp;b=2","length_in_second":12}}}}]]}' };
    const igScript = { textContent: JSON.stringify({ items: [{ pk: "55", video_duration: 9.5, video_versions: [{ url: "https://scontent.cdninstagram.com/v.mp4?e=1", width: 720 }] }] }) };
    const h = loadHook([fbScript, igScript]);
    h.win.postMessage = h.win.postMessage; // no-op
    // the hook scans on DOMContentLoaded / timers: trigger the same path the popup "Refresh" uses
    h.win.document.querySelectorAll("script").forEach((s) => (s.__vdhSeen = false));
    vm.runInContext("1", h.win);
    await sleep(5);
    // call the internal scanner through the rescan message
    const listeners = [];
    // re-load with a capturing addEventListener so we can send the rescan message
    const h2 = loadHook([fbScript, igScript]);
    void listeners;
    const got = [];
    h2.win.postMessage = (m) => { if (m.__vdhMse === "toContent") got.push(m); };
    // rescanSite goes through window "message" listener: emulate by direct invocation of the timer path
    await new Promise((r) => setTimeout(r, 3100)); // initial setTimeout(scanScripts, 3000) -> setTimeout shim runs at 1 ms
    const all = [...h.out, ...h2.out, ...got].filter((m) => m.type === "siteVideos").flatMap((m) => m.videos);
    const fb = all.find((v) => /p\.mp4/.test(v.hd));
    const ig = all.find((v) => /cdninstagram/.test(v.hd));
    assert.ok(fb, "facebook inline data found");
    assert.equal(fb.hd, "https://video.fbcdn.net/p.mp4?a=1&amp;b=2");
    assert.equal(fb.duration, 12);
    assert.ok(ig, "instagram video_versions found");
    assert.equal(ig.duration, 9.5);
  });
  await t("site data becomes downloadable entries: HD/SD in one card + full-quality DASH (1080p, with audio)", async () => {
    const h = loadHook([]);
    h.win.__nextBody = graphql;
    await h.win.fetch("/api/graphql/");
    await sleep(20);
    const v = h.out.find((m) => m.type === "siteVideos").videos[0];
    await rpc({ action: "siteVideos", videos: [v], pageUrl: "https://www.facebook.com/watch/?v=123" }, { tab: { id: 6 }, frameId: 0 });
    await sleep(200);
    const s = await rpc({ action: "getState", tabId: 6 });
    const mp4s = s.videos.filter((x) => x.kind === "mp4");
    assert.equal(mp4s.length, 2);
    assert.ok(mp4s.every((x) => x.group === "site:123"));
    const dash = s.videos.find((x) => x.kind === "dash");
    assert.ok(dash && !dash.error, dash && dash.error);
    assert.deepEqual(dash.variants.map((x) => x.label), ["1080p", "Audio only"]);
    assert.ok(dash.variants[0].audioRepId);
    // right-click prefers the full-quality DASH
    const target = await resolveClicked(6, 0, {}, { blob: true, src: "", sources: [], duration: 74.3 });
    assert.equal(target.kind, "dash");
    assert.equal(target.label, "1080p");
    assert.ok(target.mpdText);
    offscreen.length = 0;
    await startJob({ ...target, tabId: 6, includeAudio: true, title: "FB", referer: "https://www.facebook.com/" });
    await sleep(100);
    const job = offscreen.find((m) => m.action === "job");
    assert.equal(job.type, "dash");
    assert.deepEqual(job.tracks.map((x) => x.role + ":" + x.segments[0].url), ["video:https://video.fbcdn.net/v1080.mp4?sig=1", "audio:https://video.fbcdn.net/a.mp4?sig=2"]);
  });

  console.log(`\n${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
  process.exit();
})();
