// ============================================================
// Video Download Helper — popup
// ============================================================

let tabId, currentVideos = [];

const fmt = (b) => {
  if (!b) return "";
  const u = ["B", "KB", "MB", "GB"];
  let i = 0, n = b;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(1)} ${u[i]}`;
};

const short = (u, max = 55) => {
  if (u.startsWith("blob:") || u.startsWith("data:")) return u.slice(0, max) + "…";
  try {
    const x = new URL(u);
    const s = x.hostname + "/" + (x.pathname.split("/").pop() || "");
    return s.length > max ? s.slice(0, max) + "…" : s;
  } catch { return u.slice(0, max); }
};

function suggestName(url) {
  try {
    const p = new URL(url).pathname.split("/").pop();
    return p && /\.[a-z0-9]{2,5}$/i.test(p) ? p : "video.mp4";
  } catch { return "video.mp4"; }
}

async function load() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = tab.id;
  const resp = await chrome.runtime.sendMessage({ action: "getVideos", tabId });
  currentVideos = resp.videos || [];
  await render();
}

async function render() {
  const list = document.getElementById("list");
  list.innerHTML = "";

  if (!currentVideos.length) {
    list.innerHTML = '<div class="empty">No videos yet — play the video, then Refresh.</div>';
    return;
  }

  for (const v of currentVideos) {
    const item = document.createElement("div");
    item.className = "item";

    // --- thumbnail ---
    const thumb = document.createElement("div");
    thumb.className = "thumb";
    thumb.textContent = "…";
    item.appendChild(thumb);

    if (v.kind === "mp4" || v.kind === "blob") {
      chrome.runtime.sendMessage({ action: "getThumbnail", tabId, url: v.url }).then((r) => {
        if (r?.ok) {
          const img = document.createElement("img");
          img.src = r.data;
          thumb.textContent = "";
          thumb.appendChild(img);
        } else {
          thumb.textContent = "no preview";
        }
      });
    } else {
      thumb.textContent = v.kind === "hls" ? "HLS" : "video";
    }

    // --- info ---
    const info = document.createElement("div");
    info.className = "info";

    const title = document.createElement("a");
    title.href = "#";
    title.textContent = short(v.url);
    title.title = v.url;
    title.onclick = (e) => e.preventDefault();
    info.appendChild(title);

    const meta = document.createElement("div");
    meta.className = "meta";
    const parts = [(v.kind || "video").toUpperCase()];
    if (v.type) parts.push(v.type.split(";")[0]);
    if (v.size) parts.push(fmt(v.size));
    meta.textContent = parts.join(" · ");
    info.appendChild(meta);

    item.appendChild(info);

    // --- actions ---
    const actions = document.createElement("div");
    actions.className = "actions";

    if (v.kind === "hls") {
      const btn = document.createElement("button");
      btn.textContent = "Load qualities";
      btn.onclick = async () => {
        btn.disabled = true;
        btn.textContent = "…";
        const r = await chrome.runtime.sendMessage({ action: "parseHls", tabId, url: v.url });
        btn.remove();
        if (!r?.ok) {
          const err = document.createElement("div");
          err.className = "err";
          err.textContent = r?.error || "parse failed";
          actions.appendChild(err);
          return;
        }
        const sel = document.createElement("select");
        for (const variant of r.variants) {
          const o = document.createElement("option");
          o.value = variant.url;
          o.textContent = variant.label;
          sel.appendChild(o);
        }
        const dl = document.createElement("button");
        dl.textContent = "Download";
        dl.onclick = async () => {
          dl.disabled = true;
          dl.textContent = "Downloading…";
          const chosen = r.variants[sel.selectedIndex];
          const resp = await chrome.runtime.sendMessage({
            action: "downloadHls",
            tabId,
            url: chosen.url,
            label: chosen.label,
            filename: `video-${chosen.label.replace(/[^\w.-]+/g, "_")}.ts`
          });
          if (resp?.ok) {
            dl.textContent = "✓";
          } else {
            dl.textContent = "Failed";
            dl.title = resp?.error || "";
          }
          setTimeout(() => { dl.disabled = false; dl.textContent = "Download"; }, 1800);
        };
        actions.appendChild(sel);
        actions.appendChild(dl);
      };
      actions.appendChild(btn);
    } else {
      const dl = document.createElement("button");
      dl.textContent = "Download";
      dl.onclick = async () => {
        dl.disabled = true;
        dl.textContent = "…";
        const r = await chrome.runtime.sendMessage({
          action: "download",
          url: v.url,
          filename: suggestName(v.url)
        });
        if (r?.ok) {
          dl.textContent = "✓";
        } else {
          dl.textContent = "Failed";
          dl.title = r?.error || "";
        }
        setTimeout(() => { dl.disabled = false; dl.textContent = "Download"; }, 1500);
      };
      actions.appendChild(dl);
    }

    item.appendChild(actions);
    list.appendChild(item);
  }
}

document.getElementById("refresh").onclick = load;
document.getElementById("clear").onclick = async () => {
  await chrome.runtime.sendMessage({ action: "clear", tabId });
  currentVideos = [];
  render();
};

load();
