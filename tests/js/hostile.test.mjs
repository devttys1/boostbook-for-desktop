// Drive Replay on hostile or damaged files: odd timestamps, a truncated .bblog.gz, a long many-channel drive.
// node --test tests/js/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { blrToLog, crc16, fixed } from "../../bmw_service_manager/static/replay/blr.js";
import { RECORD_TYPE } from "../../bmw_service_manager/static/replay/blr-schema.js";
import { readLog, parseLog, processLog, MAX_HOURS } from "../../bmw_service_manager/static/replay/drivelog.js";

const fields = { gps: ["lat", "lon", "alt", "hacc", "vacc", "speed", "sacc", "course", "cacc"] };
const HEAD = JSON.stringify({ format: "boostbook-drive", version: 1, accel: "car", fields });
/** A made-up fix (nowhere real) `t` seconds in, heading north at 15 m/s. */
const fix = (t) => JSON.stringify({ t, gps: [10 + t * 15 / 111195, 20, 100, 3, 4, 15, 0.5, 0, 3] });
/** A drive of `seconds`, a fix a second, then `tail` lines. */
const log = (seconds, tail = []) => [HEAD, ...Array.from({ length: seconds + 1 }, (_, t) => fix(t)), ...tail].join("\n");

/** Runs `f`, failing if it takes longer than `ms` (a hang shows as a slow test, not a stuck run). */
function quick(ms, f) {
  const start = performance.now();
  const out = f();
  assert.ok(performance.now() - start < ms, `took ${Math.round(performance.now() - start)} ms`);
  return out;
}

for (const [what, t] of [["10 hours on", 36000], ["30 days on", 30 * 86400], ["1e999 (Infinity)", "1e999"], ["2^63 µs", 2 ** 63 / 1e6]]) {
  test(`a last fix at ${what} is a clock that jumped: dropped, the drive opens`, () => {
    const drive = quick(2000, () => processLog(parseLog(log(60, [`{"t":${t},"gps":[10,20,100,3,4,15,0.5,0,3]}`]))));
    assert.equal(drive.duration, 60);
  });
}

test("a car row or the end line far past the drive: dropped too", () => {
  const drive = processLog(parseLog(log(60, ['{"t":0,"channels":[{"name":"RPM","unit":"rpm"}]}', '{"t":1,"car":[900]}',
    '{"t":9000000,"car":[900]}', '{"t":9000000,"end":{"reason":"x"}}'])));
  assert.equal(drive.duration, 60);
});

test(`a drive whose times really run past ${MAX_HOURS} hours: a plain message, not a hang`, () => {
  // A fix every 30 min for 30 hours: no jump, just too long.
  const lines = [HEAD, ...Array.from({ length: 61 }, (_, k) => fix(k * 1800))].join("\n");
  assert.throws(() => quick(2000, () => processLog(parseLog(lines))), /up to 24 hours/);
});

test("rows out of order are put in order", () => {
  const lines = [HEAD, fix(0), fix(2), fix(1), fix(3), '{"t":0,"channels":[{"name":"RPM","unit":"rpm"}]}',
    '{"t":2,"car":[2000]}', '{"t":1,"car":[1000]}'].join("\n");
  const raw = parseLog(lines);
  assert.deepEqual(raw.gps.map((g) => g[0]), [0, 1, 2, 3]);
  assert.deepEqual(raw.car.map((c) => c[0]), [1, 2]);
});

test("a .BLR with one record at 2^63 µs opens without it", () => {
  const bytes = [];
  let seq = 0;
  const le = (v, n) => Array.from({ length: n }, (_, i) => Number((BigInt(v) >> BigInt(8 * i)) & 0xffn));
  const record = (type, us, payload) => {
    const r = [0xa5, type, ...le(payload.length, 2), ...le(seq++, 4), ...le(us, 8), ...payload];
    bytes.push(...r, ...le(crc16(Uint8Array.from(r), 1), 2));
  };
  for (let i = 0; i < 20; i++) record(RECORD_TYPE.OBD_PID, 1_000_000 + i * 250_000, [0x41, 0x0c, 0, 0x0b, 0xb8]);
  record(RECORD_TYPE.OBD_PID, 2n ** 63n - 1n, [0x41, 0x0c, 0, 0x0b, 0xb8]);
  const { text } = blrToLog(Uint8Array.from(bytes), "LOG_00337_20261205-0707.BLR");
  const raw = quick(2000, () => parseLog(text));
  assert.ok(raw.car.length > 5 && raw.car.at(-1)[0] < 10, `last car row at ${raw.car.at(-1)?.[0]}`);
});

test("a .bblog.gz cut short opens with what was read", async () => {
  const text = log(600);
  const gz = gzipSync(Buffer.from(text));
  // Without its trailer (8 bytes): all of it.
  const whole = await readLog(new Uint8Array(gz.subarray(0, gz.length - 8)));
  assert.equal(processLog(parseLog(whole)).duration, 600);
  // Cut at 60 %: the start of the drive.
  const cut = await readLog(new Uint8Array(gz.subarray(0, Math.floor(gz.length * 0.6))));
  const drive = processLog(parseLog(cut));
  assert.ok(drive.duration > 60 && drive.duration < 600, `${drive.duration} s`);
  // Nothing readable: says so.
  await assert.rejects(readLog(new Uint8Array([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3, 0xff, 0xff])), /damaged/);
});

test("numbers formatted fast, ties still to the even digit as the app writes them", () => {
  assert.equal(fixed(1220.25, 1), "1220.2");
  assert.equal(fixed(0.375, 2), "0.38");
  assert.equal(fixed(1.005, 2), "1.00");
  assert.equal(fixed(-0.125, 2), "-0.12");
  assert.equal(fixed(123.456789, 3), "123.457");
  const xs = Array.from({ length: 200000 }, (_, i) => i * 0.0137 - 500);
  quick(1500, () => xs.forEach((x) => fixed(x, 3)));
});

// (R-6): the page keeps the file's bytes for the .bblog export, not the log's text beside the drive.
test("a plain .bblog is kept gzipped, a .bblog.gz and a .BLR as they are; each exports the drive's log", async () => {
  const { keepLog, exportLog, logBytes } = await import("../../bmw_service_manager/static/replay/drivelog.js");
  const { gunzipSync } = await import("node:zlib");
  const text = log(3600);
  const plain = await logBytes(new TextEncoder().encode(text).buffer);
  const kept = await keepLog(plain, "drive.bblog");
  assert.ok(kept[0] === 0x1f && kept[1] === 0x8b && kept.length < plain.length / 4, `gzipped: ${kept.length} of ${plain.length} bytes`);
  const out = await exportLog(kept, "drive.bblog");
  assert.equal(gunzipSync(Buffer.from(await out.arrayBuffer())).toString(), text);
  const gz = new Uint8Array(gzipSync(text));
  assert.equal(await keepLog(gz, "drive.bblog.gz"), gz, "a .bblog.gz is kept as it is");
  assert.equal(gunzipSync(Buffer.from(await (await exportLog(gz)).arrayBuffer())).toString(), text);
});
