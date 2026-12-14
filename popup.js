"use strict";

const $ = (id) => document.getElementById(id);
const send = (msg) => chrome.runtime.sendMessage(msg).catch(() => null);

let tabId = null;
let pageOk = false;
let state = null;
let activeTab = "videos";
let structSig = "";
let histSig = "";
const selections = new Map(); // card key -> selected option index (survives re-renders)
const cardRefs = new Map(); // card key -> DOM refs for in-place progress updates

// ------------------------------------------------------------------ formatting
const fmtSize = (b) => {
  if (!b) return "";
  const u = ["B", "KB", "MB", "GB"];
  let i = 0;
  let n = b;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i > 1 ? 1 : 0)} ${u[i]}`;
};
const fmtDur = (s) => {
  if (!s || !isFinite(s)) return "";
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(sec).padStart(2, "0");
};
const short = (u, max = 48) => {
  try {
    const x = new URL(u);
    const s = x.hostname + "/" + (x.pathname.split("/").pop() || "");
    return s.length > max ? s.slice(0, max) + "…" : s;
  } catch {
    return String(u).slice(0, max);
  }
};

function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") e.className = v;
    else if (k === "text") e.textContent = v;
    else if (k.startsWith("on")) e[k] = v;
    else e.setAttribute(k, v);
  }
  for (const kid of kids) if (kid) e.append(kid);
  return e;
}

// ------------------------------------------------------------------ grouping + quality options
function urlHeight(u) {
  let p = "";
  try { p = new URL(u).pathname; } catch { return 0; }
  const m =
    /[_\-./](\d{3,4})p(?![a-z\d])/i.exec(p) ||
    /[_-](2160|1440|1080|720|576|540|480|360|240)(?=\.(?:mp4|webm|mov|m4v|mkv)|[_-]|$)/i.exec(p);
  return m ? +m[1] : 0;
}
const heightOf = (v) => v.height || v.hintHeight || urlHeight(v.url) || 0;
const extOf = (u) => ((/\.(mp4|webm|mov|m4v|mkv)(\?|#|$)/i.exec(u) || [])[1] || "mp4").toUpperCase();

/** One card per distinct video; MP4 candidates of the same video (same <video>, or ~same duration) are merged. */
function buildCards(s) {
  const cards = [];
  const mp4Groups = [];

  for (const v of s.videos) {
    if (v.kind === "mp4") {
      let g = mp4Groups.find(
        (g) =>
          (v.group && g.keys.has(v.group)) ||
          (v.duration && g.duration && Math.abs(v.duration - g.duration) <= 1.5)
      );
      if (!g) {
        g = { keys: new Set(), duration: 0, items: [] };
        mp4Groups.push(g);
      }
      if (v.group) g.keys.add(v.group);
      if (!g.duration && v.duration) g.duration = v.duration;
      g.items.push(v);
    } else {
      cards.push({ key: "h:" + v.url, kind: v.kind, items: [v] });
    }
  }
  for (const g of mp4Groups) cards.push({ key: "m:" + g.items[0].url, kind: "mp4", items: g.items });

  for (const c of cards) {
    const opts = [];
    for (const it of c.items) {
      if (c.kind === "mp4") {
        const h = heightOf(it);
        opts.push({
          kind: "mp4", item: it, height: h, size: it.size || 0, bw: 0,
          shortLabel: h ? h + "p" : "",
          text: [h ? h + "p" : it.label || "MP4", extOf(it.url), fmtSize(it.size), it.audioUrl ? "+audio" : ""].filter(Boolean).join(" · ")
        });
      } else if (c.kind === "hls" || c.kind === "dash") {
        const vs = it.variants && it.variants.length ? it.variants : [{ url: it.url, label: it.height ? it.height + "p" : "Stream", height: it.height || 0, bandwidth: 0 }];
        for (const v of vs) {
          opts.push({
            kind: c.kind, item: it, variant: v, height: v.height || 0, size: 0, bw: v.bandwidth || 0,
            shortLabel: v.label,
            text: [v.label, c.kind.toUpperCase(), v.bandwidth ? (v.bandwidth / 1e6).toFixed(1) + " Mbps" : "", v.audioUrl ? "+audio" : "", v.audioOnly ? "audio" : ""].filter(Boolean).join(" · ")
          });
        }
      } else if (c.kind === "mse") {
        opts.push({
          kind: "mse", item: it, height: it.height || 0, size: it.size || 0, bw: 0,
          shortLabel: it.height ? it.height + "p" : "",
          text: ["Captured from player", fmtSize(it.size), it.tracksDesc, it.buffered ? fmtDur(it.buffered) + " loaded" : ""].filter(Boolean).join(" · ")
        });
      }
    }
    // best first: audio-only last, then resolution, then bitrate / file size
    opts.sort((a, b) => Number(!!(a.variant && a.variant.audioOnly)) - Number(!!(b.variant && b.variant.audioOnly)) || b.height - a.height || b.bw - a.bw || b.size - a.size);
    if (opts.length > 1) opts[0].text = "★ " + opts[0].text + " (best)";
    c.options = opts;
    c.duration = Math.max(0, ...c.items.map((i) => i.duration || 0));
    c.unsupported = null;
  }
  // captured player streams last: a real stream URL (full download) is always the better choice
  // broken entries last, then captured player streams (a real stream URL downloads the whole file)
  const rank = (c) => (c.items.every((i) => i.error) ? 2 : c.kind === "mse" ? 1 : 0);
  cards.sort((a, b) => rank(a) - rank(b));
  return cards;
}

function thumbCandidates(c) {
  const out = [];
  for (const it of c.items) out.push(it.poster, it.thumb, it.frame);
  if (!out.some(Boolean)) {
    const pl = (state.players || []).filter((p) => p.poster || p.frame);
    if (pl.length === 1) out.push(pl[0].poster, pl[0].frame);
    out.push(state.pageImage);
  }
  return [...new Set(out.filter(Boolean))];
}
const thumbForHistory = (c) => {
  for (const it of c.items) if (it.thumb) return it.thumb;
  for (const it of c.items) if (it.frame) return it.frame;
  return thumbCandidates(c)[0] || "";
};

// ------------------------------------------------------------------ rendering: videos
const ACTIVE = ["preparing", "running", "saving"];
const jobFor = (key) =>
  (state.jobs || []).filter((j) => j.cardKey === key && j.tabId === tabId).sort((a, b) => b.updatedAt - a.updatedAt)[0];

function renderVideos() {
  const list = $("list");
  list.textContent = "";
  cardRefs.clear();
  const cards = pageOk ? buildCards(state) : [];
  $("vcount").textContent = cards.length ? `(${cards.length})` : "";

  if (!cards.length) {
    list.append(el("div", { class: "empty", text: pageOk ? "No videos detected yet.\nPlay the video, then hit Refresh." : "" }));
    list.firstChild.style.whiteSpace = "pre-line";
    return;
  }
  for (const c of cards) list.append(renderCard(c));
  for (const c of cards) updateJobUI(c);
}

function renderCard(c) {
  const thumbBox = el("div", { class: "thumb", text: "🎬" });
  const cands = thumbCandidates(c);
  const tryImg = (i) => {
    if (i >= cands.length) return;
    const img = el("img", { alt: "" });
    img.referrerPolicy = "no-referrer";
    img.onload = () => { thumbBox.textContent = ""; thumbBox.append(img, ...(c.duration ? [el("span", { class: "dur", text: fmtDur(c.duration) })] : [])); };
    img.onerror = () => tryImg(i + 1);
    img.src = cands[i];
  };
  tryImg(0);
  if (c.duration && !cands.length) thumbBox.append(el("span", { class: "dur", text: fmtDur(c.duration) }));

  const first = c.items[0];
  const title = state.title || short(first.url);
  const sub = el("div", { class: "sub", title: first.url });
  const select = el("select");
  c.options.forEach((o, i) => select.append(el("option", { value: String(i), text: o.text })));
  select.value = String(Math.min(selections.get(c.key) || 0, Math.max(0, c.options.length - 1)));
  const updateSub = () => {
    const o = c.options[+select.value];
    const it = o ? o.item : first;
    const bits = [c.kind === "mse" ? "PLAYER CAPTURE" : c.kind.toUpperCase()];
    const dim = it.width && it.height && c.kind === "mp4" ? `${it.width}×${it.height}` : "";
    if (dim) bits.push(dim);
    if (it.live) bits.push("LIVE");
    if (it.encrypted) bits.push("AES-128");
    if (c.kind !== "mse") bits.push(short(it.url, 34));
    else if (it.width && it.height) bits.push(`${it.width}×${it.height}`);
    sub.textContent = bits.join(" · ");
    sub.title = it.url;
  };
  select.onchange = () => { selections.set(c.key, +select.value); updateSub(); };
  updateSub();

  const dlBtn = el("button", { class: "primary", text: "Download" });
  const copyBtn = el("button", { text: "Copy link", title: "Copy the media URL" });
  copyBtn.onclick = async () => {
    const o = c.options[+select.value];
    const url = o ? (o.variant ? o.variant.url : o.item.url) : first.url;
    if (/^mse:/.test(url)) { copyBtn.textContent = "No link"; setTimeout(() => (copyBtn.textContent = "Copy link"), 1200); return; }
    try { await navigator.clipboard.writeText(url); copyBtn.textContent = "Copied"; } catch { copyBtn.textContent = "Failed"; }
    setTimeout(() => (copyBtn.textContent = "Copy link"), 1200);
  };

  const bar = el("div", { class: "bar" }, el("i"));
  bar.hidden = true;
  const jt = el("div", { class: "jt" });
  const msg = el("div", { class: "err" });
  const warn = el("div", { class: "warn" });

  dlBtn.onclick = async () => {
    const job = jobFor(c.key);
    if (job && ACTIVE.includes(job.state)) { await send({ action: "cancelJob", jobId: job.id }); return; }
    const o = c.options[+select.value];
    if (!o) return;
    dlBtn.disabled = true;
    const r = await send({
      action: "startDownload",
      tabId,
      cardKey: c.key,
      kind: o.kind,
      url: o.variant ? o.variant.url : o.item.url,
      audioUrl: o.variant ? o.variant.audioUrl : o.item.audioUrl || null,
      repId: o.variant ? o.variant.repId : null,
      audioRepId: o.variant ? o.variant.audioRepId : null,
      captureId: o.item.captureId || null,
      frameId: o.item.frameId || 0,
      mime: o.item.type || "",
      audioOnly: !!(o.variant && o.variant.audioOnly),
      includeAudio: state.settings.includeAudio,
      label: o.shortLabel,
      referer: o.item.referer,
      title: state.title,
      pageUrl: state.pageUrl,
      thumb: thumbForHistory(c),
      size: o.item.size,
      width: o.item.width || (o.variant && o.variant.width) || 0,
      height: o.height
    });
    dlBtn.disabled = false;
    if (!r || r.ok === false) msg.textContent = (r && r.error) || "Could not start download";
    else await refresh();
  };

  cardRefs.set(c.key, { dlBtn, bar, jt, msg, warn, select });

  const row = el("div", { class: "row" }, select, dlBtn, copyBtn);
  let hint = null;
  if (c.kind === "mse") {
    copyBtn.hidden = true;
    const turbo = el("button", { text: "⏩ ×16", title: "Mute and play at 16× speed so the player loads the whole video faster" });
    turbo.onclick = () => send({ action: "mseTurbo", tabId, captureId: first.captureId, frameId: first.frameId || 0 });
    row.append(turbo);
    hint = el("div", { class: "hint", text: first.limitHit ? "Capture limit (3 GB) reached." : "Saves what the player has loaded. Play the video to the end first (⏩ speeds that up)." });
  }
  if (c.unsupported) {
    select.hidden = true;
    dlBtn.hidden = true;
    msg.textContent = c.unsupported;
  } else if (c.items[0].error) {
    msg.textContent = c.items[0].error;
  }
  const body = el("div", { class: "body" }, el("div", { class: "title", text: title }), sub, row, hint, bar, jt, warn, msg);
  return el("div", { class: "card" }, thumbBox, body);
}

/** In-place update so a running download never rebuilds (and closes) the dropdowns. */
function updateJobUI(c) {
  const r = cardRefs.get(c.key);
  if (!r) return;
  const job = jobFor(c.key);
  const active = job && ACTIVE.includes(job.state);
  r.dlBtn.textContent = active ? "Cancel" : job && job.state === "error" ? "Retry" : "Download";
  r.select.disabled = !!active;
  r.bar.hidden = !active;
  r.bar.classList.remove("indet");
  r.jt.textContent = "";
  r.jt.className = "jt";
  r.warn.textContent = (job && job.warning) || "";
  if (!job) return;

  if (active) {
    const p = job.progress || {};
    if (job.state === "running" && p.phase === "merge") {
      r.bar.firstChild.style.width = (p.done || 0) + "%";
      r.jt.textContent = `Converting to MP4… ${p.done || 0}%`;
    } else if (job.state === "running" && p.total) {
      r.bar.firstChild.style.width = Math.min(100, Math.round((p.done / p.total) * 100)) + "%";
      const stage = p.phase === "audio" ? "audio track · " : "";
      r.jt.textContent = job.kind === "mp4"
        ? `${stage}${fmtSize(p.done)} / ${fmtSize(p.total)}`
        : `${stage}${p.done}/${p.total} segments · ${fmtSize(p.bytes)}`;
    } else if (job.state === "running" && p.bytes) {
      r.bar.classList.add("indet");
      r.jt.textContent = `Downloading… ${fmtSize(p.bytes)}`;
    } else {
      r.bar.classList.add("indet");
      r.jt.textContent = job.state === "preparing" ? "Reading playlist…" : p.phase === "export" ? "Collecting captured data…" : job.note || "Saving…";
    }
    if (job.note && job.state === "running") r.warn.textContent = job.note;
  } else if (job.state === "done") {
    r.jt.className = "ok";
    r.jt.textContent = "✓ Saved" + (job.note ? " — " + job.note : "");
    r.msg.textContent = "";
  } else if (job.state === "error") {
    r.msg.textContent = job.error || "Download failed";
  } else if (job.state === "cancelled") {
    r.jt.textContent = "Cancelled";
  }
}

// ------------------------------------------------------------------ rendering: history
async function renderHistory() {
  const r = await send({ action: "getHistory" });
  const hist = (r && r.history) || [];
  $("hcount").textContent = hist.length ? `(${hist.length})` : "";
  const sig = JSON.stringify(hist.map((h) => [h.id, h.status, h.ts, h.filename, h.error]));
  if (sig === histSig) return;
  histSig = sig;

  const box = $("hlist");
  box.textContent = "";
  if (!hist.length) { box.append(el("div", { class: "empty", text: "No downloads yet." })); return; }

  for (const h of hist) {
    const thumb = el("div", { class: "thumb", text: "🎬" });
    if (h.thumb) {
      const img = el("img", { alt: "" });
      img.referrerPolicy = "no-referrer";
      img.onload = () => { thumb.textContent = ""; thumb.append(img); };
      img.src = h.thumb;
    }
    const redo = el("button", { class: "primary", text: "Re-download" });
    const err = el("div", { class: "err" });
    redo.onclick = async () => {
      redo.disabled = true;
      err.textContent = "";
      const r2 = await send({ action: "redownload", id: h.id });
      if (!r2 || r2.ok === false) { err.textContent = (r2 && r2.error) || "Could not start"; redo.disabled = false; }
      else histSig = "";
    };
    const actions = el("div", { class: "row" }, redo);
    if (h.status === "complete" && h.downloadId != null) {
      actions.append(el("button", { text: "Show file", onclick: () => send({ action: "showInFolder", downloadId: h.downloadId }) }));
    }
    if (h.pageUrl) actions.append(el("button", { text: "Open page", title: h.pageUrl, onclick: () => chrome.tabs.create({ url: h.pageUrl }) }));
    actions.append(el("button", { text: "✕", title: "Remove from history", onclick: async () => { await send({ action: "deleteHistory", id: h.id }); histSig = ""; renderHistory(); } }));

    const chip = el("span", { class: "chip " + h.status, text: h.status === "downloading" ? "in progress" : h.status });
    const meta = [h.kind.toUpperCase(), h.label, fmtSize(h.size), new Date(h.ts).toLocaleString()].filter(Boolean).join(" · ");
    box.append(
      el("div", { class: "card" }, thumb,
        el("div", { class: "body" },
          el("div", { class: "title", text: h.title || "video" }),
          el("div", { class: "sub", title: h.filename || "" }, chip, " " + meta),
          actions, err,
          h.status === "error" && h.error ? el("div", { class: "err", text: h.error }) : null
        ))
    );
  }
}

// ------------------------------------------------------------------ data flow
async function refresh() {
  if (tabId == null) return;
  const s = await send({ action: "getState", tabId });
  if (!s) return;
  state = s;
  $("saveAs").checked = !!s.settings.saveAs;
  $("incAudio").checked = s.settings.includeAudio !== false;
  $("toMp4").checked = s.settings.toMp4 !== false;

  if (activeTab === "videos") {
    const cards = pageOk ? buildCards(state) : [];
    const sig = JSON.stringify([
      cards.map((c) => [c.key, c.kind === "mse" ? Math.round((c.items[0].size || 0) / 1e7) : c.options.map((o) => o.text), c.items.map((i) => [!!i.poster, !!i.thumb, !!i.frame, i.error, c.kind === "mse" ? 0 : i.duration, i.width])]),
      state.title,
      (state.jobs || []).filter((j) => j.tabId === tabId).map((j) => [j.id, j.state, j.error, j.warning, j.note]),
      !!state.pageImage
    ]);
    if (sig !== structSig) { structSig = sig; renderVideos(); }
    else for (const c of cards) updateJobUI(c);
  } else {
    renderHistory();
  }
}

let refreshTimer = null;
const refreshSoon = () => { clearTimeout(refreshTimer); refreshTimer = setTimeout(refresh, 120); };
chrome.runtime.onMessage.addListener((m) => { if (m && m.action === "stateChanged") refreshSoon(); });

function showTab(name) {
  activeTab = name;
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  $("videos").hidden = name !== "videos";
  $("history").hidden = name !== "history";
  structSig = histSig = "";
  refresh();
}
document.querySelectorAll(".tab").forEach((b) => (b.onclick = () => showTab(b.dataset.tab)));

$("refresh").onclick = async () => {
  if (tabId == null || !pageOk) return;
  $("refresh").disabled = true;
  await send({ action: "rescan", tabId });
  $("refresh").disabled = false;
  structSig = "";
  refresh();
};
$("clear").onclick = async () => {
  if (tabId != null) await send({ action: "clear", tabId });
  structSig = "";
  refresh();
};
$("clearHistory").onclick = async () => {
  if (!confirm("Remove all entries from the download history?")) return;
  await send({ action: "clearHistory" });
  histSig = "";
  renderHistory();
};
$("saveAs").onchange = (e) => send({ action: "setSettings", settings: { saveAs: e.target.checked } });
$("incAudio").onchange = (e) => send({ action: "setSettings", settings: { includeAudio: e.target.checked } });
$("toMp4").onchange = (e) => send({ action: "setSettings", settings: { toMp4: e.target.checked } });

(async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab && tab.id != null) tabId = tab.id;
  pageOk = !!(tab && /^https?:\/\//i.test(tab.url || ""));
  if (!pageOk) $("status").textContent = "Open a normal web page (http/https) to detect videos.";
  if (pageOk) await send({ action: "rescan", tabId }); // returns once every frame has reported
  await refresh();
  setInterval(refresh, 2000); // safety net; real updates arrive via "stateChanged"
  send({ action: "getHistory" }).then((r) => { $("hcount").textContent = r && r.history && r.history.length ? `(${r.history.length})` : ""; });
})();
