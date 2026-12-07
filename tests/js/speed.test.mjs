// Drive Replay's readout: the more accurate speed where both the car's and the GPS's were read.
// node --test tests/js/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { missing, fixtureText } from "./fixtures.mjs";
import { parseLog, processLog, value, speedAt, carSpeedError, gpsKeepsTime, GPS_FRESH } from "../../bmw_service_manager/static/replay/drivelog.js";

const fixture = (path) => processLog(parseLog(fixtureText(new URL(path, import.meta.url))));
// A tester's F20 logger drive (tests/fixtures/README.md): the iPhone's fixes about 6 s behind the car's readings.
const TESTER = new URL("../fixtures/tester-f20-166.bblog.gz", import.meta.url);
const skipTester = missing(TESTER);
const tester = skipTester ? null : fixture(TESTER);
// The sample drive: the simulated car's speed and the GPS's keep time.
const sample = fixture("../../bmw_service_manager/static/sample-drive.bblog.gz");

/**
 * A made-up drive of `seconds`: the car's Speed 5 times a second (`car(t)`, km/h, or undefined for none) and a fix
 * each second (`gps(t)`: [km/h, sacc m/s], or undefined for none), moving north.
 */
function made(seconds, car, gps) {
  const lines = [JSON.stringify({ format: "boostbook-drive", version: 1, name: "made", car: { name: "Made" } }),
    JSON.stringify({ t: 0, channels: [{ name: "Speed", unit: "km/h", group: "Chassis", digits: 0, min: 0, max: 250 }] })];
  let lat = -33.8;
  for (let t = 0; t <= seconds; t = Math.round((t + 0.2) * 10) / 10) {
    const c = car(t);
    if (c !== undefined) lines.push(JSON.stringify({ t, car: [c] }));
    const g = Number.isInteger(t) ? gps(t) : undefined;
    if (g) {
      lines.push(JSON.stringify({ t, gps: [lat, 151.2, 30, 5, 5, g[0] / 3.6, g[1], 0, 2] }));
      lat += g[0] / 3.6 / 111320;
    }
  }
  return processLog(parseLog(lines.join("\n")));
}

test("the car's speed may be off by half its last digit and 1 % (its tyres)", () => {
  assert.equal(carSpeedError(0), 0.5);
  assert.equal(carSpeedError(100), 1.5);
  assert.ok(Math.abs(carSpeedError(100, 1) - 1.05) < 1e-9);
});

test("both read, the GPS's more accurate (±0.4 km/h against ±1.5): the GPS's, marked so", () => {
  const d = made(90, (t) => (t < 10 ? 0 : 100), (t) => [t < 10 ? 0 : 98.5, 0.1]);
  assert.ok(gpsKeepsTime(d));
  const s = speedAt(d, 60.3);
  assert.deepEqual([s.from, s.both], ["gps", true]);
  assert.ok(Math.abs(s.kmh - 98.5) < 0.1, s.kmh);
  // At a crawl with a poorer fix (±1.1 km/h against ±0.6): the car's.
  const slow = made(90, () => 12, () => [12.2, 0.3]);
  assert.deepEqual([speedAt(slow, 60).from, speedAt(slow, 60).both], ["car", true]);
  assert.equal(speedAt(slow, 60).kmh, 12);
});

test("a GPS without an estimate of its speed's error, or a fix gone stale: the car's", () => {
  const none = made(90, () => 80, () => [79, -1]);
  assert.deepEqual([speedAt(none, 60).from, speedAt(none, 60).both], ["car", false]);
  // The fixes stop for 10 s (a tunnel): the car's there, the GPS's again after.
  const tunnel = made(120, () => 80, (t) => (t > 50 && t < 60 ? undefined : [79.5, 0.1]));
  assert.equal(speedAt(tunnel, 30).from, "gps");
  assert.deepEqual([speedAt(tunnel, 55).from, speedAt(tunnel, 55).both], ["car", false]);
  assert.equal(speedAt(tunnel, 90).from, "gps");
  assert.equal(GPS_FRESH, 2);
});

test("only one read: that one", () => {
  // No car speed: the GPS's.
  const gpsOnly = made(60, () => undefined, () => [50, 0.5]);
  assert.deepEqual([speedAt(gpsOnly, 30).from, speedAt(gpsOnly, 30).both], ["gps", false]);
  // No fixes: the car's.
  const carOnly = made(60, () => 50, () => undefined);
  assert.deepEqual([speedAt(carOnly, 30).from, speedAt(carOnly, 30).both], ["car", false]);
});

test("a GPS that doesn't keep time with the car (the F20's iPhone, 6 s late): the car's wherever it was read", { skip: skipTester }, () => {
  assert.ok(!gpsKeepsTime(tester));
  let checked = 0;
  for (let t = 0; t < tester.duration; t += 0.5) {
    const s = speedAt(tester, t);
    if (Number.isFinite(value(tester, "Speed", t))) { assert.equal(s.from, "car", `at ${t}`); checked++; }
    else assert.equal(s.from, "gps", `at ${t}`);
  }
  assert.ok(checked > 1000, `${checked}`);
  // The car stops at 481 s; the iPhone's fixes say 48 km/h then: the car's 5, not the GPS's.
  assert.ok(Math.abs(speedAt(tester, 480.2).kmh - 5) < 1, speedAt(tester, 480.2).kmh);
  // Made up the same way: the GPS's 6 s late through a stop and a pull away.
  const v = (t) => (t % 40 < 20 ? 0 : Math.min(80, (t % 40 - 20) * 8));
  const late = made(400, v, (t) => [v(Math.max(0, t - 6)), 0.1]);
  assert.ok(!gpsKeepsTime(late));
  assert.equal(speedAt(late, 75).from, "car");
});

test("the sample drive: the GPS's when moving, the car's standing; never a choice of under 2 s", () => {
  assert.ok(gpsKeepsTime(sample));
  assert.deepEqual([speedAt(sample, 0).from, speedAt(sample, 0).kmh], ["car", 0]);
  let gps = 0, moving = 0, last = null, since = 0;
  for (let i = 0; i < sample.n; i++) {
    const t = i / sample.rate, s = speedAt(sample, t);
    if (s.kmh > 30) { moving++; if (s.from === "gps") gps++; }
    if (last && s.from !== last) {
      assert.ok(t - since >= 2, `${last} for ${(t - since).toFixed(2)} s before ${t.toFixed(2)}`);
      since = t;
    }
    last = s.from;
  }
  assert.ok(gps > 0.9 * moving, `${gps} of ${moving}`);
});
