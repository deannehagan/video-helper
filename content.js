// Report <video> elements and their real sources back to the background.
function collectVideos() {
  const results = [];
  const seen = new Set();

  const push = (url, extra = {}) => {
    if (!url || seen.has(url)) return;
    // Skip obvious junk
    if (url.startsWith("http") === false && !url.startsWith("blob:") && !url.startsWith("data:")) return;
    seen.add(url);
    results.push({ url, type: "video/*", size: 0, source: "dom", ...extra });
  };

  document.querySelectorAll("video").forEach((v) => {
    push(v.currentSrc);
    push(v.src);
    // Some players expose multiple sources
    v.querySelectorAll("source").forEach((s) => push(s.src));
  });

  // Also look for anchors that clearly point at video files
  document.querySelectorAll('a[href]').forEach((a) => {
    const href = a.href;
    if (/\.(mp4|webm|mov|m4v|ogg)(\?|#|$)/i.test(href)) push(href);
  });

  return results;
}

function sendVideos() {
  const vids = collectVideos();
  if (vids.length) {
    chrome.runtime.sendMessage({ action: "addFromContent", videos: vids }).catch(() => {});
  }
}

// Initial + observe DOM changes
sendVideos();
const obs = new MutationObserver(() => {
  clearTimeout(window.__vdhDebounce);
  window.__vdhDebounce = setTimeout(sendVideos, 500);
});
obs.observe(document.documentElement, { childList: true, subtree: true });

// Re-scan when a video starts playing (src often set late)
document.addEventListener("play", (e) => {
  if (e.target?.tagName === "VIDEO") sendVideos();
}, true);