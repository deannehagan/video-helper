/* MP4 output via ffmpeg.wasm (runs in ffworker.js). Used by the offscreen document and capture.html.
 * Everything is stream-copied (no quality loss, fast); re-encoding is only a fallback for codecs
 * MP4 can't hold (e.g. Vorbis audio, VP8 video).
 *   FFMux.toMp4([{ name, blob }], { onProgress(ratio), signal }) -> Promise<Blob>
 *   - one input:  remux it (WebM/MKV/MOV/TS/fMP4 -> MP4)
 *   - two inputs: first = video, second = audio; merged into one MP4 */
(function (root) {
  "use strict";

  const COMMON = ["-hide_banner", "-loglevel", "error", "-stats"];
  const TAIL = ["-sn", "-dn", "-map_metadata", "-1", "-avoid_negative_ts", "make_zero", "-movflags", "+faststart", "-strict", "-2", "-f", "mp4"];

  function plan(inputs) {
    const ins = inputs.flatMap((i) => ["-i", "@in/" + i.name]);
    const maps =
      inputs.length > 1 ? ["-map", "0:v:0", "-map", "1:a:0"] : ["-map", "0:v:0?", "-map", "0:a:0?"];
    return [
      // 1) pure stream copy (H.264/HEVC/AV1/VP9 + AAC/MP3/Opus/AC-3)
      [...COMMON, ...ins, ...maps, "-c", "copy", ...TAIL],
      // 2) audio codec not allowed in MP4 (Vorbis, PCM...): keep video, re-encode audio
      [...COMMON, ...ins, ...maps, "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", ...TAIL],
      // 3) last resort: re-encode everything (slow, but always produces a standard MP4)
      [...COMMON, ...ins, ...maps, "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", ...TAIL]
    ];
  }

  let seq = 0;

  function toMp4(inputs, { onProgress, signal } = {}) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) return reject(new Error("Cancelled"));
      const worker = new Worker("ffworker.js"); // fresh worker per job: frees the wasm heap afterwards
      const id = ++seq;
      const stop = () => {
        worker.terminate();
        reject(new Error("Cancelled"));
      };
      if (signal) signal.addEventListener("abort", stop, { once: true });
      const end = () => {
        if (signal) signal.removeEventListener("abort", stop);
        worker.terminate();
      };
      worker.onmessage = ({ data }) => {
        if (data.id !== id) return;
        if (data.type === "progress") {
          if (onProgress) onProgress(data.ratio);
        } else if (data.type === "done") {
          end();
          resolve(data.blob);
        } else {
          end();
          if (data.log) console.warn("[vdh] ffmpeg log:\n" + data.log);
          reject(new Error(data.error));
        }
      };
      worker.onerror = (e) => {
        end();
        reject(new Error("ffmpeg worker failed: " + (e.message || "unknown error")));
      };
      worker.postMessage({ id, inputs, attempts: plan(inputs), output: "/out.mp4" });
    });
  }

  root.FFMux = { toMp4, plan };
})(typeof self !== "undefined" ? self : globalThis);
