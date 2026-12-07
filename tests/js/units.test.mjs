// Drive Replay's units (bmw-service-manager): the app's Settings > Units, else SI. Same sums as Units.swift.
import { test } from "node:test";
import assert from "node:assert/strict";
import { shownUnit, shownText, currentUnits, METRIC } from "../../bmw_service_manager/static/replay/units.js";
import { channelText } from "../../bmw_service_manager/static/replay/drivelog.js";

const US = { pressure: "psi", temperature: "°F", distance: "miles", economy: "mpg (US)", torque: "lb-ft" };

test("no units from the app: as kept", () => {
  delete globalThis.BOOSTBOOK_UNITS;
  assert.deepEqual(currentUnits(), METRIC);
  assert.equal(shownText(1.24, "bar", 2), "1.24 bar");
  assert.equal(channelText({ name: "Boost", unit: "bar", digits: 2 }, 1.24), "1.24 bar");
});

test("each conversion", () => {
  assert.equal(shownText(1.24, "bar", 2, true, US), "18.0 psi");
  assert.equal(shownText(-0.5, "bar", 2, true, US), "-7.3 psi");
  assert.equal(shownText(1.24, "bar", 2, true, { ...METRIC, pressure: "kPa" }), "124 kPa");
  assert.equal(shownText(100, "kPa", 0, true, METRIC), "1.00 bar");
  assert.equal(shownText(150, "mbar", 0, true, US), "2.18 psi");
  assert.equal(shownText(90, "°C", 0, true, US), "194 °F");
  assert.equal(shownText(100, "km/h", 0, true, US), "62 mph");
  assert.equal(shownText(16.09344, "km", 1, true, US), "10.0 mi");
  assert.equal(shownText(400, "Nm", 0, true, US), "295 lb-ft");
  assert.equal(shownText(6.4, "l/100 km", 1, true, US), "36.8 mpg");
  assert.equal(shownText(6.4, "l/100 km", 1, true, { ...METRIC, economy: "mpg (UK)" }), "44.1 mpg");
  assert.equal(shownText(0, "l/100 km", 1, true, US), "999.0 mpg");
  assert.equal(shownText(12, "rpm", 0, true, US), "12 rpm");
  assert.equal(shownUnit("V", US).unit, "V");
});

test("channels follow the app's choice", () => {
  globalThis.BOOSTBOOK_UNITS = US;
  try {
    assert.equal(channelText({ name: "Boost", unit: "bar", digits: 2 }, 1.24), "18.0 psi");
    assert.equal(channelText({ name: "Coolant", unit: "°C", digits: 0 }, 90), "194 °F");
    assert.equal(channelText({ name: "Gear", kind: "count" }, 3), "3");
    assert.equal(channelText({ name: "Regen", unit: "", states: ["Off", "On"] }, 1), "On");
  } finally {
    delete globalThis.BOOSTBOOK_UNITS;
  }
});
