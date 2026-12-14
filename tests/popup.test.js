const { JSDOM } = require("/home/claude/lint/node_modules/jsdom");
const fs = require("fs"), path = require("path"), assert = require("assert");
const R = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(R, "popup.html"), "utf8").replace(/<script[^>]*><\/script>/, "").replace(/<link[^>]*>/, "");
const sent = [];
const mk = (videos, extra = {}) => ({ videos, players: [], pageImage: "", title: "My Page", pageUrl: "https://s/x", jobs: extra.jobs || [], settings: { saveAs: false, includeAudio: true } });
async function run(stateObj, hist = []) {
  const dom = new JSDOM(html, { runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window; sent.length = 0;
  w.chrome = { tabs: { query: async () => [{ id: 3, url: "https://s/x" }], create() {} },
    runtime: { onMessage: { addListener() {} }, sendMessage: async (m) => { sent.push(m);
      if (m.action === "getState") return stateObj; if (m.action === "getHistory") return { history: hist };
      if (m.action === "startDownload") return { ok: true, jobId: "j" }; return { ok: true }; } } };
  w.confirm = () => true; w.Image = w.Image;
  w.eval(fs.readFileSync(path.join(R, "popup.js"), "utf8"));
  await new Promise((r) => setTimeout(r, 150));
  return w;
}
(async () => {
  // 3 MP4 qualities of the SAME <video> (same group) + one unrelated HLS master
  const v = (url, o) => ({ url, kind: "mp4", size: 1e6, referer: "https://s/x", group: "g#v0", duration: 60, ...o });
  const w = await run(mk([
    v("https://c/a_480.mp4", { size: 5e6, hintHeight: 480 }),
    v("https://c/a_1080.mp4", { size: 40e6, height: 1080, width: 1920, thumb: "data:image/jpeg;base64,AA" }),
    v("https://c/a_720.mp4", { size: 15e6, hintHeight: 720 }),
    { url: "https://c/m.m3u8", kind: "hls", referer: "https://s/x", variants: [
      { url: "https://c/lo.m3u8", label: "360p", height: 360, bandwidth: 5e5 },
      { url: "https://c/hi.m3u8", label: "1080p", height: 1080, bandwidth: 4e6, audioUrl: "https://c/au.m3u8" },
      { url: "https://c/a.m3u8", label: "Audio only", height: 0, bandwidth: 1e5, audioOnly: true }] },
    { url: "https://c/x.mpd", kind: "dash", note: "DASH (.mpd) streams are not supported" }
  ]));
  const cards = [...w.document.querySelectorAll(".card")];
  assert.equal(cards.length, 3, "1 merged MP4 card + 1 HLS + 1 DASH");
  const opts = (c) => [...c.querySelectorAll("option")].map((o) => o.textContent);
  const mp4 = opts(cards.find((c) => /MP4/.test(c.textContent) && !/HLS/.test(c.textContent)));
  assert.ok(/^★ 1080p/.test(mp4[0]) && /best/.test(mp4[0]), mp4[0]);
  assert.ok(/720p/.test(mp4[1]) && /480p/.test(mp4[2]), "sorted best-first: " + mp4);
  const hls = opts(cards.find((c) => c.querySelector("option") && /HLS/.test(c.querySelector("option").textContent)));
  assert.ok(/^★ 1080p · HLS.*\+audio/.test(hls[0]) && /Audio only/.test(hls[2]), hls.join(" | "));
  const dashCard = cards.find((c) => /not supported/.test(c.textContent));
  assert.ok(dashCard && dashCard.querySelector("button").hidden, "DASH shows reason, no download button");
  console.log("PASS grouping + best-quality-first ordering");

  const mp4Card = cards.find((c) => /1080p/.test(c.textContent) && !/HLS/.test(c.textContent));
  mp4Card.querySelector("button.primary").click(); await new Promise((r) => setTimeout(r, 50));
  let d = sent.find((m) => m.action === "startDownload");
  console.log("   first card download ->", d.kind, d.url, d.label);
  assert.equal(d.url, "https://c/a_1080.mp4"); assert.equal(d.label, "1080p"); assert.equal(d.title, "My Page");
  assert.ok(d.thumb.startsWith("data:image"), "history gets the thumbnail");
  console.log("PASS default download = highest quality MP4");

  sent.length = 0; const hc = cards.find((c) => /HLS/.test(c.textContent) && c.querySelector("select")); hc.querySelector("select").value = "1"; hc.querySelector("select").dispatchEvent(new w.Event("change"));
  hc.querySelector("button.primary").click(); await new Promise((r) => setTimeout(r, 50));
  d = sent.find((m) => m.action === "startDownload");
  assert.equal(d.url, "https://c/lo.m3u8"); assert.equal(d.audioUrl, null);
  console.log("PASS user can pick another quality (360p HLS)");

  // active job -> progress UI + Cancel; select disabled
  const w2 = await run(mk([v("https://c/a.mp4", {})], {}), []);
  const key = "m:https://c/a.mp4";
  const w3 = await run(mk([v("https://c/a.mp4", {})], { jobs: [{ id: "j1", cardKey: key, tabId: 3, state: "running", progress: { done: 5, total: 10, bytes: 2e6 }, updatedAt: 1, stageCount: 1, stageIdx: 0 }] }));
  const c = w3.document.querySelector(".card");
  assert.equal(c.querySelector("button.primary").textContent, "Cancel"); assert.ok(/5\/10 segments/.test(c.textContent));
  assert.equal(c.querySelector(".bar > i").style.width, "50%");
  console.log("PASS progress + cancel state");

  // history tab
  const w4 = await run(mk([]), [{ id: "h1", ts: Date.now(), title: "Old video", label: "720p", kind: "hls", status: "complete", filename: "/f.mp4", downloadId: 4, thumb: "", pageUrl: "https://s/x", size: 1e7 },
                                { id: "h2", ts: Date.now(), title: "Broken", label: "", kind: "mp4", status: "error", error: "HTTP 403", thumb: "" }]);
  w4.document.querySelector('[data-tab="history"]').click(); await new Promise((r) => setTimeout(r, 150));
  const hc2 = [...w4.document.querySelectorAll("#hlist .card")];
  assert.equal(hc2.length, 2); assert.ok(/Re-download/.test(hc2[0].textContent) && /Show file/.test(hc2[0].textContent) && /HTTP 403/.test(hc2[1].textContent));
  sent.length = 0; hc2[1].querySelector("button.primary").click(); await new Promise((r) => setTimeout(r, 50));
  assert.ok(sent.some((m) => m.action === "redownload" && m.id === "h2"));
  console.log("PASS history list, Show file / Re-download / error display");
  process.exit(0);
})().catch((e) => { console.error("FAIL", e.stack); process.exit(1); });
