// ============================================================
// Video Download Helper — background service worker
// ============================================================

// ---------- state ----------
// tabId -> Map(url -> { url, kind: 'mp4'|'hls'|'blob', size, type, source, ts })
const mediaByTab = new Map();

const HLS_EXT = /\.m3u8(\?|#|$)/i;
const MP4_EXT = /\.(mp4|webm|mov|m4v|mkv)(\?|#|$)/i;
const TS_EXT  = /\.ts(\?|#|$)/i;

function bucket(tabId) {
  if (!mediaByTab.has(tabId)) mediaByTab.set(tabId, new Map());
  return mediaByTab.get(tabId);
}

function isVideoUrl(url, ct) {
  if (ct && /^(video\/|application\/(vnd\.apple\.mpegurl|x-mpegurl))/i.test(ct)) return true;
  if (HLS_EXT.test(url) || MP4_EXT.test(url)) return true;
  return false;
}

function updateBadge(tabId) {
  const n = bucket(tabId).size;
  chrome.action.setBadgeText({ tabId, text: n ? String(n) : "" });
  chrome.action.setBadgeBackgroundColor({ tabId, color: "#1a73e8" });
}

// ---------- network sniff ----------
chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0) return;
    const headers = details.responseHeaders || [];
    const ct  = headers.find(h => h.name.toLowerCase() === "content-type")?.value || "";
    const cl  = headers.find(h => h.name.toLowerCase() === "content-length")?.value;
    const url = details.url;

    // Ignore .ts fragments — we want the manifest / progressive file
    if (TS_EXT.test(url)) return;
    if (!isVideoUrl(url, ct)) return;

    const size = cl ? parseInt(cl, 10) : 0;
    if (size && size < 100 * 1024) return; // skip tiny (ads/sprites)

    const kind = HLS_EXT.test(url) || /mpegurl/i.test(ct) ? "hls" : "mp4";
    bucket(details.tabId).set(url, {
      url,
      kind,
      size,
      type: ct || (kind === "hls" ? "application/x-mpegurl" : "video/*"),
      source: "network",
      ts: Date.now()
    });
    updateBadge(details.tabId);
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders"]
);

// Clean up per-tab state
chrome.tabs.onRemoved.addListener((id) => mediaByTab.delete(id));
chrome.tabs.onUpdated.addListener((id, ch) => {
  if (ch.status === "loading" && ch.url) {
    mediaByTab.delete(id);
    chrome.action.setBadgeText({ tabId: id, text: "" });
  }
});

// ---------- HLS manifest parsing ----------
async function parseHlsInTab(tabId, m3u8Url) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: async (manifestUrl) => {
      try {
        const resp = await fetch(manifestUrl, { credentials: "include" });
        if (!resp.ok) return { ok: false, error: "manifest fetch " + resp.status };
        const text = await resp.text();
        const baseUrl = new URL(manifestUrl, location.href);
        return { ok: true, text, baseUrl: baseUrl.href };
      } catch (e) {
        return { ok: false, error: String(e) };
      }
    },
    args: [m3u8Url]
  }).catch((e) => [{ result: { ok: false, error: String(e) } }]);

  if (!result?.ok) return { ok: false, error: result?.error };

  const lines = result.text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      const attr = line.slice("#EXT-X-STREAM-INF:".length);
      const res = /RESOLUTION=(\d+)x(\d+)/.exec(attr);
      const bw  = /BANDWIDTH=(\d+)/.exec(attr);
      const next = lines[i + 1];
      if (next && !next.startsWith("#")) {
        variants.push({
          label: res ? `${res[1]}×${res[2]}` : (bw ? `${Math.round(bw[1] / 1000)} kbps` : "variant"),
          height: res ? parseInt(res[2], 10) : 0,
          bandwidth: bw ? parseInt(bw[1], 10) : 0,
          url: new URL(next, result.baseUrl).href
        });
      }
    }
  }
  return { ok: true, variants: variants.length ? variants : [{ label: "default", url: m3u8Url }] };
}

// ---------- Download HLS as a single merged file ----------
// Reads the media playlist, fetches every .ts in the tab context,
// concatenates to a Blob, triggers download from inside the tab.
async function downloadHlsMerged(tabId, mediaPlaylistUrl, filename, variantLabel) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: async (playlistUrl, label) => {
      try {
        const resp = await fetch(playlistUrl, { credentials: "include" });
        if (!resp.ok) return { ok: false, error: "playlist " + resp.status };
        const text = await resp.text();
        const base = new URL(playlistUrl, location.href).href;

        const segUrls = text.split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith("#"))
          .map((l) => new URL(l, base).href);

        if (!segUrls.length) return { ok: false, error: "no segments" };

        const parts = [];
        for (const u of segUrls) {
          const r = await fetch(u, { credentials: "include" });
          if (!r.ok) return { ok: false, error: "seg " + u + " -> " + r.status };
          parts.push(await r.arrayBuffer());
        }

        const blob = new Blob(parts, { type: "video/mp2t" });
        const objUrl = URL.createObjectURL(blob);
        return { ok: true, dataUrl: objUrl, size: blob.size, label };
      } catch (e) {
        return { ok: false, error: String(e) };
      }
    },
    args: [mediaPlaylistUrl, variantLabel || "video"]
  }).catch((e) => [{ result: { ok: false, error: String(e) } }]);

  if (!result?.ok) return result;

  // Object URLs are scoped to the tab's origin — trigger the save from inside the tab.
  await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: async (url, name) => {
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    },
    args: [result.dataUrl, filename]
  });

  return { ok: true, filename, bytes: result.size };
}

// ---------- Thumbnail generator ----------
async function makeThumbnail(tabId, url) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: async (src) => {
      return new Promise((resolve) => {
        const v = document.createElement("video");
        v.crossOrigin = "anonymous";
        v.muted = true;
        v.preload = "metadata";
        v.src = src;

        const cleanup = () => { v.remove(); };

        v.addEventListener("loadeddata", () => {
          try { v.currentTime = Math.min(1, (v.duration || 0) / 4); }
          catch { /* ignore */ }
        }, { once: true });

        v.addEventListener("seeked", () => {
          try {
            const c = document.createElement("canvas");
            c.width = 160;
            c.height = Math.round(160 * (v.videoHeight / v.videoWidth || 0.56));
            c.getContext("2d").drawImage(v, 0, 0, c.width, c.height);
            const data = c.toDataURL("image/jpeg", 0.7);
            cleanup();
            resolve({ ok: true, data });
          } catch (e) {
            cleanup(); resolve({ ok: false, error: String(e) });
          }
        }, { once: true });

        v.addEventListener("error", () => {
          cleanup(); resolve({ ok: false, error: "load error" });
        }, { once: true });

        setTimeout(() => {
          cleanup(); resolve({ ok: false, error: "timeout" });
        }, 8000);
      });
    },
    args: [url]
  }).catch((e) => [{ result: { ok: false, error: String(e) } }]);
  return result;
}

// ---------- Right-click context menu ----------
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: "vdh-save-video",
    title: "Save video (Video Download Helper)",
    contexts: ["video", "link", "page"]
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== "vdh-save-video" || !tab?.id) return;

  let target = info.srcUrl || info.linkUrl || null;
  if (!target) {
    const list = [...bucket(tab.id).values()].sort((a, b) => b.size - a.size);
    target = list[0]?.url;
  }
  if (!target) return;

  if (HLS_EXT.test(target)) {
    const parsed = await parseHlsInTab(tab.id, target);
    if (parsed.ok && parsed.variants.length) {
      const v = parsed.variants[0];
      await downloadHlsMerged(tab.id, v.url, "video.ts", v.label);
      return;
    }
  }
  chrome.downloads.download({ url: target, saveAs: true });
});

// ---------- Messages ----------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === "getVideos") {
    const list = [...bucket(msg.tabId).values()].sort((a, b) => b.size - a.size);
    sendResponse({ videos: list });
    return true;
  }
  if (msg.action === "download") {
    chrome.downloads.download(
      { url: msg.url, filename: msg.filename || "video.mp4", saveAs: true, conflictAction: "uniquify" },
      (id) => sendResponse({ ok: !chrome.runtime.lastError, id, error: chrome.runtime.lastError?.message })
    );
    return true;
  }
  if (msg.action === "parseHls") {
    parseHlsInTab(msg.tabId, msg.url).then(sendResponse);
    return true;
  }
  if (msg.action === "downloadHls") {
    downloadHlsMerged(msg.tabId, msg.url, msg.filename || "video.ts", msg.label).then(sendResponse);
    return true;
  }
  if (msg.action === "addFromContent") {
    const tabId = sender.tab?.id;
    if (tabId == null) return;
    const b = bucket(tabId);
    for (const v of msg.videos) b.set(v.url, { ...v, ts: Date.now() });
    updateBadge(tabId);
    sendResponse({ ok: true });
    return true;
  }
  if (msg.action === "getThumbnail") {
    makeThumbnail(msg.tabId, msg.url).then(sendResponse);
    return true;
  }
  if (msg.action === "clear") {
    mediaByTab.delete(msg.tabId);
    chrome.action.setBadgeText({ tabId: msg.tabId, text: "" });
    sendResponse({ ok: true });
    return true;
  }
});
