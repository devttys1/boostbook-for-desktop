// Drive Replay's reader for the BLE CAN Logger's .BLR files (static/replay/blr.js), in Node:
//   node --test tests/js/*.test.mjs        (tests/test_replay_site.py runs it under pytest)
// It must read the shared fixture exactly as the iOS app does: the reference log is the app's own
// import of it (ios-app/tools/tests/BlrTests.swift checks the same file), and the logger's
// tools/firmware/blr.py reads the same fixture.
import { test } from "node:test";
import assert from "node:assert/strict";
import { missing, fixtureBytes, fixtureText } from "./fixtures.mjs";
import { fileURLToPath } from "node:url";
import { blrToLog, readBlr, crc16, navPvt, obdValue, eventNote, jsonNumber, looksLikeBlr, startInName, assistBursts } from "../../bmw_service_manager/static/replay/blr.js";
import { readLog, parseLog, processLog, CHANNEL_RENAMES } from "../../bmw_service_manager/static/replay/drivelog.js";

const root = (p) => fileURLToPath(new URL(`../../${p}`, import.meta.url));
const NAME = "LOG_00042_20261111-0805.BLR";
const FIXTURE = root(`ios-app/tools/tests/fixtures/${NAME}`), REFERENCE = root("ios-app/tools/tests/fixtures/LOG_00042_20261111-0805.bblog");
const skip = missing(FIXTURE, REFERENCE);
const fixture = fixtureBytes(FIXTURE);
const reference = fixtureText(REFERENCE);

/** Writes records the way the logger's firmware does (records.c), as BlrTests.swift's BlrWriter. */
function writer() {
  const bytes = [];
  let seq = 0;
  const le = (v, n) => Array.from({ length: n }, (_, i) => Number((BigInt(v) >> BigInt(8 * i)) & 0xffn));
  return {
    bytes,
    record(type, t, payload) {
      const r = [0xa5, type, ...le(payload.length, 2), ...le(seq++, 4), ...le(1_000_000 + Math.round(t * 1e6), 8), ...payload];
      bytes.push(...r, ...le(crc16(Uint8Array.from(r), 1), 2));
    },
    le,
  };
}

test("the shared fixture reads as the iOS app reads it", { skip }, () => {
  const s = readBlr(fixture);
  assert.deepEqual(s.header, { version: 1, deviceId: [1, 2, 3, 4, 5, 6, 7, 8], fwVersion: 0x00010000, sessionId: 42, wakeReasons: 1, vin: null });
  assert.equal(s.records.length, 3 + 1 + 100 * 2 + 20 * 4 + 1 + 1);
  assert.equal(s.skippedBytes, 6);
  assert.equal(s.missingRecords, 3);
  assert.equal(s.records[0].tUs, 1_000_000n);
});

test("the fixture becomes the same drive log as the iOS app's import of it", { skip }, () => {
  const { text, vin } = blrToLog(fixture, NAME);
  const ours = text.trim().split("\n").map((l) => JSON.parse(l));
  // the reference is an old drive, saved with "Throttle": through the old-name mapping it's "Throttle valve".
  const recorded = reference.trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(recorded.some((l) => l.channels?.some((c) => c.name === "Throttle")), "the reference still names the old channel");
  const theirs = recorded.map((l) => (l.channels ? { ...l, channels: l.channels.map((c) => ({ ...c, name: CHANNEL_RENAMES[c.name] ?? c.name })) } : l));
  assert.equal(vin, "WBA00000SAMPLE001", "the VIN the logger read, from its event");
  assert.ok(!text.includes("SAMPLE001"), "but not in the log: logs get shared");
  assert.equal(ours.length, theirs.length);
  // The header names the app and the car (the app knows it from its garage); the rest must agree.
  const { name, app, car, ...head } = ours[0];
  const { name: n2, app: a2, car: c2, ...head2 } = theirs[0];
  assert.deepEqual(head, head2);
  assert.match(name, /^Drive .* \(logger\)$/);
  assert.deepEqual(ours.slice(1), theirs.slice(1));
});

test("Drive Replay opens the session: a track, car values, notes", { skip }, async () => {
  const drive = processLog(parseLog(await readLog(new Blob([fixture]), NAME)));
  assert.ok(drive.hasGps);
  assert.ok(drive.duration > 20 && drive.duration < 22);
  for (const name of ["RPM", "Speed", "Coolant", "Throttle valve", "Battery"]) assert.ok(drive.byName[name], name);
  assert.ok(drive.raw.notes.some((n) => n.text.includes("bad storage block")));
});

test("damage is read around", { skip }, () => {
  const torn = fixture.slice();
  torn[64 + 20] ^= 0xff; // the first record's payload
  assert.equal(readBlr(torn).records.length, readBlr(fixture).records.length - 1);
  const headless = fixture.slice(64);
  assert.equal(readBlr(headless).header, null);
  assert.equal(readBlr(headless).records.length, readBlr(fixture).records.length);
  assert.ok(looksLikeBlr(headless, "LOG_1.BLR") && !looksLikeBlr(headless, "x.bblog") && looksLikeBlr(fixture));
  assert.throws(() => blrToLog(new TextEncoder().encode("not a log"), "x.BLR"), /isn't a BLE CAN Logger session/);
});

test("the accelerometer's samples go in by time", () => {
  const w = writer();
  const pvt = new Array(92).fill(0);
  Object.assign(pvt, { 4: 0xea, 5: 0x07, 6: 11, 7: 11, 8: 8, 9: 5, 10: 0, 11: 0x07, 20: 3, 21: 1, 23: 9 });
  w.record(1, 0, pvt);
  const samples = [[0, 0, 1000], [100, -50, 990], [200, -100, 980]].flatMap((xyz) => xyz.flatMap((v) => w.le(v & 0xffff, 2)));
  w.record(7, 0.5, [...w.le(100, 2), ...samples]);
  w.record(8, 0.505, w.le(14100, 2));
  const rows = blrToLog(Uint8Array.from(w.bytes), "x.BLR").text.trim().split("\n").map((l) => JSON.parse(l));
  const acc = rows.filter((r) => r.acc);
  assert.deepEqual(acc.map((r) => r.t), [0.5, 0.51, 0.52]);
  assert.deepEqual(acc[1].acc, [0.1, -0.05, 0.99]);
  assert.equal(rows[0].started, "2026-11-11T08:05:00Z");
  // The battery reading (0.505 s) waits for its fifth of a second to fill, so it's written last.
  assert.equal(rows.slice(1).map((r) => (r.acc ? "a" : r.car ? "c" : "")).join(""), "aaac");
});

test("UBX-NAV-PVT, OBD formulas, events, numbers", () => {
  assert.equal(navPvt(new Uint8Array(91)), null, "too short");
  const obd = [[0x0c, [0x1f, 0x40], "RPM", 2000], [0x0d, [88], "Speed", 88], [0x05, [130], "Coolant", 90], [0x0f, [65], "Intake air", 25],
    [0x04, [255], "Load", 100], [0x11, [0], "Throttle valve", 0], [0x0b, [180], "Manifold", 180], [0x42, [0x37, 0x14], "Battery", 14.1]];
  for (const [pid, d, name, v] of obd) {
    const [n, x] = obdValue(pid, d);
    assert.equal(n, name);
    assert.ok(Math.abs(x - v) < 1e-9, `${name} ${x}`);
  }
  assert.equal(obdValue(0x99, [1]), null);
  assert.equal(obdValue(0x0c, [1]), null);
  assert.equal(eventNote(15, 2345), "GPS first fix after 2.3 s");
  assert.equal(eventNote(16, 100), "GPS at 10 Hz while logging: the module can't do 20 Hz");
  assert.equal(eventNote(14, (3 << 20) | (40 << 8) | 1), "GPS assistance from the phone: 40 frames taken, 3 refused");
  assert.equal(eventNote(5, 0), null);
  assert.equal(eventNote(4, 6), "Logger session ended: stopped from the app");
  assert.equal(eventNote(4, 1), "Logger session ended");
  assert.equal(eventNote(99, 0), "Logger event 99");
  assert.equal(jsonNumber(-0.0001, 3), "0");
  assert.equal(jsonNumber(149.5501300, 7), "149.55013");
  assert.equal(startInName(NAME).toISOString(), "2026-11-11T08:05:00.000Z");
  assert.equal(startInName("LOG_00042_NOTIME.BLR"), null);
});

const notesOf = (text) => text.trim().split("\n").map((l) => JSON.parse(l)).filter((r) => r.note !== undefined);

test("GPS assistance: one note a burst, at its start, with its final count", () => {
  const w = writer();
  const assist = (t, acked, refused = 0) => w.record(5, t, [...w.le(14, 2), ...w.le(0x0b | (acked << 8) | (refused << 20), 4)]);
  w.record(5, 0, [...w.le(1, 2), ...w.le(1, 4)]); // BOOT
  [4, 7, 10, 13, 16, 19, 22, 25, 28, 31, 34, 36].forEach((n, k) => { // the 24 Nov drive's: 12 events in 0.8 s
    assist(62.683 + k * 0.07, n);
    w.record(2, 62.7 + k * 0.07, [0x01, 0x0c, 0, 0x0d, 0x70]);
  });
  assist(70, 40); // 6 s later: its own note
  assist(300, 43, 2); // the phone's next assistance
  assist(301, 45, 2);
  const bytes = Uint8Array.from(w.bytes);
  const s = readBlr(bytes);
  const bursts = assistBursts(s.records, (r) => Number(r.tUs - s.records[0].tUs) / 1e6);
  assert.equal(bursts.first.size, 3);
  assert.equal(bursts.merged.size, 12);
  const notes = notesOf(blrToLog(bytes, "LOG_00001_20261123-2322.BLR").text).filter((n) => n.note.startsWith("GPS assistance"));
  assert.deepEqual(notes, [
    { t: 62.683, note: "GPS assistance from the phone: 36 frames taken" },
    { t: 70, note: "GPS assistance from the phone: 40 frames taken" },
    { t: 300, note: "GPS assistance from the phone: 45 frames taken, 2 refused" },
  ]);
});

test("a real session (ble-can-logger's fixture, STM32 0.1.27): the M10's fixes at 20 Hz, one assistance note", { skip: missing(root("ios-app/tools/tests/fixtures/session-f48-drive.BLR")) }, () => {
  // The iOS app's import of the same file (BlrTests.swift, blrGnssTests): of its 67 fixes, 52 in the drive (
  // those rougher than 10 m left out, as gpsdrop stretches and a note), the same notes.
  const real = fixtureBytes(root("ios-app/tools/tests/fixtures/session-f48-drive.BLR"));
  const rows = blrToLog(real, "LOG_00006_20261122-0505.BLR").text.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(rows.filter((r) => r.gps).length, 52);
  assert.equal(rows.filter((r) => r.gpsdrop).reduce((n, r) => n + r.gpsdrop.n, 0), 15);
  const gps = rows.filter((r) => r.note?.startsWith("GPS")).map((r) => r.note);
  assert.deepEqual(gps, ["GPS assistance from the phone: 31 frames taken", "GPS fix", "GPS first fix after 78.2 s",
    "GPS: 15 of the logger's fixes left out (accuracy over 10 m: 15)"]);
});

test("OBD 0D's 0xFF is 'not available', not 255 km/h", () => {
  assert.equal(obdValue(0x0d, [0xff]), null);
  assert.deepEqual(obdValue(0x0d, [0x54]), ["Speed", 84]);
});
