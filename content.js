// ============================================================
// Video Download Helper — content script
// Reports <video>/<source>/anchor video URLs to the background.
// ============================================================

function collectVideos() {
  const results = [];
  const seen = new Set();

  const push = (url) => {
    if (!url || seen.has(url)) return;
    if (!(url.startsWith("http") || url.startsWith("blob:") || url.startsWith("data:"))) return;
    seen.add(url);
    results.push({ url, type: "video/*", size: 0, kind: url.startsWith("blob:") ? "blob" : "mp4", source: "dom" });
  };

  document.querySelectorAll("video").forEach((v) => {
    push(v.currentSrc);
    push(v.src);
    v.querySelectorAll("source").forEach((s) => push(s.src));
  });

  document.querySelectorAll("a[href]").forEach((a) => {
    const href = a.href;
    if (/\.(mp4|webm|mov|m4v|ogg|m3u8)(\?|#|$)/i.test(href)) push(href);
  });

  return results;
}

function sendVideos() {
  const vids = collectVideos();
  if (vids.length) {
    chrome.runtime.sendMessage({ action: "addFromContent", videos: vids }).catch(() => {});
  }
}

sendVideos();

const obs = new MutationObserver(() => {
  clearTimeout(window.__vdhDebounce);
  window.__vdhDebounce = setTimeout(sendVideos, 500);
});
obs.observe(document.documentElement, { childList: true, subtree: true });

document.addEventListener("play", (e) => {
  if (e.target?.tagName === "VIDEO") sendVideos();
}, true);
