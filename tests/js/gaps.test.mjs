// Drive Replay's lines between a channel's readings and the map's scale bar.
// node --test tests/js/*.test.mjs
//
// tests/fixtures/logger-drive-x1-f303-1030.bblog.gz: 200 s (140-340 s) of the X1's logger drive of
// 26 Nov at 10:30 am (session 71, STM32 0.1.50, imported by iOS 1.1 (56)): the DME's values come
// through the phone's F303 in turn, a burst of quick readings while one is a shown gauge, then
// 3 to 4 s without. No accelerometer or notes; positions moved; the car's name and the session out.
import { test } from "node:test";
import assert from "node:assert/strict";
import { missing, fixtureText } from "./fixtures.mjs";
import { parseLog, processLog, gapLimits, joinBreaks, engineMarks, JOIN_MIN, JOIN_MAX } from "../../bmw_service_manager/static/replay/drivelog.js";
import { metresPerPixel, roundLength, scaleFor } from "../../bmw_service_manager/static/replay/scale.js";

const fixture = (path) => fixtureText(new URL(path, import.meta.url));
const without = (path) => missing(new URL(path, import.meta.url));

/** Blank stretches between a channel's first and last value on the timeline. */
function breaks(values) {
  const first = values.findIndex(Number.isFinite);
  if (first < 0) return 0;
  let last = values.length - 1;
  while (!Number.isFinite(values[last])) last--;
  let n = 0;
  for (let i = first; i <= last; i++) if (!Number.isFinite(values[i]) && Number.isFinite(values[i - 1])) n++;
  return n;
}

/** A drive with one channel read at `times` (value: the time), the notes and stops given. */
function drive(times, { notes = [], stops = [] } = {}) {
  const lines = [JSON.stringify({ format: "boostbook-drive", version: 1, accel: "car" }),
    JSON.stringify({ t: 0, channels: [{ name: "Boost", unit: "bar" }] })];
  const rows = times.map((t) => ({ t, car: [t] }));
  for (const n of notes) rows.push({ t: n.t, note: n.text });
  for (const s of stops) rows.push({ t: s.t, stop: { until: s.until, label: "Stop" } });
  rows.sort((a, b) => a.t - b.t);
  return processLog(parseLog([...lines, ...rows.map((r) => JSON.stringify(r))].join("\n")));
}

/** F303's turns: `burst` quick readings 0.1 s apart, then `pause` s without, for `seconds`. */
function turns(seconds, burst = 8, pause = 3.6, from = 0) {
  const t = [];
  for (let at = from; at < from + seconds;) {
    for (let k = 0; k < burst; k++) { t.push(+at.toFixed(3)); at += 0.1; }
    at += pause;
  }
  return t;
}

test("a value read in turns through F303 is one line, joined between its readings", () => {
  const times = turns(120);
  const limits = gapLimits(times);
  // Counted, nearly every step is 0.1 s ('s median); by time, the 3.6 s turns are most of the drive.
  for (const l of limits) assert.ok(l >= 3 * 3.6 && l <= JOIN_MAX, `${l}`);
  const d = drive(times);
  const v = d.byName.Boost.values;
  assert.equal(breaks(v), 0);
  // Between two turns' readings the line goes straight from one to the next, not held.
  const a = times[7], b = times[8], mid = (a + b) / 2;
  assert.ok(Math.abs(v[Math.round(mid * d.rate)] - mid) < 0.1, "interpolated between the turns");
});

test("a channel that really stopped is still a gap: the phone's tunnel gone 15 s, the logger without it for minutes", () => {
  const times = [...turns(60), ...turns(60, 8, 3.6, 75), ...turns(60, 8, 3.6, 400)];
  const d = drive(times);
  const v = d.byName.Boost.values, at = (t) => v[Math.round(t * d.rate)];
  assert.equal(breaks(v), 2);
  assert.ok(Number.isNaN(at(68)), "15 s without (4 turns): a gap");
  assert.ok(Number.isNaN(at(300)), "minutes without: a gap");
  assert.ok(Number.isFinite(at(30)) && Number.isFinite(at(100)) && Number.isFinite(at(430)));
});

test("a fast channel still breaks after a few seconds without", () => {
  const times = [];
  for (let t = 0; t <= 60; t = +(t + 0.2).toFixed(1)) if (t < 20 || t > 23.2) times.push(t);
  const d = drive(times);
  assert.equal(breaks(d.byName.Boost.values), 1);
  for (const l of gapLimits(times)) assert.equal(l, JOIN_MIN);
});

test("the line never joins across the engine stopping, nor a joined drive's stop", () => {
  const times = turns(60);
  // Read in turns before and after the engine stopped, the turn across it as long as any other.
  const stopAt = times[Math.floor(times.length / 2)] + 0.8;
  const d = drive(times, { notes: [{ t: stopAt, text: "Engine stopped" }, { t: 1, text: "Engine started" }] });
  assert.equal(breaks(d.byName.Boost.values), 1, "one gap, where the engine stopped");
  assert.ok(Number.isNaN(d.byName.Boost.values[Math.round((stopAt + 1.5) * d.rate)]));
  const raw = parseLog([JSON.stringify({ format: "boostbook-drive", version: 1 }),
    JSON.stringify({ t: 5, note: "Engine stopped" }), JSON.stringify({ t: 9, stop: { until: 300 } })].join("\n"));
  assert.deepEqual(joinBreaks(raw), [{ t: 5, until: 5 }, { t: 9, until: 300 }]);
  // A step of 2 s or less across the engine stopping is joined as any other (the logger read through it).
  assert.deepEqual(gapLimits([0, 1, 2, 3], [{ t: 1.5, until: 1.5 }]), gapLimits([0, 1, 2, 3]));
});

test("the X1's drive of 26 Nov: the DME's values in turn through F303 are unbroken", { skip: without("../fixtures/logger-drive-x1-f303-1030.bblog.gz") }, () => {
  const d = processLog(parseLog(fixture("../fixtures/logger-drive-x1-f303-1030.bblog.gz")));
  // 's rule broke Boost 9 times here (the owner's screenshots of).
  for (const name of ["Boost", "Torque", "Oil temp", "Oil pressure", "Turbine in", "Exhaust", "Lambda", "Rail pressure", "Gear", "RPM", "Coolant"]) {
    assert.ok(d.byName[name], name);
    assert.equal(breaks(d.byName[name].values), 0, name);
  }
});

test("the map's scale bar from the zoom and latitude, without measuring the screen", () => {
  // MapLibre's numbers: 512-pixel tiles, 78,272 m a pixel at zoom 0 on the equator over 512.
  assert.ok(Math.abs(metresPerPixel(0, 0) - 40075016.686 / 512) < 1e-6);
  assert.ok(Math.abs(metresPerPixel(60, 1) - metresPerPixel(0, 0) / 4) < 1e-6, "half at 60°, half again a zoom in");
  assert.deepEqual([0.7, 1, 2.9, 3, 4.99, 7, 10, 1999].map(roundLength), [0.5, 1, 2, 3, 3, 5, 10, 1000]);
  // Chasing the car (zoom 18.6) in Brisbane: a few tens of metres; whole drive, kilometres.
  const close = scaleFor(-27.5, 18.6), far = scaleFor(-27.5, 10);
  assert.match(close.text, /^\d+ m$/);
  assert.ok(close.px > 40 && close.px <= 100, `${close.px}`);
  assert.match(far.text, /^\d+ km$/);
});

// the owner's X1 logger drive of 30 Nov at 5:28 pm (iOS's host-test fixture, trimmed): the engine started at
// 17.166 s and stopped at 1161.566 s; its wheels have no values from 848 s to 1194 s.
test("Engine started / stopped marked, engine off shaded, the wheels' gap left blank", { skip: without("../../ios-app/tools/tests/fixtures/drive-x1-1130-1728-gaps.bblog.gz") }, () => {
  const d = processLog(parseLog(fixture("../../ios-app/tools/tests/fixtures/drive-x1-1130-1728-gaps.bblog.gz")));
  assert.deepEqual(d.engine.markers.map((m) => [m.label, m.t]), [["Engine started", 17.166], ["Engine stopped", 1161.566]]);
  assert.equal(d.engine.off.length, 2);
  assert.deepEqual(d.engine.off[0], { t: 0, until: 17.166 });
  assert.equal(d.engine.off[1].t, 1161.566);
  assert.ok(Math.abs(d.engine.off[1].until - d.duration) < 1e-9);
  const fr = d.byName["Wheel FR"].values;
  const i = (t) => Math.round(t * d.rate);
  assert.ok(Number.isFinite(fr[i(500)]) && !Number.isFinite(fr[i(1000)]), "Wheel FR: a value at 500 s, none at 1000 s");
});

test("engineMarks: a restart ends the shade; no notes, no markers", () => {
  const notes = [{ t: 0, text: "Logger started" }, { t: 50, text: "Engine stopped" }, { t: 80, text: "Engine started" }];
  assert.deepEqual(engineMarks(notes, 100).off, [{ t: 50, until: 80 }]);
  assert.deepEqual(engineMarks([], 100), { markers: [], off: [] });
});
