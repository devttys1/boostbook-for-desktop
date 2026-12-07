// Drive Replay with a BLE CAN Logger session's accelerometer and slow channels.
// node --test tests/js/*.test.mjs
//
// tests/fixtures/logger-drive-x1-0854.bblog.gz: 4 min of the X1's drive of 25 Nov at 8:54 am
// (session 36, STM32 0.1.45, imported by iOS 1.1 (50)): its accelerometer thinned from 100 to 25
// readings a second, the logger's GPS from 20 to 5, positions moved by 6° and 2.5°, the car's name
// blanked; the end line is the app's, with the axes it learnt from the whole drive.
// The iOS tests' logger drives (ios-app/tools/tests/fixtures) have no GPS fix and no learnt axes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { missing, fixtureText } from "./fixtures.mjs";
import { parseLog, processLog, solveLoggerMount, gapLimits, JOIN_MIN } from "../../bmw_service_manager/static/replay/drivelog.js";

const fixture = (path) => fixtureText(new URL(path, import.meta.url));
const without = (path) => missing(new URL(path, import.meta.url));
const X1 = "../fixtures/logger-drive-x1-0854.bblog.gz", skip = without(X1);
const x1 = fixture(X1);
const G = 9.80665;
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const pct = (a, p) => { const s = Array.from(a).sort((x, y) => x - y); return s[Math.floor(p * (s.length - 1))]; };

/** Pearson correlation of forward g (over 1 s) against the car's wheel speed's change. */
function fitToWheels(d) {
  const sp = d.byName.Speed.values, h = d.rate;
  let n = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
  for (let i = h; i < d.n - h; i++) {
    const y = (sp[i + h] - sp[i - h]) / 3.6 / 2 / G;
    if (!Number.isFinite(y)) continue;
    let x = 0;
    for (let j = i - h; j <= i + h; j++) x += d.longG[j];
    x /= 2 * h + 1;
    n++; sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y;
  }
  return (n * sxy - sx * sy) / Math.sqrt((n * sxx - sx * sx) * (n * syy - sy * sy));
}

test("a logger drive's 'acc' rows are read, not skipped", { skip }, () => {
  const raw = parseLog(x1);
  assert.ok(raw.acc.length > 5000, `${raw.acc.length} accelerometer readings`);
  assert.deepEqual(raw.acc[0].length, 4);
  assert.equal(raw.motion.length, 0, "no iPhone motion in a logger session");
  assert.equal(raw.end.axes, "logger");
  assert.deepEqual(raw.end.forward, [0.19959, -0.01169, -0.97981], "the logger's axes aren't flipped as the iPhone's old ones were");
});

test("the logger's accelerometer, turned with the app's learnt axes, gives every motion view", { skip }, () => {
  const d = processLog(parseLog(x1));
  assert.equal(d.motionFrom, "logger");
  assert.ok(d.hasMotion, "the g-g plot, pitch and roll and the charts have motion");
  assert.equal(d.mount.upFrom, "logger");
  assert.equal(d.mount.forwardFrom, "logger");
  assert.ok(Math.abs(d.mount.scale - 1 / 0.97) < 0.01, `scaled by gravity at rest (0.97 g): ${d.mount.scale}`);
  for (const name of ["Pitch", "Roll", "Forward g", "Sideways g", "Turn rate"]) assert.equal(d.byName[name]?.group, "Logger", name);
  // Speeding up and braking, and bends both ways.
  assert.ok(pct(d.longG, 0.995) > 0.15 && pct(d.longG, 0.005) < -0.15, `forward g ${pct(d.longG, 0.005).toFixed(2)} to ${pct(d.longG, 0.995).toFixed(2)}`);
  assert.ok(pct(d.latG, 0.995) > 0.15 && pct(d.latG, 0.005) < -0.15, `sideways g ${pct(d.latG, 0.005).toFixed(2)} to ${pct(d.latG, 0.995).toFixed(2)}`);
  const fit = fitToWheels(d);
  assert.ok(fit > 0.85, `forward g follows the wheels' speed: r = ${fit.toFixed(3)}`);
  // A car's attitude: a few degrees, not the g-forces read as tilt.
  for (const k of ["pitch", "roll"]) {
    assert.ok(pct(d[k], 0.99) < 10 && pct(d[k], 0.01) > -10, `${k} ${pct(d[k], 0.01).toFixed(1)}° to ${pct(d[k], 0.99).toFixed(1)}°`);
  }
  assert.ok(d.yaw.some((w) => Math.abs(w) > 10), "turn rate from the GPS's course");
  assert.ok(d.channels.every((c) => !c.derived || c.group !== "iPhone"));
});

test("before the app learnt them, the axes are learnt from the drive, the same way", { skip }, () => {
  const raw = parseLog(x1);
  const learnt = raw.end;
  raw.end = { t: learnt.t, forward: [0, 0, -1], up: [0, 1, 0], learnt: false };
  const fixes = raw.gps.filter((g) => g[4] >= 0 && g[4] <= 50);
  const m = solveLoggerMount(raw, fixes);
  assert.equal(m.upFrom, "rest");
  assert.equal(m.forwardFrom, "drive");
  assert.equal(m.from, "GPS");
  assert.ok(dot(m.up, learnt.up) > 0.99, `up ${m.up.map((v) => v.toFixed(3))}`);
  assert.ok(dot(m.forward, learnt.forward) > 0.95, `forward ${m.forward.map((v) => v.toFixed(3))} against the app's`);
  const d = processLog(raw);
  assert.ok(fitToWheels(d) > 0.85);
});

test("no GPS fix and no learnt axes: forward from the car's speed (the iOS tests' X1 drive)", { skip: without("../../ios-app/tools/tests/fixtures/drive-x1-0922.bblog.gz") }, () => {
  const raw = parseLog(fixture("../../ios-app/tools/tests/fixtures/drive-x1-0922.bblog.gz"));
  const d = processLog(raw);
  assert.equal(d.hasGps, false);
  assert.equal(d.motionFrom, "logger");
  assert.equal(d.mount.forwardFrom, "drive");
  assert.equal(d.mount.from, "car speed");
  assert.ok(d.mount.up[1] < -0.9, `up along the logger's -y: ${d.mount.up.map((v) => v.toFixed(2))}`);
  assert.ok(fitToWheels(d) > 0.8, `r = ${fitToWheels(d).toFixed(3)}`);
});

test("a logger mounted another way round (the RAV4's: gravity along -x)", { skip: without("../../ios-app/tools/tests/fixtures/drive-rav4-1203.bblog.gz") }, () => {
  const d = processLog(parseLog(fixture("../../ios-app/tools/tests/fixtures/drive-rav4-1203.bblog.gz")));
  assert.equal(d.motionFrom, "logger");
  assert.ok(d.mount.up[0] < -0.9, `up along -x: ${d.mount.up.map((v) => v.toFixed(2))}`);
  assert.ok(Math.abs(dot(d.mount.forward, d.mount.up)) < 1e-6);
});

test("an iPhone drive keeps the iPhone's motion", () => {
  const head = JSON.stringify({ format: "boostbook-drive", version: 1, accel: "car", simulated: false, mount: { preset: "flat" } });
  const lines = [head];
  for (let i = 0; i < 300; i++) lines.push(JSON.stringify({ t: i / 25, m: [0, 0, -1, 0, 0.2, 0, 0, 0, 0] }));
  for (let i = 0; i < 300; i++) lines.push(JSON.stringify({ t: i / 25 + 0.001, acc: [0, 0, 1] }));
  const d = processLog(parseLog(lines.join("\n")));
  assert.equal(d.motionFrom, "phone");
  assert.equal(d.byName.Pitch.group, "iPhone");
});

// the logger reads coolant and intake air every 2 s; the chart joins them across their own step.
test("each channel joins across its own usual step, and breaks beyond 3 of them", () => {
  assert.deepEqual(gapLimits([0, 0.2, 0.4, 0.6, 0.8]), [JOIN_MIN, JOIN_MIN, JOIN_MIN, JOIN_MIN], "fast channels: 2.5 s (2 s before)");
  // Every 2 s: 3 steps (the usual step is read off bins about 12 % wide, rounded up).
  for (const limit of gapLimits([0, 2, 4, 6, 8, 10])) assert.ok(limit >= 6 && limit < 6.8, `${limit}`);
  // Every 2 s, then faster (the fixture's coolant): read every 2 s most of the drive, it joins 6 s
  // even where it's read faster (the drive's usual step counts as well as the one around).
  const mixed = [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30];
  for (let k = 1; k <= 30; k++) mixed.push(+(30 + k * 0.4).toFixed(1));
  const limits = gapLimits(mixed);
  assert.ok(limits[2] >= 6 && limits[2] < 6.8);
  assert.ok(limits.at(-1) >= 6 && limits.at(-1) < 6.8);
  const head = JSON.stringify({ format: "boostbook-drive", version: 1, accel: "car" });
  const lines = [head, JSON.stringify({ t: 0, channels: [{ name: "RPM", unit: "rpm" }, { name: "Coolant", unit: "°C" }] })];
  for (let t = 0; t <= 60; t = +(t + 0.2).toFixed(1)) {
    const slow = Math.abs(t / 2 - Math.round(t / 2)) < 1e-6 && (t < 30 || t >= 40); // every 2 s, none from 30 to 40 s
    const rpm = t < 20 || t > 23; // a 3 s gap
    lines.push(JSON.stringify({ t, car: [rpm ? 900 : null, slow ? 80 + t / 10 : null] }));
  }
  const d = processLog(parseLog(lines.join("\n")));
  const v = (name, t) => d.byName[name].values[Math.round(t * d.rate)];
  for (const t of [1, 3.3, 9.9, 27.1]) assert.ok(Number.isFinite(v("Coolant", t)), `coolant joined at ${t} s`);
  assert.ok(Math.abs(v("Coolant", 3) - 80.3) < 0.01, "and in between, not held");
  assert.ok(Number.isNaN(v("Coolant", 35)), "a 12 s gap still breaks");
  assert.ok(Number.isNaN(v("RPM", 22)), "a fast channel's 3 s gap still breaks");
  // The fixture's: coolant and intake air every 2 s, unbroken.
  if (skip) return;
  const x = processLog(parseLog(x1));
  for (const name of ["Coolant", "Intake air"]) {
    const vals = x.byName[name].values;
    const first = vals.findIndex(Number.isFinite);
    let last = vals.length - 1;
    while (!Number.isFinite(vals[last])) last--;
    let breaks = 0;
    for (let i = first; i <= last; i++) if (!Number.isFinite(vals[i])) breaks++;
    assert.equal(breaks, 0, `${name}: no breaks`);
  }
});

// a trip the app joined from two sessions: its stop line, and the motion over both legs.
test("a joined drive's stop is read, and both legs play on one timeline", { skip }, () => {
  const lines = x1.trimEnd().split("\n");
  const head = JSON.parse(lines[0]);
  const body = lines.slice(1, -1), end = lines.at(-1);
  const legT = 240 + 197;
  const second = body.map((l) => { const r = JSON.parse(l); if (typeof r.t === "number") r.t = +(r.t + legT).toFixed(3); return JSON.stringify(r); });
  const joined = [JSON.stringify({ ...head, legs: [{ t: 0 }, { t: legT }] }), ...body,
    JSON.stringify({ t: 240, stop: { label: "Refuel", until: legT } }), JSON.stringify({ t: 240, note: "Refuel, 3 min 17 s (fuel 18 % to 92 %)" }),
    ...second, end].join("\n");
  const d = processLog(parseLog(joined));
  assert.deepEqual(d.stops, [{ t: 240, label: "Refuel", until: legT }]);
  assert.ok(d.duration > legT + 239, `${d.duration} s`);
  assert.equal(d.motionFrom, "logger");
  assert.ok(fitToWheels(d) > 0.85, "the motion lines up in both legs");
  assert.ok(d.notes.some((n) => n.text.startsWith("Refuel")));
});
