// ============================================================
// Video Download Helper - Background Service Worker (v3)
//   sniffing -> per-tab store -> analysis/probe queue -> download jobs -> history
// Heavy lifting (segment download, transmux, thumbnails) happens in offscreen.js.
// ============================================================
"use strict";
importScripts("hls.js", "dash.js");

// ------------------------------------------------------------ constants
const HLS_EXT = /\.m3u8(\?|#|$)/i;
const DASH_EXT = /\.mpd(\?|#|$)/i;
const MP4_EXT = /\.(mp4|webm|mov|m4v|mkv)(\?|#|$)/i;
const CHUNK_EXT = /\.(ts|m4s|aac|vtt|webvtt)(\?|#|$)/i;
const MAX_ITEMS_PER_TAB = 80;
const MAX_HISTORY = 200;
const MAX_KNOWN_SEGMENTS = 20000;
const DEFAULT_SETTINGS = { saveAs: false, includeAudio: true, toMp4: true };

// ------------------------------------------------------------ small helpers
const hostOf = (u) => {
  try {
    return new URL(u).hostname;
  } catch {
    return null;
  }
};
const swFetch = (u, o) => fetch(u, { credentials: "include", ...o });

function sanitizeFilename(name) {
  let s = String(name || "video")
    .replace(/[\u0000-\u001f\u007f\\/:*?"<>|~]+/g, "")
    .replace(/\s+/g, " ")
    .replace(/^[.\s]+|[.\s]+$/g, "")
    .slice(0, 100);
  if (!s) s = "video";
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s)) s = "_" + s;
  return s;
}

function buildFilename(title, label, ext, suffix = "") {
  const l = label ? ` (${sanitizeFilename(label)})` : "";
  return `${sanitizeFilename(title)}${l}${suffix}.${ext}`;
}

function extFromUrl(u, type) {
  const m = /\.(mp4|webm|mov|m4v|mkv|ogv|avi|flv)(\?|#|$)/i.exec(u || "");
  if (m) return m[1].toLowerCase();
  const t = String(type || "").toLowerCase();
  return /webm/.test(t) ? "webm" : /matroska/.test(t) ? "mkv" : /quicktime/.test(t) ? "mov" : /ogg/.test(t) ? "ogv" : "mp4";
}
const MP4_NATIVE = new Set(["mp4", "m4v"]);

// ------------------------------------------------------------ persistent-ish state
const settingsRef = { ...DEFAULT_SETTINGS };
const jobs = new Map(); // jobId -> job
const dlMap = new Map(); // chrome download id -> { jobId, stage, blobUrl, direct }

const ready = (async () => {
  const [s, sess] = await Promise.all([
    chrome.storage.local.get("settings"),
    chrome.storage.session.get(["jobs", "dlMap"])
  ]);
  Object.assign(settingsRef, s.settings || {});
  for (const j of sess.jobs || []) jobs.set(j.id, j);
  for (const [k, v] of sess.dlMap || []) dlMap.set(Number(k), v);
})();

let persistJobsTimer = null;
function persistJobs() {
  clearTimeout(persistJobsTimer);
  persistJobsTimer = setTimeout(() => {
    const keep = [...jobs.values()].slice(-30);
    chrome.storage.session.set({ jobs: keep, dlMap: [...dlMap] }).catch(() => {});
  }, 200);
}

let notifyTimer = null;
function notify() {
  clearTimeout(notifyTimer);
  notifyTimer = setTimeout(() => chrome.runtime.sendMessage({ action: "stateChanged" }).catch(() => {}), 150);
}

// ------------------------------------------------------------ per-tab media store
const tabMaps = new Map(); // tabId -> Map(url -> item)
const tabLoading = new Map();
const tabExtras = new Map(); // tabId -> { players: Map, pageImage }
const tabChildren = new Map(); // tabId -> Set(urls that are variants/renditions of a master playlist)
const knownSegments = new Set(); // URLs known to be HLS segments, never shown as videos
const persistTimers = new Map();

function getTabMap(tabId) {
  if (tabMaps.has(tabId)) return Promise.resolve(tabMaps.get(tabId));
  if (!tabLoading.has(tabId)) {
    tabLoading.set(
      tabId,
      (async () => {
        const key = `tab_${tabId}`;
        const stored = await chrome.storage.session.get(key);
        // a navigation may have reset the tab while we were reading: never clobber that
        if (!tabMaps.has(tabId)) tabMaps.set(tabId, new Map(stored[key] || []));
        tabLoading.delete(tabId);
        return tabMaps.get(tabId);
      })()
    );
  }
  return tabLoading.get(tabId);
}

function persistTab(tabId) {
  clearTimeout(persistTimers.get(tabId));
  persistTimers.set(
    tabId,
    setTimeout(() => {
      const map = tabMaps.get(tabId);
      if (!map) return;
      chrome.storage.session.set({ [`tab_${tabId}`]: [...map.entries()] }).catch(() => {});
    }, 250)
  );
}

function visibleCount(map) {
  let n = 0;
  for (const v of map.values()) if (!v.hidden) n++;
  return n;
}

async function updateBadge(tabId, map) {
  try {
    const n = visibleCount(map);
    await chrome.action.setBadgeText({ tabId, text: n ? String(n) : "" });
    if (n) await chrome.action.setBadgeBackgroundColor({ tabId, color: "#1a73e8" });
  } catch {
    /* tab closed */
  }
}

function mergeItem(old, nw) {
  if (!old) return nw;
  const m = { ...old };
  for (const [k, v] of Object.entries(nw)) {
    if (v === undefined || v === null || v === "" || v === 0 || v === false) continue;
    if (k === "size") m.size = Math.max(old.size || 0, v);
    else if (k === "ts") continue;
    else m[k] = v;
  }
  return m;
}

async function addMedia(tabId, item) {
  if (tabId == null || tabId < 0 || !item || !item.url) return;
  if (knownSegments.has(item.url)) return;
  const map = await getTabMap(tabId);
  const old = map.get(item.url);
  const merged = mergeItem(old, { ts: Date.now(), ...item });
  if (!old) merged.ts = Date.now();
  if (!old && tabChildren.get(tabId)?.has(item.url)) merged.hidden = true;
  map.set(item.url, merged);
  if (map.size > MAX_ITEMS_PER_TAB) map.delete(map.keys().next().value);
  persistTab(tabId);
  updateBadge(tabId, map);
  notify();
  if (!old && !merged.hidden) enqueueAnalysis(tabId, item.url);
}

async function patchItem(tabId, url, patch) {
  const map = await getTabMap(tabId);
  const cur = map.get(url);
  if (!cur) return null;
  Object.assign(cur, patch);
  persistTab(tabId);
  updateBadge(tabId, map);
  notify();
  return cur;
}

function resetTab(tabId) {
  tabRangedAudio.delete(tabId);
  tabMaps.set(tabId, new Map());
  tabLoading.delete(tabId);
  tabExtras.delete(tabId);
  tabChildren.delete(tabId);
  persistTab(tabId);
  chrome.action.setBadgeText({ tabId, text: "" }).catch(() => {});
  notify();
}

function dropTab(tabId) {
  tabMaps.delete(tabId);
  tabLoading.delete(tabId);
  tabExtras.delete(tabId);
  tabChildren.delete(tabId);
  clearTimeout(persistTimers.get(tabId));
  persistTimers.delete(tabId);
  chrome.storage.session.remove(`tab_${tabId}`).catch(() => {});
}

async function markChildren(tabId, urls) {
  const set = tabChildren.get(tabId) || new Set();
  tabChildren.set(tabId, set);
  const map = await getTabMap(tabId);
  for (const u of urls) {
    if (!u) continue;
    set.add(u);
    const it = map.get(u);
    if (it) it.hidden = true;
  }
  updateBadge(tabId, map);
}

async function rememberSegments(tabId, urls) {
  if (knownSegments.size > MAX_KNOWN_SEGMENTS) knownSegments.clear();
  const map = await getTabMap(tabId);
  for (const u of urls) {
    knownSegments.add(u);
    map.delete(u); // fMP4 segments served as ".mp4" must not show up as videos
  }
}

// ------------------------------------------------------------ 1. network sniffing
chrome.webRequest.onHeadersReceived.addListener(
  (d) => {
    if (d.tabId < 0) return; // ignore our own fetches (tabId -1)
    if (d.statusCode < 200 || d.statusCode >= 300) return;

    const hdr = (n) => (d.responseHeaders || []).find((h) => h.name.toLowerCase() === n)?.value || "";
    const ct = hdr("content-type").toLowerCase();

    // A new document is being loaded in this tab: forget the old page's media
    if (d.type === "main_frame" && d.statusCode !== 204 && d.statusCode !== 205) {
      if (!/^\s*attachment/i.test(hdr("content-disposition"))) resetTab(d.tabId);
    }

    const url = d.url;
    // match file extensions on the path only: "player.html?src=x.m3u8" is a page, not a playlist
    let pathOnly = url;
    try {
      pathOnly = new URL(url).pathname;
    } catch {
      /* keep */
    }
    if (CHUNK_EXT.test(pathOnly)) return;

    // Facebook / Instagram (and similar CDNs) fetch MP4 tracks in pieces: ...mp4?...&bytestart=0&byteend=999.
    // Without those parameters the CDN returns the whole track.
    const ranged = stripRangeParams(url);
    if (ranged && !/^text\/|json|javascript/.test(ct)) {
      handleRangedTrack(d.tabId, ranged, ct, d.documentUrl || (d.initiator ? d.initiator + "/" : ""));
      return;
    }
    const isDocument = d.type === "main_frame" || d.type === "sub_frame";
    if (isDocument && !/^(video|audio)\/|mpegurl|dash\+xml/.test(ct)) return;

    let size = parseInt(hdr("content-length"), 10) || 0;
    const total = /\/(\d+)\s*$/.exec(hdr("content-range")); // 206: content-length is only the slice
    if (total) size = parseInt(total[1], 10);

    const isHls = (HLS_EXT.test(pathOnly) && !/^text\/html/.test(ct)) || /mpegurl/.test(ct);
    const isDash = !isHls && ((DASH_EXT.test(pathOnly) && !/^text\/html/.test(ct)) || /dash\+xml/.test(ct));
    const segmentLike = /^video\/(mp2t|iso\.segment|vnd\.dlna\.mpeg-tts)/.test(ct) || /^audio\//.test(ct);
    const notMedia = /^text\/|json|xml|javascript/.test(ct) && !isHls && !isDash;
    const isDirect = !isHls && !isDash && !segmentLike && !notMedia && (MP4_EXT.test(pathOnly) || /^video\//.test(ct));
    if (!isHls && !isDash && !isDirect) return;
    if (isDirect && size > 0 && size < 100 * 1024) return; // tracking pixels / tiny probes

    const referer = d.documentUrl || (d.initiator ? d.initiator + "/" : "");
    addMedia(d.tabId, {
      url,
      kind: isHls ? "hls" : isDash ? "dash" : "mp4",
      size: isHls || isDash ? 0 : size,
      type: ct,
      referer,
      source: "net"
    });
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders"]
);

// ------------------------------------------------------------ 1b. byte-range track URLs (Facebook, Instagram ...)
const RANGE_PARAMS = ["bytestart", "byteend"];
const tabRangedAudio = new Map(); // tabId -> Map(videoId|"*" -> full audio URL)

function stripRangeParams(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (!RANGE_PARAMS.some((k) => u.searchParams.has(k))) return null;
  for (const k of RANGE_PARAMS) u.searchParams.delete(k);
  let tag = "";
  let videoId = "";
  const efg = u.searchParams.get("efg");
  if (efg) {
    try {
      const j = JSON.parse(atob(efg.replace(/-/g, "+").replace(/_/g, "/").replace(/\s/g, "")));
      tag = String(j.vencode_tag || "");
      videoId = String(j.video_id || j.xpv_asset_id || "");
    } catch {
      /* not base64 JSON */
    }
  }
  return { full: u.href, tag, videoId };
}

async function handleRangedTrack(tabId, r, ct, referer) {
  const audio = /audio/i.test(r.tag) || /^audio\//.test(ct);
  const map = await getTabMap(tabId);
  if (audio) {
    const am = tabRangedAudio.get(tabId) || new Map();
    tabRangedAudio.set(tabId, am);
    am.set(r.videoId || "*", r.full);
    knownSegments.add(r.full);
    for (const it of map.values()) {
      if (it.source !== "range" || it.audioUrl) continue;
      if (!r.videoId || !it.rangeVideoId || it.rangeVideoId === r.videoId) {
        await patchItem(tabId, it.url, { audioUrl: r.full });
      }
    }
    return;
  }
  const am = tabRangedAudio.get(tabId);
  const h = /(\d{3,4})p/.exec(r.tag);
  await addMedia(tabId, {
    url: r.full,
    kind: "mp4",
    size: 0,
    type: "video/mp4",
    referer,
    source: "range",
    rangeVideoId: r.videoId,
    group: r.videoId ? "vid:" + r.videoId : undefined,
    hintHeight: h ? +h[1] : 0,
    audioUrl: (am && (am.get(r.videoId) || am.get("*"))) || undefined
  });
}

chrome.tabs.onRemoved.addListener((id) => {
  tabRangedAudio.delete(id);
  dropTab(id);
  for (const j of jobs.values()) {
    if (j.kind === "mse" && j.tabId === id && ["preparing", "running"].includes(j.state)) failJob(j, new Error("The tab was closed"));
  }
});

// ------------------------------------------------------------ 2. Referer/Origin rules for our own requests
// Many CDNs 403 requests without the page's Referer. Rules are session-scoped, limited to the exact
// hosts of one job, to requests NOT coming from a tab (tabId -1 = our fetches/downloads), and are removed
// again when the job ends. (The old code rewrote CORS headers for everyone and cleared all rules at once.)
let ruleCounter = 0;
const newRuleId = () => 1 + ((Date.now() + ruleCounter++) % 1900000000);

async function addRuleForHosts(hosts, referer) {
  hosts = [...new Set(hosts.filter(Boolean))];
  if (!referer || !hosts.length) return null;
  let origin;
  try {
    origin = new URL(referer).origin;
  } catch {
    return null;
  }
  const id = newRuleId();
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      addRules: [
        {
          id,
          priority: 1,
          action: {
            type: "modifyHeaders",
            requestHeaders: [
              { header: "referer", operation: "set", value: referer },
              { header: "origin", operation: "set", value: origin }
            ]
          },
          condition: {
            requestDomains: hosts,
            tabIds: [-1],
            resourceTypes: ["xmlhttprequest", "media", "other", "main_frame", "sub_frame"]
          }
        }
      ]
    });
    return id;
  } catch (e) {
    console.warn("[vdh] header rule failed:", e.message);
    return null;
  }
}

async function removeRule(id) {
  if (id == null) return;
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [id] });
  } catch {
    /* already gone */
  }
}

async function withRule(urls, referer, fn) {
  const id = await addRuleForHosts(urls.map(hostOf), referer);
  try {
    return await fn();
  } finally {
    await removeRule(id);
  }
}

async function clearAllRules() {
  try {
    const rules = await chrome.declarativeNetRequest.getSessionRules();
    if (rules.length) {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: rules.map((r) => r.id) });
    }
  } catch {
    /* ignore */
  }
}

// ------------------------------------------------------------ 3. offscreen document
const probeQueue = [];
let probing = 0;
let offscreenCreating = null;
async function hasOffscreen() {
  try {
    return (await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] })).length > 0;
  } catch {
    return false;
  }
}
async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  if (!offscreenCreating) {
    offscreenCreating = chrome.offscreen
      .createDocument({
        url: "offscreen.html",
        reasons: ["BLOBS"],
        justification: "Merge downloaded video segments into one file and render thumbnails"
      })
      .catch((e) => {
        if (!/single offscreen|already exists/i.test(e.message)) throw e;
      })
      .finally(() => {
        offscreenCreating = null;
      });
  }
  await offscreenCreating;
}
async function toOffscreen(msg) {
  await ensureOffscreen();
  return chrome.runtime.sendMessage({ target: "offscreen", ...msg });
}
let closeTimer = null;
function scheduleOffscreenClose() {
  clearTimeout(closeTimer);
  closeTimer = setTimeout(async () => {
    const busy = [...jobs.values()].some((j) => ["preparing", "running", "saving"].includes(j.state));
    if (!busy && probing === 0 && probeQueue.length === 0 && (await hasOffscreen())) {
      chrome.offscreen.closeDocument().catch(() => {});
    }
  }, 30000);
}

// ------------------------------------------------------------ 4. HLS preparation
function checkEncryption(segments) {
  for (const s of segments) {
    if (!s.key) continue;
    if (s.key.method !== "AES-128") throw new Error(`Encrypted stream (${s.key.method}) is not supported`);
    if (s.key.keyformat !== "identity" || !s.key.uri) {
      throw new Error("DRM-protected stream (non-identity key format) is not supported");
    }
  }
}

/** Resolve a master/media URL to a media playlist and collect every host a download will touch. */
async function prepareHls(url, referer, { lowest = false } = {}) {
  let mediaUrl = url;
  let codecs = "";
  let text = await withRule([url], referer, () => HLS.fetchText(url, swFetch));
  if (HLS.isMaster(text)) {
    const vs = HLS.parseMaster(text, url).variants.filter((v) => !v.audioOnly);
    if (!vs.length) throw new Error("Master playlist has no video variants");
    const v = lowest ? vs[vs.length - 1] : vs[0];
    mediaUrl = v.url;
    codecs = v.codecs;
    text = await withRule([mediaUrl], referer, () => HLS.fetchText(mediaUrl, swFetch));
  }
  const pl = HLS.parseMedia(text, mediaUrl);
  if (!pl.segments.length) throw new Error("Playlist has no segments");
  checkEncryption(pl.segments);

  const hosts = new Set([hostOf(mediaUrl)]);
  for (const s of pl.segments) {
    hosts.add(hostOf(s.url));
    if (s.map) hosts.add(hostOf(s.map.url));
    if (s.key && s.key.uri) hosts.add(hostOf(s.key.uri));
  }
  return {
    mediaUrl,
    codecs,
    hosts: [...hosts].filter(Boolean),
    duration: pl.duration,
    segmentCount: pl.segments.length,
    live: !pl.endList && pl.playlistType !== "VOD",
    segmentUrls: pl.segments.map((s) => s.url)
  };
}

// ------------------------------------------------------------ 4b. DASH preparation
async function fetchMpd(url) {
  const r = await swFetch(url);
  if (!r.ok) throw new Error(`HTTP ${r.status} for manifest`);
  const t = await r.text();
  if (!/<MPD[\s>]/.test(t)) throw new Error("Response is not a DASH manifest");
  return t;
}

function segHosts(segs) {
  const hosts = new Set();
  for (const s of segs) {
    hosts.add(hostOf(s.url));
    if (s.map) hosts.add(hostOf(s.map.url));
  }
  return [...hosts].filter(Boolean);
}

/** Re-read the manifest (segment URLs may be signed/expiring) and pick the requested representations. */
async function prepareDash(url, referer, { repId, audioRepId, audioOnly, includeAudio, mpdText, mpdBase }) {
  const text = mpdText || (await withRule([url], referer, () => fetchMpd(url)));
  const m = DASH.parse(text, mpdBase || url);
  if (m.live) throw new Error("Live DASH streams are not supported");
  const tracks = [];
  if (audioOnly) {
    const a = m.audio.find((r) => r.id === repId) || m.audio[0];
    if (!a) throw new Error(m.drm ? "DRM-protected stream: can't be downloaded" : "No audio track in manifest");
    tracks.push({ role: "audio", segments: a.segments, codecs: a.codecs });
  } else {
    const v = m.video.find((r) => r.id === repId) || m.video[0];
    if (!v) throw new Error(m.drm ? "DRM-protected stream (Widevine/PlayReady): can't be downloaded" : "No video track in manifest");
    tracks.push({ role: "video", segments: v.segments, codecs: v.codecs });
    if (includeAudio) {
      const a = m.audio.find((r) => r.id === audioRepId) || DASH.pickAudio(m, v);
      if (a) tracks.push({ role: "audio", segments: a.segments, codecs: a.codecs });
    }
  }
  return { tracks, hosts: segHosts(tracks.flatMap((t) => t.segments)), segmentCount: tracks.reduce((n, t) => n + t.segments.length, 0) };
}

// ------------------------------------------------------------ 5. analysis + thumbnail probe queue
function enqueueAnalysis(tabId, url) {
  probeQueue.push({ tabId, url });
  pumpProbes();
}
function pumpProbes() {
  while (probing < 3 && probeQueue.length) {
    const t = probeQueue.shift();
    probing++;
    analyzeItem(t.tabId, t.url)
      .catch((e) => console.warn("[vdh] analyze failed:", e.message))
      .finally(() => {
        probing--;
        pumpProbes();
        if (!probing && !probeQueue.length) scheduleOffscreenClose();
      });
  }
}

async function analyzeItem(tabId, url) {
  const map = await getTabMap(tabId);
  const item = map.get(url);
  if (!item) return;

  if (item.kind === "mse") {
    await patchItem(tabId, url, { analyzed: true });
    return;
  }

  let probeReq = null;
  if (item.kind === "dash") {
    try {
      const text = item.mpdText || (await withRule([url], item.referer, () => fetchMpd(url)));
      const m = DASH.parse(text, item.mpdBase || url);
      if (m.live) throw new Error("Live DASH streams are not supported");
      if (!m.video.length && !m.audio.length) {
        throw new Error(m.drm ? "DRM-protected stream (Widevine/PlayReady): can't be downloaded" : "No playable tracks in manifest");
      }
      const variants = m.video.map((r) => {
        const a = DASH.pickAudio(m, r);
        return {
          url,
          repId: r.id,
          audioRepId: a ? a.id : null,
          audioUrl: a ? url + "#audio" : null,
          label: r.label,
          width: r.width,
          height: r.height,
          bandwidth: r.bandwidth,
          codecs: r.codecs,
          audioOnly: false
        };
      });
      if (m.audio.length) {
        variants.push({ url, repId: m.audio[0].id, audioRepId: null, audioUrl: null, label: "Audio only", width: 0, height: 0, bandwidth: m.audio[0].bandwidth, codecs: m.audio[0].codecs, audioOnly: true });
      }
      await rememberSegments(tabId, [...m.video, ...m.audio].flatMap((r) => r.segments.map((x) => x.url)).filter((u) => u !== url));
      await patchItem(tabId, url, { analyzed: true, variants, duration: m.duration, drmPartial: m.drm });
      const low = m.video[m.video.length - 1];
      if (low && !low.single) probeReq = { dash: low };
    } catch (e) {
      await patchItem(tabId, url, { analyzed: true, error: e.message });
      return;
    }
  }
  if (item.kind === "hls") {
    try {
      const text = await withRule([url], item.referer, () => HLS.fetchText(url, swFetch));
      const a = HLS.analyze(text, url);
      if (a.type === "master") {
        const patch = {
          analyzed: true,
          variants: a.variants.map((v) => ({
            url: v.url,
            label: v.label,
            width: v.width,
            height: v.height,
            bandwidth: v.bandwidth,
            codecs: v.codecs,
            audioUrl: v.audioUrl,
            audioOnly: v.audioOnly
          }))
        };
        await markChildren(tabId, a.variants.flatMap((v) => [v.url, v.audioUrl]));
        await patchItem(tabId, url, patch);
        const lowest = a.variants.filter((v) => !v.audioOnly).pop();
        if (lowest) probeReq = { variant: lowest.url, master: true };
      } else {
        await rememberSegments(tabId, a.segmentUrls);
        const hidden = tabChildren.get(tabId)?.has(url) || false;
        await patchItem(tabId, url, {
          analyzed: true,
          duration: a.duration,
          live: a.live,
          encrypted: a.encrypted,
          segmentCount: a.segmentCount,
          hidden
        });
        if (!hidden) probeReq = { variant: url, master: false };
      }
    } catch (e) {
      await patchItem(tabId, url, { analyzed: true, error: `Could not read playlist: ${e.message}` });
      return;
    }
  } else if (item.kind !== "dash") {
    await patchItem(tabId, url, { analyzed: true });
    probeReq = { direct: true };
  }
  if (!probeReq) return;

  // Re-read: markChildren may have hidden it meanwhile
  const cur = (await getTabMap(tabId)).get(url);
  if (!cur || cur.hidden) return;

  try {
    let res;
    if (probeReq.direct) {
      res = await withRule([url], item.referer, () => toOffscreen({ action: "probe", kind: "mp4", url }));
    } else if (probeReq.dash) {
      const segs = probeReq.dash.segments.slice(0, 1);
      res = await withRule(segHosts(segs).map((h) => `https://${h}/`), item.referer, () =>
        toOffscreen({ action: "probe", kind: "dash", segments: segs, codecs: probeReq.dash.codecs })
      );
      probeReq.master = true;
    } else {
      const prep = await prepareHls(probeReq.variant, item.referer);
      await rememberSegments(tabId, prep.segmentUrls);
      res = await withRule(prep.hosts.map((h) => `https://${h}/`), item.referer, () =>
        toOffscreen({ action: "probe", kind: "hls", url: prep.mediaUrl, codecs: prep.codecs })
      );
      if (res && res.ok) res.duration = prep.duration || cur.duration || res.duration; // probe saw one segment only
    }
    if (res && res.ok) {
      const patch = { probed: true, thumb: res.thumb || "" };
      if (res.duration && !probeReq.dash) patch.duration = res.duration; // a DASH probe decodes one segment
      if (!probeReq.master) {
        if (res.width) patch.width = res.width;
        if (res.height) patch.height = res.height;
      }
      await patchItem(tabId, url, patch);
    } else {
      await patchItem(tabId, url, { probed: true });
    }
  } catch (e) {
    await patchItem(tabId, url, { probed: true });
    console.warn("[vdh] probe failed:", e.message);
  }
}

// ------------------------------------------------------------ 6. history (chrome.storage.local)
let histChain = Promise.resolve();
function withHistory(fn) {
  const p = histChain.then(async () => {
    const { history = [] } = await chrome.storage.local.get("history");
    const result = await fn(history);
    await chrome.storage.local.set({ history: history.slice(0, MAX_HISTORY) });
    return result;
  });
  histChain = p.catch(() => {});
  return p;
}
const histUpsert = (entry) =>
  withHistory((h) => {
    const i = h.findIndex((e) => e.id === entry.id);
    if (i >= 0) h.splice(i, 1);
    h.unshift(entry);
  }).then(notify);
const histPatch = (id, patch) =>
  withHistory((h) => {
    const e = h.find((x) => x.id === id);
    if (e) Object.assign(e, patch);
  }).then(notify);
const histRemove = (id) =>
  withHistory((h) => {
    const i = h.findIndex((e) => e.id === id);
    if (i >= 0) h.splice(i, 1);
  }).then(notify);
const histClear = () =>
  withHistory((h) => {
    h.length = 0;
  }).then(notify);

// ------------------------------------------------------------ 7. download jobs
function setJob(job, patch) {
  Object.assign(job, patch, { updatedAt: Date.now() });
  persistJobs();
  notify();
}

async function startJob(p) {
  await ready;
  const id = crypto.randomUUID();
  const historyId = p.historyId || id;
  const job = {
    id,
    historyId,
    tabId: p.tabId ?? null,
    cardKey: p.cardKey || null,
    kind: p.kind,
    title: p.title || "video",
    label: p.label || "",
    state: "preparing",
    progress: { done: 0, total: 0, bytes: 0 },
    error: null,
    note: null,
    warning: null,
    params: {
      kind: p.kind,
      url: p.url,
      audioUrl: p.audioUrl || null,
      includeAudio: p.includeAudio !== false,
      audioOnly: !!p.audioOnly,
      referer: p.referer || "",
      label: p.label || "",
      mime: p.mime || "",
      type: p.type || "",
      repId: p.repId || null,
      audioRepId: p.audioRepId || null,
      captureId: p.captureId || null,
      frameId: p.frameId ?? null,
      mpdText: p.mpdText || null,
      mpdBase: p.mpdBase || null
    },
    fromMenu: !!p.fromMenu,
    files: [],
    pendingDownloads: 0,
    stages: [],
    stageIdx: 0,
    ruleId: null,
    updatedAt: Date.now()
  };
  jobs.set(id, job);
  if (jobs.size > 50) {
    for (const [k, j] of jobs) {
      if (["done", "error", "cancelled"].includes(j.state) && jobs.size > 40) jobs.delete(k);
    }
  }
  persistJobs();

  await histUpsert({
    id: historyId,
    ts: Date.now(),
    title: job.title,
    label: job.label,
    kind: p.kind,
    status: "downloading",
    error: null,
    filename: "",
    downloadId: null,
    thumb: p.thumb || "",
    pageUrl: p.pageUrl || "",
    size: p.size || 0,
    width: p.width || 0,
    height: p.height || 0,
    request: { ...job.params }
  });

  const runner = { mp4: runDirect, hls: runHls, dash: runDash, mse: runCapture }[p.kind];
  if (!runner) failJob(job, new Error("Unsupported video type"));
  else runner(job).catch((e) => failJob(job, e));
  return { ok: true, jobId: id };
}

async function runDirect(job) {
  const p = job.params;
  const ext = extFromUrl(p.url, p.mime);
  job.ruleId = await addRuleForHosts([hostOf(p.url)], p.referer);
  if (p.audioUrl && p.includeAudio) {
    // separate video-only + audio-only files (e.g. Facebook): fetch both and merge into one MP4
    await removeRule(job.ruleId);
    job.ruleId = await addRuleForHosts([hostOf(p.url), hostOf(p.audioUrl)], p.referer);
    setJob(job, { viaOffscreen: true });
    return startOffscreenJob(job, { type: "direct", tracks: [{ role: "video", url: p.url }, { role: "audio", url: p.audioUrl }] }, 0);
  }
  if (settingsRef.toMp4 && !MP4_NATIVE.has(ext)) {
    // WebM / MKV / MOV ...: fetch it and remux to MP4 in the offscreen worker
    setJob(job, { viaOffscreen: true });
    return startOffscreenJob(job, { type: "direct", tracks: [{ role: "video", url: p.url }] }, 0);
  }
  const filename = buildFilename(job.title, job.label, ext === "m4v" ? "mp4" : ext);
  setJob(job, { state: "saving", note: "Downloading in the browser — see the downloads list for progress" });
  const downloadId = await chrome.downloads.download({
    url: p.url,
    filename,
    saveAs: !!settingsRef.saveAs,
    conflictAction: "uniquify"
  });
  job.pendingDownloads = 1;
  dlMap.set(downloadId, { jobId: job.id, direct: true });
  persistJobs();
  histPatch(job.historyId, { downloadId });
  reconcileDownload(downloadId);
}

async function runHls(job) {
  const p = job.params;
  const main = await prepareHls(p.url, p.referer);
  const tracks = [{ role: p.audioOnly ? "audio" : "video", mediaUrl: main.mediaUrl, codecs: main.codecs }];
  let hosts = main.hosts;
  let total = main.segmentCount;
  const note = main.live ? "Live stream: only the segments currently in the playlist are saved" : null;
  if (p.audioUrl && p.includeAudio && !p.audioOnly) {
    try {
      const a = await prepareHls(p.audioUrl, p.referer);
      tracks.push({ role: "audio", mediaUrl: a.mediaUrl, codecs: a.codecs });
      hosts = hosts.concat(a.hosts);
      total += a.segmentCount;
    } catch (e) {
      job.warning = "Separate audio track skipped: " + e.message;
    }
  } else if (p.audioUrl && !p.audioOnly) {
    job.warning = "This stream keeps audio in a separate track, which was not requested";
  }
  job.ruleId = await addRuleForHosts(hosts, p.referer);
  setJob(job, { note, viaOffscreen: true });
  await startOffscreenJob(job, { type: "hls", tracks }, total);
}

async function runDash(job) {
  const p = job.params;
  const prep = await prepareDash(p.url, p.referer, {
    repId: p.repId,
    audioRepId: p.audioRepId,
    audioOnly: p.audioOnly,
    includeAudio: p.includeAudio,
    mpdText: p.mpdText,
    mpdBase: p.mpdBase
  });
  job.ruleId = await addRuleForHosts(prep.hosts, p.referer);
  setJob(job, { viaOffscreen: true });
  await startOffscreenJob(job, { type: "dash", tracks: prep.tracks }, prep.segmentCount);
}

async function startOffscreenJob(job, spec, total) {
  setJob(job, { state: "running", progress: { phase: spec.tracks[0].role, done: 0, total, bytes: 0 } });
  const r = await toOffscreen({ action: "job", jobId: job.id, toMp4: !!settingsRef.toMp4, ...spec });
  if (!r || !r.ok) throw new Error((r && r.error) || "Download worker did not respond");
}

/** Captured MSE stream: the page's content script exports it into a hidden extension frame. */
async function runCapture(job) {
  const p = job.params;
  if (job.tabId == null) throw new Error("Captured streams can only be saved from their tab (play the video again)");
  setJob(job, { state: "running", progress: { phase: "export", done: 0, total: 0, bytes: 0 } });
  const base = buildFilename(job.title, job.label, "x").slice(0, -2);
  const r = await chrome.tabs.sendMessage(
    job.tabId,
    { vdhCapture: true, action: "mseSave", captureId: p.captureId, jobId: job.id, filename: base, toMp4: !!settingsRef.toMp4, saveAs: !!settingsRef.saveAs },
    { frameId: p.frameId || 0 }
  );
  if (!r || !r.ok) throw new Error((r && r.error) || "The page did not respond (reload it and play the video again)");
}

async function onJobDone(m) {
  const job = jobs.get(m.jobId);
  if (!job || job.state === "cancelled") {
    toOffscreen({ action: "revoke", jobId: m.jobId }).catch(() => {});
    return;
  }
  try {
    if (m.warning) job.warning = m.warning;
    setJob(job, { state: "saving" });
    job.pendingDownloads = m.files.length;
    for (const [i, f] of m.files.entries()) {
      const filename = buildFilename(job.title, job.label, f.ext, f.suffix || "");
      const downloadId = await chrome.downloads.download({
        url: f.blobUrl,
        filename,
        saveAs: !!settingsRef.saveAs && i === 0,
        conflictAction: "uniquify"
      });
      dlMap.set(downloadId, { jobId: job.id, blobUrl: f.blobUrl, main: i === 0 });
      persistJobs();
      if (i === 0) histPatch(job.historyId, { downloadId });
      reconcileDownload(downloadId);
    }
  } catch (e) {
    failJob(job, e);
  }
}

async function onCaptureSaved(m) {
  const job = jobs.get(m.jobId);
  if (!job || job.state === "cancelled") return;
  if (m.warning) job.warning = m.warning;
  const ids = m.downloadIds || [];
  if (!ids.length) {
    // saved through a plain link: the browser owns it from here
    await finishJob(job, null, m.bytes);
    return;
  }
  setJob(job, { state: "saving" });
  job.pendingDownloads = ids.length;
  ids.forEach((id, i) => {
    dlMap.set(id, { jobId: job.id, capture: true, main: i === 0 });
    if (i === 0) histPatch(job.historyId, { downloadId: id });
    reconcileDownload(id);
  });
  persistJobs();
}

async function finishJob(job, downloadId, knownSize = 0) {
  await removeRule(job.ruleId);
  job.ruleId = null;
  let filename = "";
  let size = knownSize;
  if (downloadId != null) {
    try {
      const [d] = await chrome.downloads.search({ id: downloadId });
      if (d) {
        filename = d.filename;
        size = d.fileSize || d.totalBytes || 0;
      }
    } catch {
      /* ignore */
    }
  }
  if (job.kind === "mse" && job.tabId != null) {
    chrome.tabs.sendMessage(job.tabId, { vdhCapture: true, action: "mseCleanup", jobId: job.id }, { frameId: job.params.frameId || 0 }).catch(() => {});
  }
  setJob(job, { state: "done" });
  if (job.fromMenu) toast("Video saved", (filename ? filename.split(/[\\/]/).pop() : job.title) + (job.warning ? "\n" + job.warning : ""));
  await histPatch(job.historyId, { status: "complete", filename, downloadId, ...(size ? { size } : {}), error: null });
  scheduleOffscreenClose();
}

async function failJob(job, err) {
  if (!job || job.state === "error") return;
  const msg = (err && err.message) || String(err);
  await removeRule(job.ruleId);
  job.ruleId = null;
  setJob(job, { state: "error", error: msg });
  if (job.fromMenu) toast("Download failed", msg);
  if (job.kind === "mse" && job.tabId != null) {
    chrome.tabs.sendMessage(job.tabId, { vdhCapture: true, action: "mseCleanup", jobId: job.id }, { frameId: job.params.frameId || 0 }).catch(() => {});
  }
  await histPatch(job.historyId, { status: "error", error: msg });
  toOffscreen({ action: "revoke", jobId: job.id }).catch(() => {});
  scheduleOffscreenClose();
}

async function cancelJob(jobId) {
  const job = jobs.get(jobId);
  if (!job || ["done", "error", "cancelled"].includes(job.state)) return { ok: true };
  setJob(job, { state: "cancelled", error: "Cancelled" });
  if (job.kind === "mse" && job.tabId != null) {
    chrome.tabs.sendMessage(job.tabId, { vdhCapture: true, action: "mseCleanup", jobId }, { frameId: job.params.frameId || 0 }).catch(() => {});
  }
  await removeRule(job.ruleId);
  job.ruleId = null;
  toOffscreen({ action: "cancel", jobId }).catch(() => {});
  for (const [dlId, info] of dlMap) if (info.jobId === jobId) chrome.downloads.cancel(dlId).catch(() => {});
  await histPatch(job.historyId, { status: "cancelled", error: null });
  scheduleOffscreenClose();
  return { ok: true };
}

async function handleDownloadState(id, state, errorText) {
  if (state !== "complete" && state !== "interrupted") return;
  const info = dlMap.get(id);
  if (!info) return; // unknown, or already handled by the other path
  dlMap.delete(id);
  persistJobs();
  const job = jobs.get(info.jobId);
  if (!job) return;

  if (state === "complete") {
    if (info.main) job.mainDownloadId = id;
    job.pendingDownloads = Math.max(0, (job.pendingDownloads || 1) - 1);
    if (job.pendingDownloads === 0) {
      if (!info.direct && !info.capture) toOffscreen({ action: "revoke", jobId: job.id }).catch(() => {});
      await finishJob(job, job.mainDownloadId ?? id);
    }
  } else if (job.state !== "cancelled") {
    failJob(job, new Error("Download interrupted: " + (errorText || "unknown error")));
  }
}

chrome.downloads.onChanged.addListener(async (delta) => {
  await ready;
  if (delta.state) handleDownloadState(delta.id, delta.state.current, delta.error && delta.error.current);
});

// A very small file can finish before we registered its id; look at the state once right after creating it.
async function reconcileDownload(id) {
  try {
    const [d] = await chrome.downloads.search({ id });
    if (d && d.state !== "in_progress") handleDownloadState(id, d.state, d.error);
  } catch {
    /* ignore */
  }
}

// If the offscreen worker vanished mid-job (browser killed it), don't leave the UI spinning forever.
async function reapDeadJobs() {
  const running = [...jobs.values()].filter(
    (j) => j.state === "running" && j.viaOffscreen && Date.now() - j.updatedAt > 15000
  );
  if (running.length && !(await hasOffscreen())) {
    for (const j of running) await failJob(j, new Error("Download was interrupted"));
  }
}

// ------------------------------------------------------------ 8. page rescan (all frames)
async function rescanTab(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ["content.js"] });
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => (window.__vdhScan ? window.__vdhScan(true) : 0)
    });
  } catch {
    /* restricted page (chrome://, Web Store, PDF viewer ...) */
  }
}

// ------------------------------------------------------------ 9. message router
function publicJob(j) {
  const { params, stages, ruleId, ...rest } = j; // eslint-disable-line no-unused-vars
  return { ...rest, stageCount: (stages || []).length };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target === "offscreen") return; // not for us

  const handle = async () => {
    await ready;

    // ---- messages coming from the offscreen worker
    if (msg.target === "background") {
      const job = jobs.get(msg.jobId);
      switch (msg.action) {
        case "jobProgress":
          if (job && job.state === "running") {
            Object.assign(job, {
              progress: { phase: msg.phase, done: msg.done, total: msg.total, bytes: msg.bytes },
              updatedAt: Date.now()
            });
            notify();
          }
          return { ok: true };
        case "jobDone":
          await onJobDone(msg);
          return { ok: true };
        case "captureSaved":
          await onCaptureSaved(msg);
          return { ok: true };
        case "jobError":
          if (job && job.state !== "cancelled") await failJob(job, new Error(msg.error));
          return { ok: true };
      }
      return { ok: false };
    }

    switch (msg.action) {
      case "addFromContent": {
        const tabId = sender.tab && sender.tab.id;
        if (tabId == null) return { ok: false };
        const ex = tabExtras.get(tabId) || { players: new Map(), pageImage: "" };
        tabExtras.set(tabId, ex);
        for (const pl of msg.players || []) ex.players.set(pl.id, pl);
        if (msg.pageImage && sender.frameId === 0) ex.pageImage = msg.pageImage;
        for (const v of msg.videos || []) await addMedia(tabId, { ...v, source: "dom" });
        return { ok: true };
      }

      case "mseUpdate": {
        // streams captured from MediaSource players (mse-hook.js) in one frame
        const tabId = sender.tab && sender.tab.id;
        if (tabId == null) return { ok: false };
        for (const st of msg.streams || []) {
          const hasAudio = st.tracks.some((t) => t.role === "audio" || /mp4a|opus|vorbis|ac-3|ec-3/.test(t.mime));
          const hasVideo = st.tracks.some((t) => t.role === "video");
          await addMedia(tabId, {
            url: `mse:${msg.pageUrl}#${sender.frameId || 0}-${st.id}`,
            kind: "mse",
            captureId: st.id,
            frameId: sender.frameId || 0,
            size: st.bytes,
            duration: st.duration,
            buffered: st.buffered,
            width: st.width,
            height: st.height,
            poster: st.poster,
            thumb: st.thumb,
            tracksDesc: hasVideo && hasAudio ? "video+audio" : hasVideo ? "video" : "audio",
            limitHit: st.limitHit,
            error: st.encrypted ? "DRM-protected video: it can't be downloaded" : undefined,
            referer: msg.pageUrl,
            source: "mse"
          });
        }
        return { ok: true };
      }

      case "siteVideos": {
        // progressive MP4 links / DASH manifests found in Facebook / Instagram page data (mse-hook.js)
        const tabId = sender.tab && sender.tab.id;
        if (tabId == null) return { ok: false };
        for (const v of msg.videos || []) await addSiteVideo(tabId, v, msg.pageUrl);
        return { ok: true };
      }

      case "mseTurbo":
        try {
          await chrome.tabs.sendMessage(msg.tabId, { vdhCapture: true, action: "mseTurbo", captureId: msg.captureId }, { frameId: msg.frameId || 0 });
        } catch {
          return { ok: false, error: "Reload the page first" };
        }
        return { ok: true };

      case "rescan":
        await rescanTab(msg.tabId);
        return { ok: true };

      case "getState": {
        await reapDeadJobs();
        const map = await getTabMap(msg.tabId);
        const ex = tabExtras.get(msg.tabId) || { players: new Map(), pageImage: "" };
        let tab = null;
        try {
          tab = await chrome.tabs.get(msg.tabId);
        } catch {
          /* closed */
        }
        return {
          videos: [...map.values()].filter((v) => !v.hidden),
          players: [...ex.players.values()],
          pageImage: ex.pageImage,
          title: (tab && tab.title) || "",
          pageUrl: (tab && tab.url) || "",
          jobs: [...jobs.values()].map(publicJob),
          settings: settingsRef
        };
      }

      case "startDownload": {
        let title = msg.title;
        let pageUrl = msg.pageUrl;
        if (msg.tabId != null && (!title || !pageUrl)) {
          try {
            const t = await chrome.tabs.get(msg.tabId);
            title = title || t.title;
            pageUrl = pageUrl || t.url;
          } catch {
            /* ignore */
          }
        }
        let extra = {};
        if (msg.kind === "dash" && !msg.mpdText && msg.tabId != null) {
          const it = (await getTabMap(msg.tabId)).get(msg.url);
          if (it && it.mpdText) extra = { mpdText: it.mpdText, mpdBase: it.mpdBase };
        }
        return startJob({ ...msg, ...extra, title, pageUrl });
      }

      case "cancelJob":
        return cancelJob(msg.jobId);

      case "clear":
        resetTab(msg.tabId);
        return { ok: true };

      case "getHistory": {
        const { history = [] } = await chrome.storage.local.get("history");
        return { history };
      }
      case "redownload": {
        const { history = [] } = await chrome.storage.local.get("history");
        const e = history.find((x) => x.id === msg.id);
        if (!e) return { ok: false, error: "History entry not found" };
        return startJob({
          ...e.request,
          kind: e.kind,
          title: e.title,
          thumb: e.thumb,
          pageUrl: e.pageUrl,
          size: e.size,
          width: e.width,
          height: e.height,
          historyId: e.id,
          tabId: null
        });
      }
      case "deleteHistory":
        await histRemove(msg.id);
        return { ok: true };
      case "clearHistory":
        await histClear();
        return { ok: true };
      case "showInFolder":
        if (msg.downloadId != null) chrome.downloads.show(msg.downloadId);
        return { ok: true };

      case "setSettings":
        Object.assign(settingsRef, msg.settings || {});
        await chrome.storage.local.set({ settings: settingsRef });
        notify();
        return { ok: true };

      default:
        return { ok: false, error: "Unknown action" };
    }
  };

  handle()
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: (err && err.message) || String(err) }));
  return true;
});

// ------------------------------------------------------------ 9b. site data (Facebook / Instagram)
async function addSiteVideo(tabId, v, pageUrl) {
  const group = "site:" + v.id;
  const common = { kind: "mp4", referer: pageUrl, source: "site", group, duration: v.duration || 0, poster: v.thumb || "", type: "video/mp4" };
  if (v.hd) await addMedia(tabId, { ...common, url: v.hd, label: "HD", hintHeight: v.height || 720 });
  if (v.sd) await addMedia(tabId, { ...common, url: v.sd, label: "SD", hintHeight: Math.min(v.height || 360, 480) || 360 });
  if (v.dash) {
    let h = 0;
    for (const c of String(v.id)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    await addMedia(tabId, {
      url: `${pageUrl.split("#")[0]}#vdh-dash-${h.toString(36)}`,
      kind: "dash",
      referer: pageUrl,
      source: "site",
      mpdText: v.dash,
      mpdBase: pageUrl,
      duration: v.duration || 0,
      poster: v.thumb || ""
    });
  }
}

// ------------------------------------------------------------ 9c. right-click "Download video"
const MENU_ID = "vdh-download-video";
function createMenu() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: "Download video as MP4",
      contexts: ["video", "audio", "page", "frame", "link", "image", "selection"]
    });
  });
}

function toast(title, message) {
  try {
    chrome.notifications.create({ type: "basic", iconUrl: "icons/icon128.png", title, message: String(message || "").slice(0, 250) });
  } catch {
    /* notifications unavailable */
  }
}

const kindOfUrl = (u) => {
  let p = u;
  try {
    p = new URL(u).pathname;
  } catch {
    /* keep */
  }
  return HLS_EXT.test(p) ? "hls" : DASH_EXT.test(p) ? "dash" : "mp4";
};
const heightOfItem = (it) => it.height || it.hintHeight || 0;

/** Turn a detected item into startJob() parameters for its best quality. */
function jobFromItem(it, map) {
  if (it.kind === "hls") {
    const v = (it.variants || []).find((x) => !x.audioOnly);
    return v
      ? { kind: "hls", url: v.url, audioUrl: v.audioUrl, label: v.label, height: v.height }
      : { kind: "hls", url: it.url, label: it.height ? it.height + "p" : "" };
  }
  if (it.kind === "dash") {
    const v = (it.variants || []).find((x) => !x.audioOnly);
    return { kind: "dash", url: it.url, repId: v && v.repId, audioRepId: v && v.audioRepId, label: v ? v.label : "", mpdText: it.mpdText, mpdBase: it.mpdBase };
  }
  if (it.kind === "mse") return { kind: "mse", url: it.url, captureId: it.captureId, frameId: it.frameId, label: it.height ? it.height + "p" : "" };
  // MP4: choose the best file of the same video (same group)
  let best = it;
  if (it.group) {
    for (const x of map.values()) {
      if (x.kind !== "mp4" || x.hidden || x.error || x.group !== it.group) continue;
      if (heightOfItem(x) > heightOfItem(best) || (heightOfItem(x) === heightOfItem(best) && (x.size || 0) > (best.size || 0))) best = x;
    }
  }
  const h = heightOfItem(best);
  return { kind: "mp4", url: best.url, audioUrl: best.audioUrl || null, mime: best.type || "", label: h ? h + "p" : best.label || "", height: h };
}

async function resolveClicked(tabId, frameId, info, video) {
  const map = await getTabMap(tabId);
  const items = [...map.values()].filter((x) => !x.hidden && !x.error);

  // 1) the element itself points at a real file / playlist
  const urls = [info.srcUrl, video && video.src, ...((video && video.sources) || [])].filter((u) => u && /^https?:/i.test(u));
  for (const u of urls) {
    const known = map.get(u);
    if (known) return jobFromItem(known, map);
    if (/\.(mp4|webm|mov|m4v|mkv|m3u8|mpd)(\?|#|$)/i.test(u) || (info.mediaType === "video" && u === info.srcUrl)) {
      return { kind: kindOfUrl(u), url: u };
    }
  }

  // 2) a detected stream of the same length (blob: players, Facebook ...)
  const dur = (video && video.duration) || 0;
  const pref = (x) => (x.kind === "dash" ? 5 : x.kind === "hls" ? 4 : x.source === "site" ? 3 : x.kind === "mp4" && x.audioUrl ? 3 : x.kind === "mp4" ? 2 : 0);
  const streams = items.filter((x) => x.kind !== "mse");
  const close = (d) => dur > 0 && d > 0 && Math.abs(d - dur) <= Math.max(1.5, dur * 0.02);
  let cands = streams.filter((x) => close(x.duration));
  if (!cands.length && dur > 0) cands = streams.filter((x) => !x.duration && x.source !== "dom" && pref(x) >= 3 && streams.length === 1);
  if (!cands.length && !dur && streams.length === 1) cands = streams;
  if (cands.length) {
    cands.sort((a, b) => pref(b) - pref(a) || heightOfItem(b) - heightOfItem(a) || (b.ts || 0) - (a.ts || 0));
    return jobFromItem(cands[0], map);
  }

  // 3) what the player itself loaded (MediaSource capture) in that frame
  const caps = items.filter((x) => x.kind === "mse" && (x.frameId || 0) === frameId);
  const capsAny = caps.length ? caps : items.filter((x) => x.kind === "mse");
  if (capsAny.length) {
    capsAny.sort((a, b) => (close(b.duration) ? 1 : 0) - (close(a.duration) ? 1 : 0) || (b.size || 0) - (a.size || 0));
    return jobFromItem(capsAny[0], map);
  }

  // 4) only one thing on the page at all
  if (streams.length) {
    streams.sort((a, b) => pref(b) - pref(a) || heightOfItem(b) - heightOfItem(a));
    return jobFromItem(streams[0], map);
  }
  return null;
}

async function onMenuClick(info, tab) {
  if (info.menuItemId !== MENU_ID || !tab || tab.id == null) return;
  await ready;
  const tabId = tab.id;
  const frameId = info.frameId || 0;
  const ask = async (fid) => {
    try {
      return await chrome.tabs.sendMessage(tabId, { vdhClicked: true }, { frameId: fid });
    } catch {
      return null;
    }
  };
  let clicked = await ask(frameId);
  if ((!clicked || !clicked.video) && frameId !== 0) clicked = (await ask(0)) || clicked;
  if (!clicked) {
    await rescanTab(tabId);
    clicked = await ask(frameId);
  }
  const video = clicked && clicked.video;
  if (video && video.blob && /facebook|instagram/.test(tab.url || "")) {
    chrome.tabs.sendMessage(tabId, { vdhRescanSite: true }, { frameId: 0 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 400));
  }
  const target = await resolveClicked(tabId, frameId, info, video);
  if (!target) {
    const drm = [...(await getTabMap(tabId)).values()].some((x) => /DRM/.test(x.error || ""));
    if (drm) toast("Can't download this video", "It is DRM-protected (encrypted by the site).");
    else toast("No video found", "Play the video for a moment, then right-click it again.");
    return;
  }
  const r = await startJob({
    ...target,
    tabId,
    cardKey: "menu:" + target.url,
    title: tab.title,
    pageUrl: tab.url,
    referer: tab.url,
    includeAudio: settingsRef.includeAudio !== false,
    thumb: (video && (video.frame || video.poster)) || "",
    width: (video && video.width) || 0,
    height: target.height || (video && video.height) || 0,
    fromMenu: true
  });
  if (r && r.ok) {
    toast("Downloading video…", (tab.title || "video") + (target.kind === "mse" ? " (what the player has loaded)" : ""));
  }
}

chrome.contextMenus.onClicked.addListener((info, tab) => onMenuClick(info, tab).catch((e) => toast("Download failed", e.message)));

// ------------------------------------------------------------ 10. lifecycle
chrome.runtime.onInstalled.addListener(createMenu);
chrome.runtime.onStartup.addListener(createMenu);
chrome.runtime.onInstalled.addListener(clearAllRules);
chrome.runtime.onStartup.addListener(async () => {
  await clearAllRules();
  await ready;
  for (const j of jobs.values()) {
    if (["preparing", "running", "saving"].includes(j.state)) {
      j.state = "error";
      j.error = "Interrupted by browser restart";
    }
  }
  persistJobs();
});
