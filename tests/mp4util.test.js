const fs = require("fs"), assert = require("assert");
const { execFileSync } = require("child_process");
const M = require("../mp4util.js");
const f = "/tmp/noFast.mp4";
// default ffmpeg mp4 = moov at END (no faststart) - exactly the hard case
execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=854x480:rate=25:duration=7", "-c:v", "libx264", "-pix_fmt", "yuv420p", f]);
// Reorder top-level boxes so `moov` is last (offsets in stco become wrong, irrelevant for header parsing)
function moovLast(b) {
  const parts = []; let o = 0, moov = null;
  while (o < b.length) { const s = b.readUInt32BE(o), t = b.toString("latin1", o + 4, o + 8); const box = b.subarray(o, o + s); (t === "moov" ? (moov = box) : parts.push(box)); o += s; }
  return Buffer.concat([...parts, moov]);
}
const buf = moovLast(fs.readFileSync(f));
const head = buf.subarray(0, 4096);
assert.equal(M.findMoov(head), null, "moov must NOT be in the head for this test to mean anything");
const tail = buf.subarray(buf.length - Math.min(buf.length, 2 * 1024 * 1024));
const info = M.findMoov(tail);
assert.equal(info.width, 854); assert.equal(info.height, 480);
assert.ok(Math.abs(info.duration - 7) < 0.1, "duration " + info.duration);
console.log("PASS moov-at-end -> ", info);
