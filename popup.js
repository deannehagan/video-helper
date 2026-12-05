let tabId;

function fmtSize(bytes) {
  if (!bytes) return "";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0, n = bytes;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(1)} ${units[i]}`;
}

function shortUrl(url, max = 60) {
  if (url.startsWith("blob:") || url.startsWith("data:")) {
    return url.slice(0, max) + (url.length > max ? "…" : "");
  }
  try {
    const u = new URL(url);
    const path = u.pathname.split("/").pop() || "";
    const s = u.hostname + "/" + path;
    return s.length > max ? s.slice(0, max) + "…" : s;
  } catch {
    return url.slice(0, max);
  }
}

async function load() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = tab.id;

  const resp = await chrome.runtime.sendMessage({ action: "getVideos", tabId });
  render(resp.videos || []);
}

function render(videos) {
  const list = document.getElementById("list");
  list.innerHTML = "";

  if (!videos.length) {
    list.innerHTML =
      '<div class="empty">No videos detected.<br>Play the video, then hit Refresh.</div>';
    return;
  }

  for (const v of videos) {
    const div = document.createElement("div");
    div.className = "item";

    const row = document.createElement("div");
    row.className = "row";

    const left = document.createElement("div");
    const a = document.createElement("a");
    a.href = "#";
    a.textContent = shortUrl(v.url);
    a.title = v.url;
    a.onclick = (e) => { e.preventDefault(); };

    const meta = document.createElement("div");
    meta.className = "meta";
    const parts = [];
    if (v.type) parts.push(v.type.split(";")[0]);
    if (v.size) parts.push(fmtSize(v.size));
    meta.textContent = parts.join(" · ");

    const badge = document.createElement("span");
    badge.className = "src-badge" + (v.source === "dom" ? " src-dom" : "");
    badge.textContent = v.source === "dom" ? "page" : "net";

    left.appendChild(a);
    left.appendChild(meta);

    const btn = document.createElement("button");
    btn.textContent = "Download";
    btn.onclick = async () => {
      btn.disabled = true;
      btn.textContent = "…";

      let resp;
      if (v.url.startsWith("blob:") || v.url.startsWith("data:")) {
        // data: URLs are downloadable directly; blob: needs in-page fetch
        if (v.url.startsWith("data:")) {
          const filename = "video.mp4";
          resp = await new Promise((r) =>
            chrome.downloads.download({ url: v.url, filename, saveAs: true },
              (id) => r({ ok: !chrome.runtime.lastError, id })));
        } else {
          resp = await downloadBlobViaTab(v.url);
        }
      } else {
        resp = await chrome.runtime.sendMessage({ action: "download", url: v.url });
      }

      if (!resp?.ok) {
        btn.textContent = "Failed";
        alert("Download failed: " + (resp?.error || "unknown"));
        setTimeout(() => { btn.disabled = false; btn.textContent = "Download"; }, 1500);
      } else {
        btn.textContent = "✓";
        setTimeout(() => { btn.disabled = false; btn.textContent = "Download"; }, 1500);
      }
    };

    row.appendChild(left);
    row.appendChild(btn);
    div.appendChild(row);
    div.appendChild(badge);
    list.appendChild(div);
  }
}

// Ask the background to run the blob-fetch dance
async function downloadBlobViaTab(url) {
  return chrome.runtime.sendMessage({
    action: "downloadBlob",
    url,
    tabId,
    filename: "video.mp4"
  });
}

// Extend the message handler for blob downloads
chrome.runtime.onMessage.addListener(() => {}); // no-op; background handles it

document.getElementById("refresh").onclick = load;
document.getElementById("clear").onclick = async () => {
  await chrome.runtime.sendMessage({ action: "clear", tabId });
  render([]);
};

load();