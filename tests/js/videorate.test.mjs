// Video sync with the clocks running at different rates (R-10): a logger's clock runs up to 0.25 % fast
//, so a 10-minute video drifted up to 1.4 s off the drive with one offset. A pretend GoPro on the public
// sample drive (synthetic telemetry, as tests/ui/test_overlay_ui.py's), its clock `ppm` off the drive's.
// node --test tests/js/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { parseLog, processLog, at } from "../../bmw_service_manager/static/replay/drivelog.js";
import { autoSync, driveTime, videoTime } from "../../bmw_service_manager/static/overlay/sync.js";

const sample = new URL("../../bmw_service_manager/static/sample-drive.bblog.gz", import.meta.url);
const drive = processLog(parseLog(gunzipSync(readFileSync(sample)).toString()));

/** GoPro telemetry for `dur` s of video from `start` s into the drive, the drive's clock running `ppm` fast. */
function gopro({ start, dur, ppm, gps = true, utc = true }) {
  const k = 1 + ppm * 1e-6, d = (s) => start + s * k;
  let seed = 7;
  const noise = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 - 0.5; };
  const R = [[0.2, 0.97, 0.1], [-0.95, 0.2, 0.2], [0.17, -0.12, 0.97]]; // mounted at an angle
  const t = { gps: [], utc: [], accel: [], found: true };
  if (gps) for (let s = 0; s < dur; s += 1 / 18) t.gps.push({ t: s, speed: at(drive, drive.speed, d(s) - 0.3) + noise() * 0.3, fix: 3 });
  if (utc) for (let s = 0; s < dur; s += 1) t.utc.push({ t: s, date: new Date(drive.started.getTime() + (d(s) + 0.6) * 1000) });
  for (let s = 0; s < dur; s += 1 / 200) {
    const f = at(drive, drive.longG, d(s)), l = at(drive, drive.latG, d(s));
    const v = [f * 9.81 + noise() * 3, l * 9.81 + noise() * 3, 9.81 + noise() * 3];
    const c = R.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
    t.accel.push({ t: s, x: c[0], y: c[1], z: c[2] });
  }
  return t;
}

/** The worst error (s) of the sync's drive time across the video, against the truth. */
function worst(r, { start, dur, ppm }) {
  let e = 0;
  for (let s = 0; s <= dur; s += dur / 20) e = Math.max(e, Math.abs(driveTime(r, s) - (start + s * (1 + ppm * 1e-6))));
  return e;
}

test(" R-10: driveTime and videoTime are each other's inverse; no rate is 1", () => {
  const sync = { offset: 37.5, rate: 1.002 };
  for (const v of [0, 12.3, 299.9]) assert.ok(Math.abs(videoTime(sync, driveTime(sync, v)) - v) < 1e-9);
  assert.equal(driveTime({ offset: 10 }, 5), 15);
  assert.equal(videoTime({ offset: 10 }, 15), 5);
});

for (const [name, opts, method] of [
  ["GPS time and speed, the drive's clock 2000 ppm fast", { gps: true, utc: true, ppm: 2000 }, "gps"],
  ["GPS speed alone, 2300 ppm fast", { gps: true, utc: false, ppm: 2300 }, "gps-search"],
  ["the accelerometer alone, 2000 ppm fast", { gps: false, utc: false, ppm: 2000 }, "accel"],
  ["GPS time and speed, the drive's clock 1000 ppm slow", { gps: true, utc: true, ppm: -1000 }, "gps"],
]) {
  test(` R-10: ${name}: the rate is allowed for, within a frame or two across a 5-minute video`, () => {
    const truth = { start: 37.37, dur: 300, ...opts };
    const r = autoSync(drive, { duration: truth.dur, created: null }, gopro(truth));
    assert.equal(r.method, method);
    assert.ok(Math.abs((r.rate - 1) * 1e6 - truth.ppm) < 400, `rate ${r.rate}`);
    assert.ok(worst(r, truth) < 0.08, `worst ${worst(r, truth)} s`);
    // One offset alone would be up to half the drift out at the ends.
    assert.ok(worst({ offset: r.offset + (r.rate - 1) * truth.dur / 2 }, truth) > 0.1);
    assert.match(r.detail, new RegExp(`clock runs [0-9.]+ % ${truth.ppm > 0 ? "fast" : "slow"}`));
  });
}

test(" R-10: the same clocks: rate about 1, nothing said about it", () => {
  const truth = { start: 37.37, dur: 300, ppm: 0 };
  const r = autoSync(drive, { duration: truth.dur, created: null }, gopro(truth));
  assert.ok(Math.abs(r.rate - 1) < 300e-6, `rate ${r.rate}`);
  assert.ok(worst(r, truth) < 0.08, `worst ${worst(r, truth)} s`);
  assert.doesNotMatch(r.detail, /clock runs/);
});

test(" R-10: a video under 2 minutes keeps one offset (rate 1)", () => {
  const truth = { start: 37.37, dur: 100, ppm: 2000 };
  const r = autoSync(drive, { duration: truth.dur, created: null }, gopro(truth));
  assert.equal(r.rate, 1);
  assert.doesNotMatch(r.detail, /clock runs/);
});
