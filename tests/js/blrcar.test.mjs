// Drive Replay decodes the car's values in a raw .BLR (blrcar.js) as the iOS app's import does: UDS_DID, F303
// split by its DDID_DEFINE events, LIVE_VALUES by their LIVE_LIST, through the app's own gauge formulas
// (gauge-table.js, generated from the Swift specs). The X1 fixtures' reference lines are the app's import of them
// (ios-app/tools/tests/GaugeTable163Tests.swift checks they still are).
import { test } from "node:test";
import assert from "node:assert/strict";
import { missing, fixtureBytes, fixtureText } from "./fixtures.mjs";
import { fileURLToPath } from "node:url";
import { blrToLog, crc16, jsonNumber, fixed, eventNote } from "../../bmw_service_manager/static/replay/blr.js";
import { CarValues, carPlan, channelSpecs, evalExpr, makeOf, variants, liveItem, signalKey, obdKey } from "../../bmw_service_manager/static/replay/blrcar.js";
import { RECORD_TYPE } from "../../bmw_service_manager/static/replay/blr-schema.js";
import { GAUGE_TABLE } from "../../bmw_service_manager/static/replay/gauge-table.js";
import { CHANNEL_RENAMES } from "../../bmw_service_manager/static/replay/drivelog.js";

const root = (p) => fileURLToPath(new URL(`../../${p}`, import.meta.url));
const fixturePath = (name) => root(`ios-app/tools/tests/fixtures/${name}`);
const fixture = (name) => fixtureBytes(fixturePath(name));
const carLines = (text) => text.trim().split("\n").filter((l) => l.includes('"channels":') || l.includes('"car":[')).map((l) => JSON.parse(l));

for (const name of ["session-x1-1125-uds", "session-x1-f303-logger"]) {
  test(`${name}: every channel's values as the app's import gives them`, { skip: missing(fixturePath(`${name}.BLR`), fixturePath(`${name}.car.jsonl`)) }, () => {
    const { text } = blrToLog(fixture(`${name}.BLR`), `${name}.BLR`);
    // the references were saved with "Throttle": through the old-name mapping, as an old drive opens.
    const recorded = carLines(fixtureText(fixturePath(`${name}.car.jsonl`)));
    assert.ok(recorded.some((l) => l.channels?.some((c) => c.name === "Throttle")), "the reference still names the old channel");
    const ours = carLines(text);
    const theirs = recorded.map((l) => (l.channels ? { ...l, channels: l.channels.map((c) => ({ ...c, name: CHANNEL_RENAMES[c.name] ?? c.name })) } : l));
    assert.equal(ours.length, theirs.length);
    ours.forEach((l, i) => assert.deepEqual(l, theirs[i], `line ${i}`));
    const names = new Set(ours.filter((l) => l.channels).flatMap((l) => l.channels.map((c) => c.name)));
    for (const dme of ["Boost", "Torque", "Oil temp", "Exhaust", "Gearbox oil"]) assert.ok(names.has(dme), `${dme} from the DME's F303`);
  });
}

test("the X1's F303 values come out of the DDE's definitions, the DSC's and LMV's as they are", { skip: missing(fixturePath("private-3b27120d.BLR")) }, () => {
  const { text } = blrToLog(fixture("private-3b27120d.BLR"), "private-3b27120d.BLR");
  const lines = carLines(text);
  const last = lines.filter((l) => l.channels).pop().channels.map((c) => c.name);
  for (const n of ["Boost", "Oil pressure", "Gear", "Rear axle", "Clutch stress", "Slip", "Wheel FL"]) assert.ok(last.includes(n), n);
  const gear = lines.filter((l) => l.channels).pop().channels.find((c) => c.name === "Gear");
  assert.deepEqual(gear.labels, { "-2": "P", "-1": "R", 0: "N" });
  assert.equal(gear.kind, "count");
  assert.ok(!text.includes("Logger event 20"), "DDID_DEFINE is no note");
});

/** Writes records the way the logger's firmware does, as blr.test.mjs's. */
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
const rec = (type, payload) => ({ type, payload: Uint8Array.from(payload) });
const define = (ecu, did, sub, hex) => {
  const arg = (ecu | (did << 8) | (sub << 24)) >>> 0;
  return rec(RECORD_TYPE.EVENT, [20, 0, arg & 0xff, (arg >>> 8) & 0xff, (arg >>> 16) & 0xff, arg >>> 24, ...[...hex].map((c) => c.charCodeAt(0))]);
};
const uds = (ecu, did, data) => rec(RECORD_TYPE.UDS_DID, [0, ecu, did & 0xff, did >> 8, ...data]);

test("F303 splits by the definitions standing at each record (BlrTunnel37Tests' case)", () => {
  const cv = new CarValues(), out = [];
  for (const r of [
    define(0x12, 0xf303, 3, ""), define(0x12, 0xf303, 1, "48410102"), define(0x12, 0xf303, 1, "44BF0104"),
    uds(0x12, 0xf303, [1, 2, 0x10, 0x11, 0x12, 0x13]),
    define(0x12, 0xf303, 3, ""), define(0x12, 0xf303, 1, "4CF00102"), define(0x12, 0xf303, 1, "46F00201"),
    uds(0x12, 0xf303, [0xaa, 0xbb, 0xcc]),
    uds(0x29, 0xdbe4, [1, 2, 3, 4, 5, 6, 7, 8]),
    uds(0x99, 0xf303, [1, 2]),   // another unit's F303: its own (none), so as it is
  ]) out.push(...cv.reads(r).map((x) => [x.key, [...x.data]]));
  assert.deepEqual(out, [
    ["12:4841", [1, 2]], ["12:44BF", [0x10, 0x11, 0x12, 0x13]],
    ["12:4CF0", [0xaa, 0xbb]], ["12:46F0", [0, 0xcc]],
    ["29:DBE4", [1, 2, 3, 4, 5, 6, 7, 8]], ["99:F303", [1, 2]],
  ]);
  const short = new CarValues();
  short.reads(define(0x12, 0xf303, 1, "48410102"));
  short.reads(define(0x12, 0xf303, 1, "44BF0104"));
  assert.deepEqual(short.reads(uds(0x12, 0xf303, [1, 2, 0x10])).map((x) => x.key), ["12:4841"], "a short record: the sources that fit");
});

test("LIVE_VALUES map back through the LIVE_LIST to their signals and OBD PIDs", () => {
  // Items: ENET 22 4841 at 0x12, OBD 01 0C, CAN11 7E0>7E8 22 1310, CAN29 0x10 22 F40C, a cut one (not read back).
  const item = (body) => [body.length, ...body];
  const items = [
    item([5, 0x12, 10, 4, 0, 0, 0, 3, 0x22, 0x48, 0x41]),
    item([1, 0xff, 10, 4, 0, 0, 0, 2, 0x01, 0x0c]),
    item([2, 0xe0, 0x07, 0xe8, 0x07, 10, 4, 0, 0, 0, 3, 0x22, 0x13, 0x10]),
    item([3, 0x10, 10, 4, 0, 0, 0, 3, 0x22, 0xf4, 0x0c]),
    item([5, 0x12, 10, 4, 0, 1, 2, 3, 0x22, 0x44, 0x02]),
  ];
  const cv = new CarValues();
  cv.reads(rec(RECORD_TYPE.LIVE_LIST, [1, 7, 0x80, 50, 1, ...items.flat()]));
  const entry = (i, data, what = 0) => [i, 0, (what << 6) | data.length, ...data];
  const got = cv.reads(rec(RECORD_TYPE.LIVE_VALUES, [7, 0, 0, 0, 6,
    ...entry(0, [0x40, 0]), ...entry(1, [0x1f, 0x40]), ...entry(2, [1, 2]), ...entry(3, [3, 4]), ...entry(4, [9, 9]), ...entry(0, [0x31], 1)]));
  assert.deepEqual(got.map((x) => x.key ?? `pid ${x.pid}`), ["12:4841", "pid 12", "7E0>7E8:1310", "29>10:F40C"]);
  assert.equal(liveItem(Uint8Array.from([9, 0, 0])), null, "an unknown route is no item");
});

test("an E-series gearbox's KWP 21 01 / 21 0A drive-list values: the Gear and Gearbox oil channels, as the app's import", () => {
  // D-CAN items to the EGS (0x18): 21 01 (oil, °C + 40) and 21 0A (gear, 7 R); the logger records the bytes after 61 <id>.
  const item = (body) => [body.length, ...body];
  const items = [item([4, 0x18, 50, 4, 0, 0, 0, 2, 0x21, 0x01]), item([4, 0x18, 50, 4, 0, 0, 0, 2, 0x21, 0x0a])];
  const cv = new CarValues();
  cv.reads(rec(RECORD_TYPE.LIVE_LIST, [1, 9, 0x80, 50, 1, ...items.flat()]));
  const entry = (i, data) => [i, 0, data.length, ...data];
  const got = cv.reads(rec(RECORD_TYPE.LIVE_VALUES, [9, 0, 0, 0, 2, ...entry(0, [0x8c]), ...entry(1, [0x07])]));
  assert.deepEqual(got.map((x) => x.key), ["18:21:01", "18:21:0A"]);
  const w = writer();
  w.record(RECORD_TYPE.LIVE_LIST, 0, [1, 9, 0x80, 50, 1, ...items.flat()]);
  [[0x8c, 3], [0x8d, 7], [0x8e, 0]].forEach(([oil, gear], i) =>
    w.record(RECORD_TYPE.LIVE_VALUES, 1 + i, [9, i, 0, 0, 2, ...entry(0, [oil]), ...entry(1, [gear])]));
  const { text } = blrToLog(Uint8Array.from(w.bytes), "LOG_00251_20261208-0707.BLR");
  const lines = carLines(text);
  const names = lines.filter((l) => l.channels).pop()?.channels.map((c) => c.name) ?? [];
  assert.ok(names.includes("Gear") && names.includes("Gearbox oil"), `Gear and Gearbox oil: ${names}`);
  const col = (n) => lines.filter((l) => l.car).map((l) => l.car[names.indexOf(n)]);
  assert.deepEqual(col("Gearbox oil"), [100, 101, 102]);
  assert.deepEqual(col("Gear"), [3, -1, null], "7 is reverse; 0 (FEHLER) no gear");
});

test("the formulas: each node as GaugeExpr.swift's eval", () => {
  const r = new Map([["12:4841", [0x40, 0x00]], ["29:DBE4", [0xff, 0x9c, 0, 0, 0, 0, 0, 0, 0x7f, 0xff]], ["29:DBD9", [0x40, 0x49, 0x0f, 0xdb]], ["18:DA2E", [0x00, 0x0a]], ["19:4003", [0x80, 0, 0, 1]]]);
  assert.equal(evalExpr(["+", ["*", ["u", "12:4841", 0, 2], 0.5], -1], r), 8191);
  assert.equal(evalExpr(["s16", "29:DBE4", 0], r), -100);
  assert.equal(evalExpr(["s32", "19:4003", 0], r), -2147483647);
  assert.equal(evalExpr(["f32", "29:DBD9", 0], r), Math.fround(Math.PI));
  assert.equal(evalExpr(["egs", "18:DA2E"], r), 10);
  assert.equal(evalExpr(["except", ["s16", "29:DBE4", 8], [32767, -32768, -1]], r), null, "the DSC's 0x7FFF is no speed");
  assert.equal(evalExpr(["u", "12:9999", 0, 2], r), null, "no data, no value");
  assert.equal(evalExpr(["u", "12:4841", 1, 2], r), null, "too short, no value");
  assert.equal(evalExpr(["table", ["egs", "18:DA2E"], { 10: -1 }], r), -1);
  assert.equal(evalExpr(["table", ["egs", "18:DA2E"], { 11: -2 }], r), null);
  assert.equal(evalExpr(["within", 5, 0, 4], r), null);
  assert.equal(evalExpr(["within", 5, 0, null], r), 5);
  assert.equal(evalExpr(["and", 0x1c, 0x0f], r), 12);
  assert.equal(evalExpr(["above", 0, 0], r), 0);
  assert.equal(evalExpr(["anyBits", 0x80, 0x8f], r), 1);
  assert.equal(evalExpr(["or", ["u", "12:9999", 0, 1], 7], r), 7);
  assert.equal(evalExpr(["min", 3, ["max", 1, 2]], r), 2);
  assert.equal(evalExpr(["/", ["-", 10, 4], 4], r), 1.5);
});

test("the ECU's variant picks the source: the X1's GSAW01 gear table, park 0x0B", () => {
  const w = writer();
  // EGS 0x18 says its SGBD index (22 F150); then its gear 0x0B.
  const index = Object.entries(GAUGE_TABLE.variants["18"]).find(([, v]) => v === "GSAW01")[0];
  const b = [parseInt(index.slice(0, 2), 16), parseInt(index.slice(2, 4), 16), parseInt(index.slice(4, 6), 16)];
  w.record(RECORD_TYPE.UDS_DID, 0, [0, 0x18, 0x50, 0xf1, ...b]);
  w.record(RECORD_TYPE.UDS_DID, 1, [0, 0x18, 0x2e, 0xda, 0x0b]);
  w.record(RECORD_TYPE.UDS_DID, 2, [0, 0x18, 0x2e, 0xda, 0x0a]);
  const { text } = blrToLog(Uint8Array.from(w.bytes), "LOG_00001_20261130-0728.BLR");
  const lines = carLines(text);
  assert.deepEqual(lines.filter((l) => l.car).map((l) => l.car[0]), [-2, -1]);
  const s = { records: [{ type: RECORD_TYPE.UDS_DID, payload: Uint8Array.from([0, 0x18, 0x50, 0xf1, ...b]) }] };
  assert.equal(variants(s.records).get("18"), "GSAW01");
});

test("a BMW's OBD PIDs are its DME's (Signal.obd): the X1's Regen (8B) and Pedal (49), as the app's import", () => {
  const w = writer();
  const vin = "WBA00000SAMPLE002";
  w.record(RECORD_TYPE.EVENT, 0, [5, 0, 0, 0, 0, 0, ...[...vin].map((c) => c.charCodeAt(0))]);
  for (let i = 0; i < 8; i++) {
    const t = 1 + i * 0.25;
    w.record(RECORD_TYPE.OBD_PID, t, [0x41, 0x49, 0, i < 4 ? 36 : 129]);
    w.record(RECORD_TYPE.OBD_PID, t + 0.01, [0x41, 0x8b, 0, 0x1f, i < 4 ? 0 : 1, 0xff, 0, 0, 0, 0]);
  }
  const { text } = blrToLog(Uint8Array.from(w.bytes), "LOG_00235_20261203-0707.BLR");
  const lines = carLines(text);
  const names = lines.filter((l) => l.channels).pop().channels.map((c) => c.name);
  assert.ok(names.includes("Regen") && names.includes("Pedal"), `Regen and Pedal: ${names}`);
  const regen = lines.filter((l) => l.car).map((l) => l.car[names.indexOf("Regen")]).filter((v) => v != null);
  assert.equal(regen[0], 0);
  assert.equal(regen.at(-1), 1);
  const pedal = lines.filter((l) => l.car).map((l) => l.car[names.indexOf("Pedal")]).filter((v) => v != null);
  assert.ok(Math.abs(pedal[0]) < 0.01 && Math.abs(pedal.at(-1) - 49.7) < 0.15, `Pedal 0 → 49.7: ${pedal}`);
  assert.equal(obdKey("bmw", 0x8b), "12:F48B");
  assert.equal(obdKey("ford", 0x8b), "7E0>7E8:F48B", "another make's: its engine at 7E0");
  assert.equal(obdKey("toyota", 0x8b), "7E0>7E8:F48B", "a Toyota's OBD engine too (CarMake.obdEngine)");
  assert.equal(obdKey(null, 0x8b), "12:F48B", "no VIN: a BMW's, as its channels are");
});

for (const [make, vin] of [["vwGroup", "WVW00000SAMPLE001"], ["toyota", "JTD00000SAMPLE001"], [null, null]]) {
  test(`${make ?? "no VIN"}: the OBD PIDs are its gauges' values (Pedal 49, Oil temp 5C), as the app's import`, () => {
    const w = writer();
    if (vin) w.record(RECORD_TYPE.EVENT, 0, [5, 0, 0, 0, 0, 0, ...[...vin].map((c) => c.charCodeAt(0))]);
    for (let i = 0; i < 8; i++) {
      const t = 1 + i * 0.25;
      w.record(RECORD_TYPE.OBD_PID, t, [0x41, 0x49, 0, i < 4 ? 36 : 129]);
      w.record(RECORD_TYPE.OBD_PID, t + 0.01, [0x41, 0x5c, 0, 40 + 90]);
    }
    const { text } = blrToLog(Uint8Array.from(w.bytes), "LOG_00320_20261205-0707.BLR");
    const lines = carLines(text);
    const names = lines.filter((l) => l.channels).pop()?.channels.map((c) => c.name) ?? [];
    assert.ok(names.includes("Pedal"), `Pedal: ${names}`);
    const pedal = lines.filter((l) => l.car).map((l) => l.car[names.indexOf("Pedal")]).filter((v) => v != null);
    // A BMW's Pedal is the DME's own scale (0 → 49.7, as 's); another make's the OBD percent (36 → 129 of 255).
    const [from, to] = make ? [14.1, 50.6] : [0, 49.7];
    assert.ok(Math.abs(pedal[0] - from) < 0.15 && Math.abs(pedal.at(-1) - to) < 0.15, `Pedal ${from} → ${to}: ${pedal}`);
    if (make) {
      assert.ok(names.includes("Oil temp"), `Oil temp: ${names}`);
      const oil = lines.filter((l) => l.car).map((l) => l.car[names.indexOf("Oil temp")]).filter((v) => v != null);
      assert.equal(oil.at(-1), 90);
    }
  });
}

test("the plan: the logger's own OBD channels aren't the specs', a variant's source isn't another's", () => {
  const specs = channelSpecs("bmw");
  assert.equal(specs[0].name, "Boost", "the app's order: Boost first");
  const plan = carPlan([uds(0x29, 0xdbe4, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0])], specs).map((g) => g.name);
  assert.ok(!plan.includes("Speed"), "Speed is the logger's OBD PID 0D's, not the DSC's, as in the app's import");
  assert.ok(plan.includes("Slip") && plan.includes("Wheel RR"));
  assert.equal(makeOf("WBA00000SAMPLE001"), "bmw");
  assert.equal(makeOf("1FA00000SAMPLE001"), "ford");
  assert.equal(makeOf("ZZZ00000000000000"), "other");
  assert.equal(signalKey(0x12, 0xf303), "12:F303");
});

test("numbers round as the app writes them: a tie to the even digit (printf)", () => {
  assert.equal(jsonNumber(1220.25, 1), "1220.2");
  assert.equal(jsonNumber(-0.125, 2), "-0.12");
  assert.equal(jsonNumber(0.375, 2), "0.38");
  assert.equal(jsonNumber(2.5, 0), "2");
  assert.equal(jsonNumber(3.5, 0), "4");
  assert.equal(fixed(1.005, 2), "1.00", "not a tie: 1.005 is a little under in binary");
  assert.equal(eventNote(20, 0x0103f312), null);
  assert.equal(eventNote(28, 2 << 24), "The logger logged this car's values it keeps (the phone not needed)");
});
