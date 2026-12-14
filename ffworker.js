// Dedicated worker that runs ffmpeg.wasm (single-threaded core) to remux / merge into MP4.
// Inputs are Blobs mounted read-only with WORKERFS (no copy into the wasm heap); only the output
// lives in memory, so the practical output limit is ~1.8 GB (wasm32 heap max is 2 GB).
//   in : { id, inputs: [{ name, blob }], attempts: [[...args]], output }
//   out: { id, type: "progress", ratio } | { id, type: "done", blob, attempt, log } | { id, type: "error", error, log }
/* global createFFmpegCore */
"use strict";
importScripts("ffmpeg/ffmpeg-core.js");

let corePromise = null;
let logLines = [];
let currentId = null;

function loadCore() {
  if (!corePromise) {
    // ffmpeg-core replaces Module.locateFile with its own, which reads the wasm URL from the
    // "#<base64 JSON>" suffix of mainScriptUrlOrBlob (that's how @ffmpeg/ffmpeg passes it).
    const coreURL = new URL("ffmpeg/ffmpeg-core.js", self.location.href).href;
    const wasmURL = new URL("ffmpeg/ffmpeg-core.wasm", self.location.href).href;
    corePromise = createFFmpegCore({
      mainScriptUrlOrBlob: coreURL + "#" + btoa(JSON.stringify({ wasmURL, workerURL: "" }))
    }).then((core) => {
      core.setLogger(({ message }) => {
        logLines.push(message);
        if (logLines.length > 400) logLines.splice(0, 200);
      });
      core.setProgress(({ progress }) => {
        if (currentId != null && progress >= 0 && progress <= 1) {
          self.postMessage({ id: currentId, type: "progress", ratio: progress });
        }
      });
      return core;
    });
  }
  return corePromise;
}

self.onmessage = async ({ data }) => {
  const { id, inputs, attempts, output } = data;
  currentId = id;
  logLines = [];
  let core;
  try {
    core = await loadCore();
  } catch (e) {
    self.postMessage({ id, type: "error", error: "Could not load ffmpeg: " + ((e && e.message) || e), log: "" });
    return;
  }
  const FS = core.FS;
  const dir = "/in" + id;
  try {
    FS.mkdir(dir);
    FS.mount(FS.filesystems.WORKERFS, { blobs: inputs.map((i) => ({ name: i.name, data: i.blob })) }, dir);
    for (let a = 0; a < attempts.length; a++) {
      const args = attempts[a].map((x) => (typeof x === "string" ? x.replace(/^@in\//, dir + "/") : String(x)));
      try {
        FS.unlink(output);
      } catch {
        /* not there */
      }
      core.exec(...args, output);
      const ret = core.ret;
      core.reset();
      let size = 0;
      try {
        size = FS.stat(output).size;
      } catch {
        /* no output */
      }
      if (ret === 0 && size > 0) {
        const bytes = FS.readFile(output);
        FS.unlink(output);
        const blob = new Blob([bytes], { type: "video/mp4" });
        self.postMessage({ id, type: "done", blob, attempt: a, log: logLines.slice(-30).join("\n") });
        return;
      }
    }
    self.postMessage({ id, type: "error", error: "ffmpeg could not convert this stream to MP4", log: logLines.slice(-40).join("\n") });
  } catch (e) {
    const msg = String((e && e.message) || e);
    self.postMessage({
      id,
      type: "error",
      error: /memory|Aborted|OOM|grow/i.test(msg) ? "Video is too large to convert in the browser (limit ≈ 1.8 GB)" : msg,
      log: logLines.slice(-40).join("\n")
    });
  } finally {
    currentId = null;
    try {
      FS.unmount(dir);
      FS.rmdir(dir);
    } catch {
      /* ignore */
    }
  }
};
