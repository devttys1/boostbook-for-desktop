// Replay and overlay robustness minors: odd-shaped lines, a 'started' that isn't a date, CSV formulas,
// a BLR header size past the file, header numbers that drove loop lengths, ctts offsets.
// node --test tests/js/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseLog, processLog, toKml, toCsv } from "../../bmw_service_manager/static/replay/drivelog.js";
import { readBlr, crc16 } from "../../bmw_service_manager/static/replay/blr.js";
import { RECORD_TYPE } from "../../bmw_service_manager/static/replay/blr-schema.js";
import { rpmScale, ticksOf } from "../../bmw_service_manager/static/overlay/needles.js";
import { readMp4 } from "../../bmw_service_manager/static/overlay/mp4.js";

const fields = { gps: ["lat", "lon", "alt", "hacc", "vacc", "speed", "sacc", "course", "cacc"] };
const head = (extra = {}) => JSON.stringify({ format: "boostbook-drive", version: 1, accel: "car", fields, ...extra });
/** A made-up fix (nowhere real) `t` seconds in. */
const fix = (t) => JSON.stringify({ t, gps: [10 + t * 15 / 111195, 20, 100, 3, 4, 15, 0.5, 0, 3] });
const minute = Array.from({ length: 61 }, (_, t) => fix(t));

test("lines of the wrong shape are skipped, not the whole log", () => {
  const odd = ["null", "5", '"text"', '{"t":3,"gps":5}', '{"t":4,"channels":null}', '{"t":5,"channels":[null]}',
    '{"t":6,"car":7}', '{"t":7,"baro":3}', '{"t":8,"end":5}'];
  const drive = processLog(parseLog([head(), ...minute.slice(0, 30), ...odd, ...minute.slice(30)].join("\n")));
  assert.equal(drive.duration, 60);
  assert.ok(drive.hasGps);
});

test("a 'started' that isn't a date: none, and KML still exports", () => {
  const drive = processLog(parseLog([head({ started: "yesterday-ish" }), ...minute].join("\n")));
  assert.equal(drive.started, null);
  assert.match(toKml(drive), /<kml/);
});

test("CSV header cells that start = + - @ are text, not formulas", () => {
  const lines = [head(), '{"t":0,"channels":[{"name":"=HYPERLINK(1)","unit":""},{"name":"@SUM","unit":""},{"name":"-x","unit":""}]}',
    ...minute.flatMap((l, t) => [l, `{"t":${t},"car":[1,2,3]}`])];
  const header = toCsv(processLog(parseLog(lines.join("\n")))).split("\n")[0];
  assert.ok(header.includes(`"'=HYPERLINK(1)"`), header);
  assert.ok(header.includes(`"'@SUM"`) && header.includes(`"'-x"`), header);
  assert.ok(!/(^|,)[=+\-@]/.test(header), header);
});

test("a BLR header size past the file is a damaged header: records still read", () => {
  const le = (v, n) => Array.from({ length: n }, (_, i) => Number((BigInt(v) >> BigInt(8 * i)) & 0xffn));
  const header = new Array(64).fill(0);
  [..."DLOG"].forEach((c, i) => { header[i] = c.charCodeAt(0); });
  header[4] = 1;
  header[6] = 0xff; header[7] = 0xff; // headerSize 65535
  const bytes = [...header];
  for (let i = 0; i < 3; i++) {
    const r = [0xa5, RECORD_TYPE.OBD_PID, ...le(5, 2), ...le(i, 4), ...le(1_000_000 * (i + 1), 8), 0x41, 0x0c, 0, 0x0b, 0xb8];
    bytes.push(...r, ...le(crc16(Uint8Array.from(r), 1), 2));
  }
  assert.equal(readBlr(Uint8Array.from(bytes)).records.length, 3);
});

test("header numbers can't drive loop lengths", () => {
  for (const [redline, top] of [[1e12, 0], [6500, 1e15], [NaN, NaN], [-5, -5]]) {
    const s = rpmScale(redline, top);
    assert.ok(s.max <= 26000 && ticksOf(s).length <= 401, `${redline}, ${top}: ${s.max}`);
  }
  assert.ok(ticksOf({ min: 0, max: 1e12, step: 1, minor: 1 }).length <= 401);
  assert.equal(ticksOf({ min: 0, max: 8000, step: 1000, minor: 250 }).length, 33);
});

test("ctts offsets read signed in version 0 too", async () => {
  const u32 = (v) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
  const box = (type, ...body) => { const b = body.flat(); return [...u32(8 + b.length), ...[...type].map((c) => c.charCodeAt(0)), ...b]; };
  const full = (type, ...body) => box(type, 0, 0, 0, 0, ...body);
  const stbl = box("stbl", full("stsz", u32(1), u32(2)), full("ctts", u32(1), u32(2), u32(-512 >>> 0)));
  const moov = box("moov", box("trak", full("tkhd", new Array(80).fill(0)),
    box("mdia", full("mdhd", u32(0), u32(0), u32(1000), u32(0), 0, 0, 0, 0),
      full("hdlr", u32(0), [..."vide"].map((c) => c.charCodeAt(0)), new Array(12).fill(0), 0), box("minf", stbl))));
  const v = await readMp4(new Blob([Uint8Array.from(moov)]));
  assert.deepEqual([...v.tracks[0].table.cts], [-512, -512]);
});
