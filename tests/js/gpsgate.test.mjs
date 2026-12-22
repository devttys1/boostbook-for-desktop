// the web replay's .BLR reader leaves out the logger's fixes the app's import does ('s GpsGate, GpsDrops).
// node --test tests/js/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { blrToLog, crc16, receiverWhy, GpsGate } from "../../bmw_service_manager/static/replay/blr.js";
import { RECORD_TYPE } from "../../bmw_service_manager/static/replay/blr-schema.js";

const le = (v, n) => Array.from({ length: n }, (_, i) => Number((BigInt(Math.round(v)) >> BigInt(8 * i)) & 0xffn));

/** A UBX-NAV-PVT payload: a 3D fix at made-up (lat, lon) (nowhere real), `kmh`, hAcc `h` m, `sats` satellites. */
function pvt(lat, lon, kmh, h = 1, sats = 12) {
  const p = new Array(92).fill(0);
  const put = (at, bytes) => bytes.forEach((b, i) => { p[at + i] = b; });
  put(4, le(2026, 2)); p[6] = 12; p[7] = 5; p[11] = 0x07;
  p[20] = 3; p[21] = 1; p[23] = sats;
  put(24, le(lon * 1e7, 4)); put(28, le(lat * 1e7, 4)); put(36, le(100000, 4));
  put(40, le(h * 1000, 4)); put(44, le(h * 1500, 4)); put(60, le(kmh / 3.6 * 1000, 4)); put(68, le(300, 4));
  return p;
}

function session(build) {
  const bytes = [];
  let seq = 0;
  const record = (type, t, payload) => {
    const r = [0xa5, type, ...le(payload.length, 2), ...le(seq++, 4), ...le(1_000_000 + t * 1e6, 8), ...payload];
    bytes.push(...r, ...le(crc16(Uint8Array.from(r), 1), 2));
  };
  build(record);
  return blrToLog(Uint8Array.from(bytes), "LOG_00351_20261205-0707.BLR").text.trim().split("\n").map((l) => JSON.parse(l));
}

test("the receiver's figures: hAcc over 10 m, sAcc over 2 m/s, under 6 satellites", () => {
  assert.equal(receiverWhy({ horizontalAccuracy: 3, speedAccuracy: 0.3, satellites: 12 }), null);
  assert.equal(receiverWhy({ horizontalAccuracy: 42, speedAccuracy: 0.3, satellites: 12 }), "accuracy over 10 m");
  assert.equal(receiverWhy({ horizontalAccuracy: 3, speedAccuracy: 2.5, satellites: 12 }), "speed accuracy over 2 m/s");
  assert.equal(receiverWhy({ horizontalAccuracy: 4, speedAccuracy: 0.3, satellites: 4 }), "fewer than 6 satellites");
  assert.equal(receiverWhy({ horizontalAccuracy: 3, speedAccuracy: 0.3, satellites: 4 }), null, "a precise fix from few satellites stays");
});

test("parked, a fix racing off is dropped, slow ones held at the first; moving again, all kept", () => {
  const rows = session((record) => {
    for (let k = 0; k < 20; k++) {
      const t = k * 0.5;
      const moving = k >= 14;
      record(RECORD_TYPE.OBD_PID, t, [0x41, 0x0d, 0, moving ? 30 : 0]);
      // Parked: wandering a metre or so at 1 km/h, then a 40 km/h fix (the receiver's), then driving.
      const kmh = moving ? 30 : k === 8 ? 40 : 1;
      record(RECORD_TYPE.GNSS_PVT, t + 0.01, pvt(10 + (moving ? k * 1e-4 : (k % 3) * 5e-6), 20, kmh, 2));
    }
  });
  const gps = rows.filter((r) => r.gps);
  const parked = gps.filter((r) => r.t < 7);
  assert.equal(gps.length, 19, "one dropped");
  assert.ok(parked.every((r) => r.gps[0] === parked[0].gps[0] && r.gps[1] === parked[0].gps[1]), "held at the first");
  const drop = rows.find((r) => r.gpsdrop);
  assert.deepEqual(drop.gpsdrop, { from: 4.01, n: 1, until: 4.01, why: "moving while the car was parked" });
  assert.ok(rows.some((r) => r.note === "GPS: 1 of the logger's fixes left out (moving while the car was parked: 1)"));
});

test("moving, nothing is held", () => {
  const g = new GpsGate();
  g.car(50, 0);
  const f = { lat: 10, lon: 20, speed: 14, horizontalAccuracy: 1 };
  assert.deepEqual(g.judge(f, 0.5), { keep: f });
});

// the app's gate since from the vectors the Swift gate reads too (tests/js/gps-gate-vectors.json).
const vectors = JSON.parse(readFileSync(new URL("./gps-gate-vectors.json", import.meta.url), "utf8"));

test("the receiver's figures, as the app's GpsGate (under 6 satellites only with hAcc over 3 m)", () => {
  for (const c of vectors.receiver) {
    assert.equal(receiverWhy({ horizontalAccuracy: c.hAcc, speedAccuracy: c.sAcc, satellites: c.sats }), c.why,
      `hAcc ${c.hAcc} sAcc ${c.sAcc} sats ${c.sats}`);
  }
});

test("parked, a held fix keeps its own speed (the place only), as the app's GpsGate", () => {
  for (const v of vectors.judge) {
    const g = new GpsGate();
    const seen = new Map();
    for (const s of v.steps) {
      if (s.car !== undefined) { g.car(s.car, s.t); continue; }
      const f = { lat: s.fix.lat, lon: s.fix.lon, speed: s.fix.kmh / 3.6, horizontalAccuracy: s.fix.hAcc };
      seen.set(s.fix.name, f);
      const r = g.judge(f, s.t);
      const what = `${v.name}: ${s.fix.name}`;
      if (s.expect === "drop") { assert.deepEqual(r, { drop: s.why }, what); continue; }
      assert.ok(r.keep, what);
      const at = s.expect === "held" ? seen.get(s.at) : f;
      assert.deepEqual([r.keep.lat, r.keep.lon, r.keep.speed], [at.lat, at.lon, f.speed], what);
    }
  }
});
