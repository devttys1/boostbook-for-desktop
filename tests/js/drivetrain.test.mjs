// Drive Replay drew a tester's F20 M140i (rear-drive, manual) as a front-drive car: its log's car says chassis F20
// but no drivetrain (its type key isn't in the app's table), and the replay fell back to the front wheels.
// node --test tests/js/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { missing, fixtureText } from "./fixtures.mjs";
import { parseLog, processLog, drivetrain, chassisCode } from "../../bmw_service_manager/static/replay/drivelog.js";

const TESTER = new URL("../fixtures/tester-f20-166.bblog.gz", import.meta.url);
const dt = (car, axles = []) => drivetrain(car, Object.fromEntries(axles.map((n) => [n, { name: n }])));

test("a tester's F20 drive (tests/fixtures/tester-f20-166.bblog.gz) is rear-drive with no xDrive", { skip: missing(TESTER) }, () => {
  const text = fixtureText(TESTER);
  const drive = processLog(parseLog(text));
  const car = drive.header.car;
  assert.equal(car.driven, undefined, "the old log says nothing of its drivetrain");
  assert.deepEqual(drivetrain(car, drive.byName), { driven: "rear", xdrive: "none" });
});

test("rear-drive chassis (F20/F21/F22/F87, G20 and the rest)", () => {
  for (const chassis of ["F20", "F21", "F22", "F23", "F87", "F30", "F10", "G20", "G11", "G05", "E90", "E84", "I01"]) {
    assert.deepEqual(dt({ chassis }), { driven: "rear", xdrive: "none" }, chassis);
  }
  // An order's series as the model and chassis, the type key's LCI, a model with the chassis in brackets.
  assert.deepEqual(dt({ model: "F020" }), { driven: "rear", xdrive: "none" });
  assert.deepEqual(dt({ chassis: "F20 LCI" }), { driven: "rear", xdrive: "none" });
  assert.deepEqual(dt({ model: "1 Series (5-door) (F20)" }), { driven: "rear", xdrive: "none" });
});

test("xDrive on a rear-drive chassis: the transfer case to the front axle", () => {
  assert.deepEqual(dt({ chassis: "F20", model: "1 Series M135i xDrive (F20)" }), { driven: "rear", xdrive: "front" });
  assert.deepEqual(dt({ chassis: "G20", model: "3 Series 330i xDrive (G20)" }), { driven: "rear", xdrive: "front" });
  // The type key unknown but the LMV answered: its Front axle value says xDrive.
  assert.deepEqual(dt({ chassis: "F20", model: "F020" }, ["Front axle"]), { driven: "rear", xdrive: "front" });
  // The app's word (from the type key) as written.
  assert.deepEqual(dt({ chassis: "F30", xdrive: "front", driven: "rear" }), { driven: "rear", xdrive: "front" });
});

test("UKL/FAAR (F39/F40/F44/F45/F46/F48/F52...) drive the front; xDrive's clutch the rear", () => {
  for (const chassis of ["F39", "F40", "F44", "F45", "F46", "F48", "F52", "U06", "U11", "F56", "R56"]) {
    assert.deepEqual(dt({ chassis }), { driven: "front", xdrive: "none" }, chassis);
  }
  assert.deepEqual(dt({ chassis: "F48", model: "X1 xDrive18d (F48)" }), { driven: "front", xdrive: "rear" });
  assert.deepEqual(dt({ chassis: "F48" }, ["Rear axle"]), { driven: "front", xdrive: "rear" });
  assert.deepEqual(dt({ chassis: "F60", model: "Cooper S ALL4 (F60)" }), { driven: "front", xdrive: "rear" });
  // The app's word wins: an sDrive X1 the type key told.
  assert.deepEqual(dt({ chassis: "F48", xdrive: "none", driven: "front" }, ["Rear axle"]), { driven: "front", xdrive: "none" });
});

test("a car with no chassis keeps the old rule (the axle values), and other makes aren't read as BMWs", () => {
  assert.deepEqual(dt({}), { driven: "front", xdrive: "none" });
  assert.deepEqual(dt({}, ["Rear axle"]), { driven: "front", xdrive: "rear" });
  assert.deepEqual(dt({}, ["Front axle"]), { driven: "rear", xdrive: "front" });
  assert.equal(chassisCode({ model: "S3 (8P)" }), "");
  assert.equal(chassisCode({ model: "Hilux" }), "");
  assert.equal(chassisCode({ chassis: "g020" }), "G20");
});
