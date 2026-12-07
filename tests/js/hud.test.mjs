// Drive Replay's readout on a tester's F20 logger drive (tests/fixtures/tester-f20-166.bblog.gz).
// node --test tests/js/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { missing, fixtureText } from "./fixtures.mjs";
import { parseLog, processLog, value, at, before, hudRows, speedAt, hasValues } from "../../bmw_service_manager/static/replay/drivelog.js";

const FIXTURE = new URL("../fixtures/tester-f20-166.bblog.gz", import.meta.url);
const skip = missing(FIXTURE);
const text = fixtureText(FIXTURE);
const raw = skip ? null : parseLog(text);
const drive = skip ? null : processLog(raw);
const times = (name) => raw.car.filter(([, v]) => v[name] !== undefined).map(([t]) => t);

test("the readout's rows are the values the drive has: no Torque or xDrive on a rear-drive F20", { skip }, () => {
  assert.ok(!hasValues(drive, "Torque") && !hasValues(drive, "Rear axle"));
  assert.deepEqual(hudRows(drive), ["RPM", "Throttle valve", "Boost", "Height"]);
  // the drive was saved with "Throttle": it opens as the throttle valve.
  assert.ok(raw.channels.some((c) => c.name === "Throttle valve") && !raw.channels.some((c) => c.name === "Throttle"));
  // A drive with the pedal shows it, not the throttle too; at most four values then Height.
  const lines = text.split("\n");
  const more = [lines[0],
    JSON.stringify({ t: 0, channels: ["Pedal", "Throttle", "Torque", "Rear axle", "Boost", "Coolant"].map((name) => ({ name, unit: "%" })) }),
    JSON.stringify({ t: 0, car: [1, 2, 3, 4, 5, 6] }), JSON.stringify({ t: 1, car: [1, 2, 3, 4, 5, 6] }),
    JSON.stringify({ t: 0, gps: [-33.4, 149.5, 700, 5, 5, 0, 0.2, -1, -1] }), JSON.stringify({ t: 1, gps: [-33.4, 149.5, 700, 5, 5, 0, 0.2, -1, -1] })];
  const awd = processLog(parseLog(more.join("\n")));
  assert.deepEqual(hudRows(awd), ["Pedal", "Torque", "Rear axle", "Boost", "Height"]);
});

test("Speed 255 (OBD's 'not available', parked with the engine off) is no value", { skip }, () => {
  assert.ok(raw.car.every(([, v]) => v.Speed !== 255));
  for (const t of [700, 1000, 1300]) {
    assert.ok(!Number.isFinite(value(drive, "Speed", t)), `no car speed at ${t}`);
    assert.equal(speedAt(drive, t).from, "gps");
    assert.ok(speedAt(drive, t).kmh < 10, `parked at ${t}`);
  }
});

test("wherever RPM, Speed and Throttle valve were read in the last 0.25 s, the readout has them", { skip }, () => {
  for (const name of ["RPM", "Speed", "Throttle valve"]) {
    const pt = times(name);
    let checked = 0;
    for (let t = pt[0]; t < pt.at(-1); t += 0.02) {
      const k = before(pt, t);
      if (t - pt[k] >= 0.25) continue;
      checked++;
      assert.ok(Number.isFinite(value(drive, name, t)), `${name} at ${t.toFixed(2)} s, read at ${pt[k]}`);
    }
    assert.ok(checked > 10000, `${name}: ${checked}`);
  }
});

test("the drive's blank stretches are the logger's own: no reading of RPM, Speed or Throttle valve for over 4 s", { skip }, () => {
  // The car moving through an intersection at 580-589 s and 1455-1461 s: nothing read, the readout says so.
  for (const [name, from, to] of [["RPM", 580, 589], ["Throttle valve", 580, 589], ["RPM", 1455.5, 1461], ["Throttle valve", 1457.2, 1461.2]]) {
    assert.equal(times(name).filter((t) => t > from && t < to).length, 0, `${name} read in ${from}-${to}`);
    assert.ok(!Number.isFinite(value(drive, name, (from + to) / 2)));
  }
  // The speed is the GPS's there, and the readout says whose.
  assert.equal(speedAt(drive, 585).from, "gps");
  // Read: the car's.
  assert.equal(speedAt(drive, 1462.7).from, "car");
  assert.ok(Math.abs(speedAt(drive, 1462.7).kmh - 23) < 1);
});

test("a reading just after a gap shows at once, not one sample later", () => {
  const d = { n: 3, rate: 25, x: 0 };
  assert.equal(at(d, Float32Array.from([NaN, 5, 5]), 0.01), 5);
  assert.equal(at(d, Float32Array.from([5, NaN, NaN]), 0.03), 5);
  assert.ok(Number.isNaN(at(d, Float32Array.from([NaN, NaN, 5]), 0.01)));
});
