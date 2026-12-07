// Drive Replay's picker minors: hostile value names, a drive with no car values.
// node --test tests/js/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseLog, processLog } from "../../bmw_service_manager/static/replay/drivelog.js";
import { chartGroups, firstChart, usualChart } from "../../bmw_service_manager/static/replay/chartpick.js";

const fields = { gps: ["lat", "lon", "alt", "hacc", "vacc", "speed", "sacc", "course", "cacc"] };

/** A made-up minute heading north at 15 m/s (nowhere real), with `channels` read every second. */
function drive(channels = []) {
  const lines = [JSON.stringify({ format: "boostbook-drive", version: 1, accel: "car", fields })];
  if (channels.length) lines.push(JSON.stringify({ t: 0, channels: channels.map((name) => ({ name, unit: "" })) }));
  for (let t = 0; t <= 60; t++) {
    lines.push(JSON.stringify({ t, gps: [10 + t * 15 / 111195, 20, 100, 3, 4, 15, 0.5, 0, 3] }));
    if (channels.length) lines.push(JSON.stringify({ t, v: channels.map((_, k) => k + t) }));
  }
  return processLog(parseLog(lines.join("\n")));
}

test("a kept name like 'constructor' or 'toString' is not a value of the drive", () => {
  const d = drive();
  for (const n of ["constructor", "toString", "__proto__", "hasOwnProperty"]) assert.equal(d.byName[n], undefined, n);
  // None of them the drive's: the usual chart, not a "channel" with no values.
  assert.deepEqual(firstChart(d, ["constructor", "toString"], null), usualChart(d));
  assert.ok(!usualChart(d).includes("constructor"));
});

test("a value really named 'constructor' is found as itself", () => {
  const d = drive(["constructor", "RPM"]);
  assert.equal(d.byName.constructor?.name, "constructor");
  assert.deepEqual(firstChart(d, ["constructor"], null), ["constructor"]);
});

test("a drive with no car values still charts the phone's", () => {
  const d = drive();
  assert.equal(d.channels.length, 0);
  const names = chartGroups(d).flatMap((g) => g.names);
  assert.ok(names.includes("GPS speed"), names.join(", "));
  assert.ok(usualChart(d).includes("GPS speed"));
});
