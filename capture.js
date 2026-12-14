// Hidden frame (inserted by content.js) that turns a captured MSE stream into one MP4 and saves it.
// It runs with the extension's origin, so ffmpeg.wasm (ffworker.js) and chrome.downloads are available,
// and it receives the captured Blobs from the page by postMessage (structured clone, no copy through JSON).
"use strict";

const toBackground = (msg) => chrome.runtime.sendMessage({ target: "background", ...msg }).catch(() => {});

window.addEventListener("message", async (e) => {
  const m = e.data;
  if (e.source !== parent || !m || m.__vdhCapture !== "job") return;
  const { jobId, files, filename, toMp4, saveAs } = m;
  try {
    const video = files.find((f) => f.role === "video");
    const audio = files.find((f) => f.role === "audio");
    let outputs;
    let warning = null;
    const dropped = files.reduce((n, f) => n + (f.partsDropped || 0), 0);
    if (dropped) warning = "The player switched quality while playing; the longest continuous quality was saved";

    if (toMp4 && video) {
      const inputs = [{ name: "video." + video.ext, blob: video.blob }];
      if (audio) inputs.push({ name: "audio." + audio.ext, blob: audio.blob });
      toBackground({ action: "jobProgress", jobId, phase: "merge", done: 0, total: 100, bytes: 0 });
      try {
        const blob = await FFMux.toMp4(inputs, {
          onProgress: (r) => toBackground({ action: "jobProgress", jobId, phase: "merge", done: Math.round(r * 100), total: 100, bytes: 0 })
        });
        outputs = [{ blob, name: filename + ".mp4" }];
      } catch (err) {
        warning = `Could not convert to MP4 (${err.message}); saved the raw capture`;
        outputs = files.map((f) => ({ blob: f.blob, name: filename + (f.role === "audio" && video ? " (audio)." : ".") + f.ext }));
      }
    } else {
      outputs = files.map((f) => ({ blob: f.blob, name: filename + (f.role === "audio" && video ? " (audio)." : ".") + f.ext }));
    }

    const downloadIds = [];
    for (const [i, o] of outputs.entries()) {
      const url = URL.createObjectURL(o.blob);
      let id = null;
      try {
        if (chrome.downloads && chrome.downloads.download) {
          id = await chrome.downloads.download({ url, filename: o.name, saveAs: !!saveAs && i === 0, conflictAction: "uniquify" });
        }
      } catch (err) {
        console.warn("[vdh] downloads API unavailable here, using a link:", err.message);
      }
      if (id != null) downloadIds.push(id);
      else {
        const a = document.createElement("a");
        a.href = url;
        a.download = o.name;
        document.body.append(a);
        a.click();
        a.remove();
      }
    }
    toBackground({ action: "captureSaved", jobId, downloadIds, warning, bytes: outputs.reduce((s, o) => s + o.blob.size, 0) });
  } catch (err) {
    toBackground({ action: "jobError", jobId, error: String((err && err.message) || err) });
  }
});

parent.postMessage({ __vdhCapture: "ready" }, "*");
