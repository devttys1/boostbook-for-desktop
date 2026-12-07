// Drive Replay's chart values: the picker's groups, the cap on lines, the choice kept per car.
// node --test tests/js/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { missing, fixtureText } from "./fixtures.mjs";
import { parseLog, processLog } from "../../bmw_service_manager/static/replay/drivelog.js";
import { MAX_LINES, usualChart, chartGroups, addNames, chartKey, firstChart, matches } from "../../bmw_service_manager/static/replay/chartpick.js";

// The X1's DME values through F303 (tests/fixtures/README.md): many values, in groups.
const FIXTURE = new URL("../fixtures/logger-drive-x1-f303-1030.bblog.gz", import.meta.url);
const skip = missing(FIXTURE);
const drive = skip ? null : processLog(parseLog(fixtureText(FIXTURE)));
const every = skip ? [] : [...drive.phone, ...drive.channels].map((c) => c.name);

test("the picker lists every value once, in the Values tab's groups and order", { skip }, () => {
  const groups = chartGroups(drive);
  assert.deepEqual(groups.flatMap((g) => g.names).sort(), [...new Set(every)].sort());
  assert.ok(groups.length > 1, groups.map((g) => g.group).join(", "));
  // Each group's values together, the first group's first value the Values tab's first.
  assert.equal(groups[0].names[0], every[0]);
  for (const g of groups) assert.ok(g.group && g.names.length, g.group);
});

test("more values than the cap: the cap is twelve", { skip }, () => {
  assert.equal(MAX_LINES, 12);
  assert.ok(every.length > MAX_LINES, `${every.length} values`);
});

test("adding values stops at the cap and says how many didn't fit", { skip }, () => {
  const eleven = every.slice(0, 11);
  // One more: fits exactly.
  assert.deepEqual(addNames(eleven, [every[11]]), { names: every.slice(0, 12), left: 0 });
  // Two more: one fits, one left.
  assert.deepEqual(addNames(eleven, [every[11], every[12]]), { names: every.slice(0, 12), left: 1 });
  // Full: nothing more, each one counted.
  assert.deepEqual(addNames(every.slice(0, 12), every.slice(12, 15)), { names: every.slice(0, 12), left: 3 });
  // Already there: not added twice, not counted as left out.
  assert.deepEqual(addNames(every.slice(0, 12), [every[0], every[5]]), { names: every.slice(0, 12), left: 0 });
  // A whole group from none.
  const { names, left } = addNames([], every);
  assert.equal(names.length, MAX_LINES);
  assert.equal(left, every.length - MAX_LINES);
});

test("a car's choice is kept under its name and model; cars without either share one", () => {
  assert.equal(chartKey({ name: "X1", model: "X1 sDrive18d (F48)" }), "replayChart:X1 · X1 sDrive18d (F48)");
  assert.notEqual(chartKey({ name: "X1", model: "X1 sDrive18d (F48)" }), chartKey({ name: "Wagon", model: "320d (F31)" }));
  assert.equal(chartKey({ name: "", model: "" }), "replayChart:");
  assert.equal(chartKey(undefined), "replayChart:");
});

test("a drive starts with its car's choice, else the last made, else the usual; only its own values, twelve at most", { skip }, () => {
  const usual = usualChart(drive);
  assert.ok(usual.length > 0 && usual.length <= 6, usual.join(", "));
  // The car's speed, not the GPS's too.
  if (drive.byName.Speed) assert.ok(!usual.includes("GPS speed"));
  // Nothing kept: the usual.
  assert.deepEqual(firstChart(drive, null, null), usual);
  // The car's choice, without values this drive doesn't have.
  assert.deepEqual(firstChart(drive, ["Not a value", every[3], every[1]], ["RPM"]), [every[3], every[1]]);
  // None on this car: none.
  assert.deepEqual(firstChart(drive, [], ["RPM"]), []);
  // The car's choice has none of this drive's values: the last made on any car.
  assert.deepEqual(firstChart(drive, ["Not a value"], [every[2]]), [every[2]]);
  // Nor that: the usual.
  assert.deepEqual(firstChart(drive, ["Not a value"], ["Nor this"]), usual);
  // Kept before the cap: twelve.
  assert.deepEqual(firstChart(drive, every, null), every.slice(0, MAX_LINES));
});

test("the search box finds a value by any words of its name or group, in any case", () => {
  assert.ok(matches("Rail pressure", "Engine", "rail"));
  assert.ok(matches("Rail pressure", "Engine", "PRESS rail"));
  assert.ok(matches("Rail pressure", "Engine", "engine"));
  assert.ok(matches("Rail pressure", "Engine", ""));
  assert.ok(!matches("Rail pressure", "Engine", "boost"));
  assert.ok(!matches("Rail pressure", "Engine", "rail boost"));
});
