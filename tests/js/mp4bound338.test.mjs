// The overlay's MP4 reader and export on hostile or huge input.
// node --test tests/js/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readMp4 } from "../../bmw_service_manager/static/overlay/mp4.js";
import { inMemoryBytes, MEMORY_LIMIT } from "../../bmw_service_manager/static/overlay/export.js";

const u32 = (v) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
const box = (type, ...body) => {
  const b = body.flat();
  return [...u32(8 + b.length), ...[...type].map((c) => c.charCodeAt(0)), ...b];
};
const full = (type, ...body) => box(type, 0, 0, 0, 0, ...body);

/** A video file of one track whose stsz says `count` samples of `fixed` bytes each. */
function mp4(count, fixed = 1) {
  const tkhd = full("tkhd", new Array(80).fill(0));
  const mdhd = full("mdhd", u32(0), u32(0), u32(1000), u32(0), 0, 0, 0, 0);
  const hdlr = full("hdlr", u32(0), [..."vide"].map((c) => c.charCodeAt(0)), new Array(12).fill(0), 0);
  const stbl = box("stbl", full("stsz", u32(fixed), u32(count)));
  const moov = box("moov", box("trak", tkhd, box("mdia", mdhd, hdlr, box("minf", stbl))));
  return new Blob([Uint8Array.from([...box("ftyp", [..."isom"].map((c) => c.charCodeAt(0)), u32(0)), ...moov])]);
}

test("a sample count past the file's size is refused, not allocated", async () => {
  await assert.rejects(readMp4(mp4(0xfffffff0)), /damaged/);
});

test("a count the file can hold still reads", async () => {
  const v = await readMp4(mp4(10));
  assert.equal(v.tracks[0].table.n, 10);
});

test("an in-memory export over the limit is refused up front; a short one isn't", () => {
  const bitrate = Math.round(1920 * 1080 * 30 * 0.14);
  assert.ok(inMemoryBytes(bitrate, 60) < MEMORY_LIMIT, "a minute at 1080p30");
  assert.ok(inMemoryBytes(bitrate, 30 * 60) > MEMORY_LIMIT, "half an hour at 1080p30");
});
