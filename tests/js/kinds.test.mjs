// Drive Replay's channel kinds (static/replay/drivelog.js): on/off values and the gear as steps, the gear's
// N and R, no needle for either:
//   node --test tests/js/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { channelKind, channelText, parseLog, processLog } from "../../bmw_service_manager/static/replay/drivelog.js";

const regen = { name: "Regen", unit: "", group: "DPF", digits: 0, min: 0, max: 1, states: ["Off", "On"] };
const gear = { name: "Gear", unit: "", group: "Chassis", digits: 0, min: -2, max: 10, kind: "count", labels: { "-2": "P", "-1": "R", 0: "N" } };
const boost = { name: "Boost", unit: "bar", group: "Engine", digits: 2, min: -0.5, max: 2 };

test("kinds: a state, the gear (also from a log written before), the rest bars", () => {
  assert.equal(channelKind(regen), "state");
  assert.equal(channelKind(gear), "count");
  assert.equal(channelKind({ name: "Gear", unit: "", digits: 0, min: -1, max: 10 }), "count");
  assert.equal(channelKind(boost), "bar");
});

test("text: N for neutral, R for reverse, the digit, a state's word, a number with its unit", () => {
  assert.equal(channelText(gear, 0), "N");
  assert.equal(channelText(gear, -1), "R");
  assert.equal(channelText(gear, -2), "P");
  assert.equal(channelText(gear, 3.9), "4");
  assert.equal(channelText({ name: "Gear", digits: 0 }, 0), "N");
  assert.equal(channelText(regen, 1), "On");
  assert.equal(channelText(boost, 1.234), "1.23 bar");
  assert.equal(channelText(boost, NaN), "—");
});

test("timeline: the gear and Regen hold each value until the next reading, boost is joined", () => {
  const head = { format: "boostbook-drive", version: 1, name: "t", started: "2026-11-25T00:00:00Z", car: {}, mount: { preset: "upright" } };
  const fix = (t, lat) => JSON.stringify({ t, gps: [-33.8 + lat, 151.2, 10, 5, 5, 10, 1, 0, 5] });
  const lines = [JSON.stringify(head), JSON.stringify({ t: 0, channels: [regen, gear, boost] })];
  for (let t = 0; t <= 4; t++) lines.push(fix(t, t * 0.0001));
  lines.push(JSON.stringify({ t: 0, car: [0, 2, 0] }), JSON.stringify({ t: 1, car: [1, 3, 1] }), JSON.stringify({ t: 2, car: [1, 3, 1] }));
  const d = processLog(parseLog(lines.join("\n")));
  const i = Math.round(0.5 * d.rate);
  assert.equal(d.byName.Gear.values[i], 2);
  assert.equal(d.byName.Regen.values[i], 0);
  assert.ok(Math.abs(d.byName.Boost.values[i] - 0.5) < 0.05);
});
