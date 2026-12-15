// (the owner, 4 Dec: "I want the load to come from DDE"): Drive Replay reads a raw .BLR as the app's import does
// (BlrImport, DmeOwnValues191Tests). A BMW's RPM, Load, Coolant, Intake air and Battery come from its engine unit's own
// values where the session has them, and from the logger's OBD PIDs where none came in the last 3 s. With the unit not
// known (no 22 F150), its own values aren't read with a guessed job file's layout.
import { test } from "node:test";
import assert from "node:assert/strict";
import { blrToLog, crc16 } from "../../bmw_service_manager/static/replay/blr.js";
import { RECORD_TYPE } from "../../bmw_service_manager/static/replay/blr-schema.js";

/** Writes records the way the logger's firmware does, as blrcar.test.mjs's. */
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

/** The X1's DDE (22 F150: 0F1F90, D70BX7A0, when `known`), F303 defined with 464C and read every 0.5 s from 1 s to
 * 10 s at 40 %; the logger's own OBD list the whole 20 s: Load 60 % (153), RPM 800. Load's [t, value] in the log. */
function loads(known) {
  const w = writer();
  if (known) w.record(RECORD_TYPE.UDS_DID, 0.1, [0, 0x12, 0x50, 0xf1, 0x0f, 0x1f, 0x90]);
  const arg = (0x12 | (0xf3 << 16) | (0x03 << 8) | (0x01 << 24)) >>> 0;
  w.record(RECORD_TYPE.EVENT, 0.2, [20, 0, ...w.le(arg, 4), ..."464c0102"].map((c) => (typeof c === "string" ? c.charCodeAt(0) : c)));
  const raw = Math.round(40 / 0.001526);
  for (let k = 0; k < 80; k++) {
    const t = 0.25 + k * 0.25;
    if (k % 2 === 0) {
      w.record(RECORD_TYPE.OBD_PID, t, [0x01, 0x04, 0, 153]);
      w.record(RECORD_TYPE.OBD_PID, t + 0.01, [0x01, 0x0c, 0, 0x0c, 0x80]);
    } else if (t >= 1 && t <= 10) {
      w.record(RECORD_TYPE.UDS_DID, t, [0, 0x12, 0x03, 0xf3, raw >> 8, raw & 0xff]);
    }
  }
  const { text } = blrToLog(Uint8Array.from(w.bytes), "LOG_00191_20261204-2200.BLR");
  let names = [];
  const out = [];
  for (const line of text.trim().split("\n")) {
    const o = JSON.parse(line);
    if (o.channels) names = o.channels.map((c) => c.name);
    const i = names.indexOf("Load");
    if (o.car && i >= 0 && o.car[i] !== null && i < o.car.length) out.push([o.t, o.car[i]]);
  }
  return out;
}

test("a BMW's Load by its DDE's own value while it comes, the logger's OBD before and 3 s after", () => {
  const l = loads(true);
  const during = l.filter(([t]) => t >= 1 && t <= 12.7), after = l.filter(([t]) => t >= 13.3), before = l.filter(([t]) => t < 0.8);
  assert.ok(during.length >= 15 && during.every(([, v]) => Math.abs(v - 40) < 0.01), JSON.stringify(during));
  assert.ok(after.length >= 10 && after.every(([, v]) => Math.abs(v - 60) < 0.01), JSON.stringify(after));
  assert.ok(before.length >= 1 && before.every(([, v]) => Math.abs(v - 60) < 0.01), JSON.stringify(before));
});

test("with the engine unit not known, Load by OBD the whole drive (no job file's layout guessed)", () => {
  const l = loads(false);
  assert.ok(l.length >= 30 && l.every(([, v]) => Math.abs(v - 60) < 0.01), JSON.stringify(l.filter(([, v]) => Math.abs(v - 60) >= 0.01)));
});
