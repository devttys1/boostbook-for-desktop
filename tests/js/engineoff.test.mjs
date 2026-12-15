// what the units send with the engine off (oil temp 0 °C, fuel 0 %, oil pressure below 0) isn't a reading, in
// Drive Replay too. An F20 drive in two legs (a private fixture, ios-app/tools/tests/fixtures/drive-f20-two-legs.bblog.gz: the
// saved drive's header with the car renamed and no VIN, its notes and every car reading; no GPS or motion).
// node --test tests/js/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { missing, fixtureText } from "./fixtures.mjs";
import { parseLog, engineOffNoValue } from "../../bmw_service_manager/static/replay/drivelog.js";

const FIXTURE = new URL("../../ios-app/tools/tests/fixtures/drive-f20-two-legs.bblog.gz", import.meta.url);
const skip = missing(FIXTURE);
const text = fixtureText(FIXTURE);
const raw = skip ? null : parseLog(text);
const all = (name) => raw.car.map(([t, v]) => [t, v[name]]).filter(([, v]) => v !== undefined);

test("the saved drive has the engine-off values as written (oil temp 0 at 384-396, 743-750, 1159-1165 s)", { skip }, () => {
  let names = [], zeros = 0;
  for (const line of text.split("\n").slice(1)) {
    if (!line) continue;
    const row = JSON.parse(line);
    if (row.channels) names = row.channels.map((c) => c.name);
    else if (row.car && row.car[names.indexOf("Oil temp")] === 0) zeros++;
  }
  assert.ok(zeros >= 20, `${zeros} readings of 0 °C`);
});

test("Drive Replay reads no Oil temp 0 °C, no Fuel level 0 %, no negative Oil pressure", { skip }, () => {
  const oil = all("Oil temp"), fuel = all("Fuel level"), press = all("Oil pressure");
  assert.ok(oil.length > 800 && oil.every(([, v]) => v > 40), `lowest oil temp ${Math.min(...oil.map(([, v]) => v))}`);
  assert.ok(fuel.length > 700 && fuel.every(([, v]) => v > 4), `lowest fuel ${Math.min(...fuel.map(([, v]) => v))}`);
  assert.ok(press.length > 1800 && press.every(([, v]) => v >= 0));
  // The rest at 0 stay: RPM 0 with the engine off, Load 0.
  assert.ok(all("RPM").some(([, v]) => v === 0) && all("Load").some(([, v]) => v === 0));
});

test("per channel, not 'zero is no value'", () => {
  assert.ok(engineOffNoValue("Oil temp", 0, true) && !engineOffNoValue("Oil temp", 0, false));
  assert.ok(engineOffNoValue("Fuel level", 0, true) && !engineOffNoValue("Fuel level", 6.7, true));
  assert.ok(engineOffNoValue("Oil pressure", -0.07, false) && !engineOffNoValue("Oil pressure", 0.06, true));
  assert.ok(!engineOffNoValue("Coolant", 0, true) && !engineOffNoValue("Boost", 0, true));
});
