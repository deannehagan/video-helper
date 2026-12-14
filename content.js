// Content script: finds videos in the DOM (incl. open shadow roots), grabs posters / a live frame,
// and reports them to the background worker. Runs in every frame. Re-injectable (guarded).
(() => {
  if (window.__vdhLoaded) return;
  window.__vdhLoaded = true;

  const HLS_EXT = /\.m3u8(\?|#|$)/i;
  const DASH_EXT = /\.mpd(\?|#|$)/i;
  const MEDIA_EXT = /\.(mp4|webm|mov|m4v|mkv|m3u8|mpd)(\?|#|$)/i;

  const pathOf = (u) => {
    try {
      return new URL(u, location.href).pathname;
    } catch {
      return String(u || "");
    }
  };
  const kindOf = (u) => (HLS_EXT.test(pathOf(u)) ? "hls" : DASH_EXT.test(pathOf(u)) ? "dash" : "mp4");

  function queryDeep(selector, root = document, out = []) {
    root.querySelectorAll(selector).forEach((e) => out.push(e));
    root.querySelectorAll("*").forEach((el) => {
      if (el.shadowRoot) queryDeep(selector, el.shadowRoot, out);
    });
    return out;
  }

  function absolute(raw) {
    if (!raw || /^(blob|data|javascript|about):/i.test(raw)) return null;
    try {
      const u = new URL(raw, location.href);
      return /^https?:$/.test(u.protocol) ? u.href : null;
    } catch {
      return null;
    }
  }

  // "720", "720p", "HD 1080p", "1080 x 1920" -> height hint
  function heightHint(...vals) {
    for (const v of vals) {
      if (!v) continue;
      const m = /(\d{3,4})\s*p?\b/.exec(String(v));
      if (m && +m[1] >= 144 && +m[1] <= 4320) return +m[1];
    }
    return 0;
  }

  function frameOf(video) {
    try {
      if (video.readyState < 2 || !video.videoWidth) return "";
      const w = 160;
      const h = Math.max(1, Math.round((w * video.videoHeight) / video.videoWidth));
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      c.getContext("2d").drawImage(video, 0, 0, w, h);
      return c.toDataURL("image/jpeg", 0.6); // throws if the frame is cross-origin tainted
    } catch {
      return "";
    }
  }

  function collect() {
    const items = [];
    const players = [];
    const push = (url, extra) => {
      const abs = absolute(url);
      if (abs) items.push({ url: abs, kind: kindOf(abs), size: 0, referer: location.href, ...extra });
    };

    queryDeep("video").forEach((video, idx) => {
      const group = `${location.href}#v${idx}`;
      const poster = absolute(video.poster) || "";
      const frame = frameOf(video);
      const cur = video.currentSrc || video.src || "";
      players.push({
        id: group,
        poster,
        frame,
        width: video.videoWidth || 0,
        height: video.videoHeight || 0,
        duration: isFinite(video.duration) ? video.duration : 0,
        blob: /^blob:/i.test(cur)
      });

      const dims = {
        duration: isFinite(video.duration) ? video.duration : 0
      };
      const seen = new Set();
      const add = (raw, extra = {}) => {
        const abs = absolute(raw);
        if (!abs || seen.has(abs)) return;
        seen.add(abs);
        const isCurrent = abs === absolute(cur);
        push(abs, {
          poster,
          frame,
          group,
          ...dims,
          ...(isCurrent && video.videoWidth ? { width: video.videoWidth, height: video.videoHeight } : {}),
          ...extra
        });
      };
      add(video.currentSrc);
      add(video.src);
      video.querySelectorAll("source").forEach((s) =>
        add(s.src, {
          label: s.getAttribute("label") || s.getAttribute("title") || s.getAttribute("res") || "",
          hintHeight: heightHint(
            s.getAttribute("size"),
            s.getAttribute("res"),
            s.getAttribute("label"),
            s.getAttribute("title"),
            s.dataset && (s.dataset.res || s.dataset.quality || s.dataset.height)
          )
        })
      );
    });

    // Direct links to media files (e.g. "Download 720p" buttons)
    let links = 0;
    queryDeep("a[href]").forEach((a) => {
      if (links >= 60) return;
      const href = a.getAttribute("href");
      if (MEDIA_EXT.test(pathOf(href))) {
        links++;
        push(href, {
          group: null,
          hintHeight: heightHint(a.textContent, a.getAttribute("title"), a.dataset && a.dataset.quality)
        });
      }
    });

    // Page-declared media
    const metaSel =
      'meta[property="og:video"],meta[property="og:video:url"],meta[property="og:video:secure_url"],' +
      'meta[name="twitter:player:stream"],link[rel="preload"][as="video"]';
    document.querySelectorAll(metaSel).forEach((m) => {
      const u = m.getAttribute("content") || m.getAttribute("href");
      if (u && MEDIA_EXT.test(pathOf(u))) push(u, { group: null });
    });

    const ogImage = document.querySelector('meta[property="og:image"],meta[name="twitter:image"]');
    return { items, players, pageImage: absolute(ogImage && ogImage.getAttribute("content")) || "" };
  }

  const sent = new Map(); // url -> signature of what we last reported

  async function send(force) {
    const { items, players, pageImage } = collect();
    const fresh = items.filter((i) => {
      const sig = [i.poster, i.frame ? 1 : 0, i.width, i.height, Math.round(i.duration || 0), i.hintHeight].join("|");
      if (!force && sent.get(i.url) === sig) return false;
      sent.set(i.url, sig);
      return true;
    });
    if (!fresh.length && !players.length && !pageImage) return 0;
    try {
      await chrome.runtime.sendMessage({ action: "addFromContent", videos: fresh, players, pageImage });
    } catch {
      /* extension reloaded / worker asleep: next scan will retry */
    }
    return fresh.length;
  }

  let timer = null;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(() => send(false), 600);
  };

  new MutationObserver(schedule).observe(document.documentElement || document, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["src", "poster", "href"]
  });
  // currentSrc / dimensions / first frame become available on media events, which don't bubble
  for (const ev of ["loadedmetadata", "loadeddata", "durationchange", "playing"]) {
    document.addEventListener(ev, schedule, true);
  }

  window.__vdhScan = (force = true) => send(force);
  send(false);

  // ---------------------------------------------------------------- captured MSE streams (mse-hook.js)
  // The hook lives in the page's world; it reports what it has recorded, and hands over Blobs on export.
  const pendingExports = new Map(); // req -> resolve
  const frames = new Map(); // jobId -> iframe running capture.html
  let reqSeq = 0;
  const toPage = (msg) => window.postMessage({ __vdhMse: "toPage", ...msg }, "*");

  window.addEventListener("message", (e) => {
    const m = e.data;
    if (e.source !== window || !m || m.__vdhMse !== "toContent") return;
    if (m.type === "summary") {
      chrome.runtime.sendMessage({ action: "mseUpdate", streams: m.streams, pageUrl: location.href }).catch(() => {});
    } else if (m.type === "siteVideos") {
      chrome.runtime.sendMessage({ action: "siteVideos", videos: m.videos, pageUrl: location.href }).catch(() => {});
    } else if (m.type === "exported") {
      const r = pendingExports.get(m.req);
      if (r) {
        pendingExports.delete(m.req);
        r(m);
      }
    }
  });

  function exportCapture(id) {
    return new Promise((resolve) => {
      const req = ++reqSeq;
      pendingExports.set(req, resolve);
      toPage({ type: "export", id, req });
      setTimeout(() => {
        if (pendingExports.delete(req)) resolve({ error: "The page did not answer (reload the page and play the video again)" });
      }, 20000);
    });
  }

  /** Hidden extension frame: ffmpeg.wasm + chrome.downloads run there, with the Blobs posted to it. */
  function openCaptureFrame(jobId) {
    return new Promise((resolve, reject) => {
      const f = document.createElement("iframe");
      f.src = chrome.runtime.getURL("capture.html");
      f.setAttribute("aria-hidden", "true");
      f.style.cssText = "position:fixed;left:-20px;top:-20px;width:1px;height:1px;opacity:0;border:0;pointer-events:none;";
      const timer = setTimeout(() => reject(new Error("Capture helper did not load (page blocks it?)")), 15000);
      const onMsg = (e) => {
        if (e.source === f.contentWindow && e.data && e.data.__vdhCapture === "ready") {
          clearTimeout(timer);
          window.removeEventListener("message", onMsg);
          resolve(f);
        }
      };
      window.addEventListener("message", onMsg);
      (document.body || document.documentElement).append(f);
      frames.set(jobId, f);
      setTimeout(() => closeFrame(jobId), 60 * 60 * 1000); // safety net
    });
  }
  function closeFrame(jobId) {
    const f = frames.get(jobId);
    if (f) f.remove();
    frames.delete(jobId);
  }

  // ---------------------------------------------------------------- right-click target
  // Players put overlays above the <video>, so the menu rarely gets a "video" context: find the video
  // under the cursor ourselves (incl. shadow DOM), else the one whose box contains the point, else the
  // biggest visible / playing one in this frame.
  let lastClick = null;
  document.addEventListener("contextmenu", (e) => (lastClick = { x: e.clientX, y: e.clientY, t: Date.now() }), true);

  function videoAt(x, y) {
    const all = queryDeep("video");
    for (const el of document.elementsFromPoint(x, y)) {
      if (el.tagName === "VIDEO") return el;
      if (el.shadowRoot) {
        const v = el.shadowRoot.elementsFromPoint ? el.shadowRoot.elementsFromPoint(x, y).find((n) => n.tagName === "VIDEO") : null;
        if (v) return v;
      }
    }
    const inside = all.filter((v) => {
      const r = v.getBoundingClientRect();
      return r.width > 0 && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    });
    if (inside.length) return inside[0];
    return null;
  }
  function mainVideo() {
    const vis = queryDeep("video").filter((v) => {
      const r = v.getBoundingClientRect();
      return r.width > 40 && r.height > 40 && r.bottom > 0 && r.top < innerHeight;
    });
    vis.sort((a, b) => Number(!a.paused) - Number(!b.paused) || b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight);
    return vis[0] || queryDeep("video")[0] || null; // playing first, then largest
  }
  function describe(v) {
    if (!v) return null;
    const cur = v.currentSrc || v.src || "";
    return {
      src: absolute(cur) || "",
      blob: /^blob:/i.test(cur),
      sources: [...v.querySelectorAll("source")].map((s) => absolute(s.src)).filter(Boolean),
      duration: isFinite(v.duration) ? v.duration : 0,
      width: v.videoWidth || 0,
      height: v.videoHeight || 0,
      poster: absolute(v.poster) || "",
      frame: frameOf(v)
    };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.vdhClicked) {
      const v = (lastClick && Date.now() - lastClick.t < 60000 && videoAt(lastClick.x, lastClick.y)) || mainVideo();
      sendResponse({ video: describe(v), exact: !!(lastClick && v && videoAt(lastClick.x, lastClick.y) === v) });
      return;
    }
    if (msg && msg.vdhRescanSite) {
      toPage({ type: "rescanSite" });
      sendResponse({ ok: true });
      return;
    }
    if (!msg || !msg.vdhCapture) return;
    if (msg.action === "mseTurbo") {
      toPage({ type: "turbo", id: msg.captureId });
      sendResponse({ ok: true });
      return;
    }
    if (msg.action === "mseCleanup") {
      closeFrame(msg.jobId);
      sendResponse({ ok: true });
      return;
    }
    if (msg.action === "mseSave") {
      (async () => {
        const r = await exportCapture(msg.captureId);
        if (r.error) throw new Error(r.error);
        const f = await openCaptureFrame(msg.jobId);
        f.contentWindow.postMessage(
          { __vdhCapture: "job", jobId: msg.jobId, files: r.files, filename: msg.filename, toMp4: msg.toMp4, saveAs: msg.saveAs },
          new URL(chrome.runtime.getURL("")).origin
        );
        return { ok: true };
      })().then(sendResponse, (e) => {
        closeFrame(msg.jobId);
        sendResponse({ ok: false, error: String((e && e.message) || e) });
      });
      return true;
    }
  });
})();
