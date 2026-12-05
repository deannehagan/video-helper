// Per-tab map of detected media URLs -> metadata
const mediaByTab = new Map(); // tabId -> Map(url -> {url, size, type, source, ts})

function getBucket(tabId) {
  if (!mediaByTab.has(tabId)) mediaByTab.set(tabId, new Map());
  return mediaByTab.get(tabId);
}

const VIDEO_EXT = /\.(mp4|webm|ogg|ogv|mov|m4v|mkv|flv|avi)(\?|#|$)/i;

function isLikelyVideo(url, contentType) {
  if (contentType && /^video\//i.test(contentType)) return true;
  if (VIDEO_EXT.test(url)) return true;
  return false;
}

// ---- 1. Network sniffing (works for progressive files) ----
chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0) return;

    const headers = details.responseHeaders || [];
    const ct = headers.find(h => h.name.toLowerCase() === "content-type")?.value || "";
    const cl = headers.find(h => h.name.toLowerCase() === "content-length")?.value;

    if (!isLikelyVideo(details.url, ct)) return;

    // Skip tiny stuff (ads, sprites mislabeled, etc.)
    const size = cl ? parseInt(cl, 10) : 0;
    if (size && size < 100 * 1024) return; // <100KB

    const bucket = getBucket(details.tabId);
    bucket.set(details.url, {
      url: details.url,
      size,
      type: ct || "video/*",
      source: "network",
      ts: Date.now()
    });

    updateBadge(details.tabId);
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders"]
);

function updateBadge(tabId) {
  const count = getBucket(tabId).size;
  chrome.action.setBadgeText({ tabId, text: count ? String(count) : "" });
  chrome.action.setBadgeBackgroundColor({ tabId, color: "#1a73e8" });
}

// Clean up when tab closes
chrome.tabs.onRemoved.addListener((tabId) => mediaByTab.delete(tabId));
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "loading" && changeInfo.url) {
    mediaByTab.delete(tabId);
    chrome.action.setBadgeText({ tabId, text: "" });
  }
});

// ---- 2. Messages ----
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === "getVideos") {
    const urls = [...getBucket(msg.tabId).values()]
      .sort((a, b) => b.size - a.size);
    sendResponse({ videos: urls });
    return true;
  }

  if (msg.action === "download") {
    chrome.downloads.download(
      {
        url: msg.url,
        filename: msg.filename || suggestFilename(msg.url),
        saveAs: true,
        conflictAction: "uniquify"
      },
      (id) => {
        if (chrome.runtime.lastError) {
          sendResponse({ ok: false, error: chrome.runtime.lastError.message });
        } else {
          sendResponse({ ok: true, id });
        }
      }
    );
    return true; // async
  }

  if (msg.action === "clear") {
    mediaByTab.delete(msg.tabId);
    chrome.action.setBadgeText({ tabId: msg.tabId, text: "" });
    sendResponse({ ok: true });
    return true;
  }

  if (msg.action === "addFromContent") {
    // Content script found a video (blob: or data: or src)
    const { tabId } = sender;
    if (tabId == null) return;
    const bucket = getBucket(tabId);
    for (const item of msg.videos) {
      bucket.set(item.url, { ...item, source: "dom", ts: Date.now() });
    }
    updateBadge(tabId);
    sendResponse({ ok: true });
    return true;
  }

  if (msg.action === "downloadBlob") {
  downloadBlobInTab(msg.tabId, msg.url, msg.filename || "video.mp4")
    .then(sendResponse);
  return true;
  }
});

// ---- 3. Blob / data URL download helper ----
// blob: URLs can't be passed to downloads.download directly. We ask the
// content script to fetch them and stream back as a data URL, then download.
async function downloadBlobInTab(tabId, url, filename) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    world: "ISOLATED",
    func: async (videoUrl) => {
      try {
        const resp = await fetch(videoUrl);
        const blob = await resp.blob();
        return await new Promise((resolve) => {
          const reader = new FileReader();
          reader.onloadend = () => resolve({ dataUrl: reader.result, ok: true });
          reader.onerror = () => resolve({ ok: false, error: "read failed" });
          reader.readAsDataURL(blob);
        });
      } catch (e) {
        return { ok: false, error: String(e) };
      }
    },
    args: [url]
  }).catch((e) => [{ result: { ok: false, error: String(e) } }]);

  if (!result || !result.ok) return { ok: false, error: result?.error || "fetch failed" };

  return new Promise((resolve) => {
    chrome.downloads.download(
      { url: result.dataUrl, filename, saveAs: true },
      (id) => resolve({ ok: !chrome.runtime.lastError, id })
    );
  });
}

function suggestFilename(url) {
  try {
    const u = new URL(url);
    const base = u.pathname.split("/").pop() || "video";
    if (!/\.[a-z0-9]{2,5}$/i.test(base)) return base + ".mp4";
    return base;
  } catch {
    return "video.mp4";
  }
}
