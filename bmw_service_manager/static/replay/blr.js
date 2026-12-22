// The BLE CAN Logger's session files (.BLR), read in the browser, and turned into a drive log
// (.bblog) for Drive Replay: the same reading and the same log as the iOS app's import
// (ios-app/Sources/Boostbook/BoostbookCore/Blr.swift), so a session plays the same wherever it's opened.
//
// A .BLR file is a 64-byte session header, then records: 0xA5, type, length, sequence, device
// time (µs), payload, CRC-16. The layout is generated from the logger's schema into
// blr-schema.js (ios-app/tools/blr/gen_blr.py). Bytes that aren't a record with a good CRC are
// skipped, so a file with a NAND gap or a torn page still reads around the damage.
//
// The log has the logger's GPS fixes as `gps` (with `sv`), its OBD values and the car's values the
// phone's tunnel and the logger's drive list read (UDS_DID, F303 split by its DDID_DEFINE events,
// LIVE_VALUES: blrcar.js) as `car`, its events as `note` and its accelerometer as `acc`.
// It has no phone motion (`m`), which Drive Replay plays without. The file never leaves the browser.

import { SYNC, MAX_PAYLOAD, CRC_SIZE, SESSION_HEADER as H, RECORD_HEADER as R, RECORD_TYPE, PAYLOAD, ENUM } from "./blr-schema.js";
import { CarValues, carPlan, channelSpecs, evalExpr, makeOf, obdKey, obdRecord, ownNames as ownNamesOf } from "./blrcar.js";

/** CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF) over bytes[from, to). */
export function crc16(bytes, from = 0, to = bytes.length) {
  let crc = 0xffff;
  for (let i = from; i < to; i++) {
    crc ^= bytes[i] << 8;
    for (let k = 0; k < 8; k++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

const MAGIC = [...H.magicText].map((c) => c.charCodeAt(0));

/** Whether `bytes` start like a logger session (its header), for telling one from a .bblog. */
export function looksLikeBlr(bytes, name = "") {
  return MAGIC.every((b, i) => bytes[i] === b) || (/\.blr$/i.test(name) && bytes[0] === SYNC);
}

/** A .BLR file, read: { header, records: [{type, seq, tUs (BigInt), payload}], skippedBytes, missingRecords }. */
export function readBlr(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (i) => view.getUint16(i, true), u32 = (i) => view.getUint32(i, true);
  let header = null, pos = 0;
  if (bytes.length >= H.size && MAGIC.every((b, i) => bytes[H.magic + i] === b)) {
    const vin = [...bytes.subarray(H.vin, H.vin + 17)].filter((b) => b !== 0);
    header = {
      version: u16(H.version), deviceId: [...bytes.subarray(H.deviceId, H.deviceId + 8)], fwVersion: u32(H.fwVersion),
      sessionId: u32(H.sessionId), wakeReasons: u32(H.wakeReasons),
      vin: vin.length === 17 ? String.fromCharCode(...vin) : null,
    };
    // a header size past the file (or absurd) is a damaged header: the records start after ours.
    const size = u16(H.headerSize);
    pos = size >= H.size && size <= Math.min(bytes.length, 4096) ? size : H.size;
  }
  const records = [];
  let skippedBytes = 0, missingRecords = 0, lastSeq = null;
  while (pos + R.size + CRC_SIZE <= bytes.length) {
    if (bytes[pos] === SYNC) {
      const n = u16(pos + R.len), end = pos + R.size + n;
      if (n <= MAX_PAYLOAD && end + CRC_SIZE <= bytes.length && crc16(bytes, pos + 1, end) === u16(end)) {
        const seq = u32(pos + R.seq);
        if (lastSeq !== null && seq > ((lastSeq + 1) >>> 0)) missingRecords += seq - lastSeq - 1;
        lastSeq = seq;
        records.push({ type: bytes[pos + R.type], seq, tUs: view.getBigUint64(pos + R.tUs, true), payload: bytes.slice(pos + R.size, end) });
        pos = end + CRC_SIZE;
        continue;
      }
    }
    skippedBytes++;
    pos++;
  }
  skippedBytes += bytes.length - pos;
  return { header, records, skippedBytes, missingRecords };
}

/** u-blox UBX-NAV-PVT, the GNSS record's payload; null if too short. */
export function navPvt(p) {
  if (p.length < 92) return null;
  const v = new DataView(p.buffer, p.byteOffset, p.byteLength);
  const i32 = (i) => v.getInt32(i, true), u32 = (i) => v.getUint32(i, true);
  const valid = p[11], fixType = p[20], flags = p[21];
  let date = null;
  if ((valid & 0x03) === 0x03) {   // validDate and validTime
    const ms = Date.UTC(v.getUint16(4, true), p[6] - 1, p[7], p[8], p[9], p[10]);
    date = new Date(ms + Math.max(0, i32(16)) / 1e6);
  }
  return {
    valid, fixType, flags, satellites: p[23],
    lon: i32(24) * 1e-7, lat: i32(28) * 1e-7, altitude: i32(36) / 1000,
    horizontalAccuracy: u32(40) / 1000, verticalAccuracy: u32(44) / 1000,
    speed: i32(60) / 1000, course: i32(64) * 1e-5, speedAccuracy: u32(68) / 1000, courseAccuracy: u32(72) * 1e-5,
    date,
    /** A 2D or 3D fix (or GNSS + dead reckoning) the receiver vouches for. */
    usable: fixType >= 2 && fixType <= 4 && (flags & 1) !== 0,
  };
}

// MARK: which of the logger's fixes go in: the app's GpsGate and GpsDrops (PhoneTrack.swift)

/** A fix goes in only with hAcc ≤ 10 m, sAcc ≤ 2 m/s, and 6 or more satellites unless its hAcc is 3 m or better. */
const GATE = { maxHAcc: 10, maxSAcc: 2, minSats: 6, parkedKmh: 3, creepHAcc: 3, parkedMaxKmh: 15, stillG: 0.04 };

/** Why the receiver's own figures rule a fix out; null if they don't (GpsGate.receiverWhy). */
export function receiverWhy(f) {
  if (f.horizontalAccuracy < 0 || f.horizontalAccuracy > GATE.maxHAcc) return `accuracy over ${GATE.maxHAcc} m`;
  if (f.speedAccuracy > GATE.maxSAcc) return `speed accuracy over ${GATE.maxSAcc} m/s`;
  // : a precise fix from few satellites is still a fix: the count rules one out only with a loose accuracy.
  if (Number.isFinite(f.satellites) && f.satellites < GATE.minSats && f.horizontalAccuracy > GATE.creepHAcc) {
    return `fewer than ${GATE.minSats} satellites`;
  }
  return null;
}

/** Metres between two points (Geo.distance). */
function distance(lat1, lon1, lat2, lon2) {
  const p1 = lat1 * Math.PI / 180, p2 = lat2 * Math.PI / 180, dp = p2 - p1, dl = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * 6_371_008.8 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * While the car is parked (its own speed 0 and the logger's accelerometer still) a fix moving faster than 3 km/h at
 * hAcc over 3 m, or faster than 15 km/h, is dropped, and slow ones within their own accuracy (2 m at least) of the
 * first parked one are held there, the place only (GpsGate: the 25 Nov drive's car warped 255 m before it moved).
 */
export class GpsGate {
  constructor() { this.carKmh = null; this.acc = []; this.hold = null; }

  /** The car's own speed (km/h) at t. */
  car(kmh, t) { this.carKmh = { t, v: kmh }; }

  /** One of the logger's accelerometer samples (g). */
  accel(x, y, z, t) {
    this.acc.push({ t, g: Math.sqrt(x * x + y * y + z * z) });
    const k = this.acc.findIndex((a) => t - a.t <= 1);
    if (k > 0) this.acc.splice(0, k);
  }

  /** Parked: the car's speed, read in the last 2 s, under 0.5 km/h, and the accelerometer (if it's there) still. */
  parked(t) {
    const c = this.carKmh;
    if (!c || t - c.t > 2 || c.v >= 0.5) return false;
    const recent = this.acc.filter((a) => t - a.t <= 1);
    if (recent.length < 10) return true;
    const mean = recent.reduce((s, a) => s + a.g, 0) / recent.length;
    const spread = Math.sqrt(recent.reduce((s, a) => s + (a.g - mean) ** 2, 0) / recent.length);
    return spread < GATE.stillG;
  }

  /** A fix the receiver's figures let through: { keep: fix } (perhaps held where the car is parked) or { drop: why }. */
  judge(f, t) {
    if (!this.parked(t)) { this.hold = null; return { keep: f }; }
    const kmh = f.speed * 3.6;
    if (kmh > GATE.parkedMaxKmh || (kmh > GATE.parkedKmh && f.horizontalAccuracy > GATE.creepHAcc)) {
      return { drop: "moving while the car was parked" };
    }
    // Creeping, too slow for the car's wheel speed: a precise fix is believed.
    if (kmh > GATE.parkedKmh) { this.hold = null; return { keep: f }; }
    const h = this.hold;
    if (h && distance(h.lat, h.lon, f.lat, f.lon) <= Math.max(2, f.horizontalAccuracy)) {
      // : the place only. Its speed stays the receiver's: at a launch the car's speed lags, so the first
      // fixes on the move can still look parked, and a speed of 0 there moved a standing start later.
      return { keep: { ...f, lat: h.lat, lon: h.lon } };
    }
    this.hold = f;
    return { keep: f };
  }
}

/** Stretches of dropped fixes, for the drive's "gpsdrop" lines: a stretch goes on while drops come less than 2 s apart. */
export class GpsDrops {
  constructor() { this.done = []; this.open = null; this.byWhy = new Map(); }

  drop(t, why) {
    this.byWhy.set(why, (this.byWhy.get(why) ?? 0) + 1);
    if (this.open && t - this.open.until < 2) { this.open.until = t; this.open.count++; }
    else { this.close(); this.open = { from: t, until: t, count: 1, why }; }
  }

  close() { if (this.open) this.done.push(this.open); this.open = null; }

  /** The stretches finished so far (the open one closed), taken: each is written once. */
  take() { this.close(); const out = this.done; this.done = []; return out; }

  get total() { let n = 0; for (const v of this.byWhy.values()) n += v; return n; }

  /** The note the drive gets: how many of the logger's fixes were left out, and why. */
  get note() {
    if (!this.total) return null;
    const why = [...this.byWhy].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}: ${v}`).join(", ");
    return `GPS: ${this.total} of the logger's fixes left out (${why})`;
  }
}

/** A service 01 response's value (data: the bytes after the PID) by SAE J1979's formulas: [channel, value] or null. */
export function obdValue(pid, d) {
  const a = d.length >= 1 ? d[0] : null, ab = d.length >= 2 ? d[0] * 256 + d[1] : null;
  const one = (name, f) => (a === null ? null : [name, f(a)]), two = (name, f) => (ab === null ? null : [name, f(ab)]);
  switch (pid) {
    case 0x04: return one("Load", (x) => (x * 100) / 255);
    case 0x05: return one("Coolant", (x) => x - 40);
    case 0x0b: return one("Manifold", (x) => x);
    case 0x0c: return two("RPM", (x) => x / 4);
    case 0x0d: return a === 0xff ? null : one("Speed", (x) => x);   // 0xFF is "not available", not 255 km/h
    case 0x0f: return one("Intake air", (x) => x - 40);
    case 0x11: return one("Throttle valve", (x) => (x * 100) / 255);   // the DDE's and DME's own name
    case 0x2f: return one("Fuel level", (x) => (x * 100) / 255);
    case 0x42: return two("Battery", (x) => x / 1000);
    default: return null;
  }
}

/** What a logger event says, as a note in the log; null for the VIN (logs get shared). */
export function eventNote(code, arg) {
  switch (ENUM.EVENT_CODE[code]) {
    case "BOOT": return "Logger started";
    case "ENGINE_START": return "Engine started";
    case "ENGINE_STOP": return "Engine stopped";
    case "SESSION_END": return arg === 6 ? "Logger session ended: stopped from the app" : "Logger session ended";
    case "VIN": return null;
    case "ENET_LINK": return "Logger reached the car over ENET";
    case "DCAN_ONLY": return "No ENET link: the logger reads the car over D-CAN";
    case "TUNNEL_OPEN": return "Boostbook connected to the logger";
    case "TUNNEL_CLOSE": return "Boostbook disconnected from the logger";
    case "LOW_BATTERY": return "Low battery: the logger shut down to save it";
    case "GNSS_FIX": return "GPS fix";
    case "ERROR": return `Logger error ${arg}`;
    case "NAND_GAP": return "Part of the log was lost (a bad storage block)";
    case "GNSS_ASSIST": return `GPS assistance from the phone: ${(arg >>> 8) & 0xfff} frames taken` + (arg >>> 20 > 0 ? `, ${arg >>> 20} refused` : "");
    case "GNSS_TTFF": return `GPS first fix after ${(arg / 1000).toFixed(1)} s`;
    case "GNSS_RATE": return arg === 50 ? "GPS at 20 Hz while logging"
      : arg > 0 ? `GPS at ${Math.floor(1000 / arg)} Hz while logging: the module can't do 20 Hz` : `GPS rate ${arg}`;
    // Debug records (tunnel traffic, GNSS spectrum, scans, dynamic DIDs, why a request went unanswered, the live
    // list, the live-debug marker): for the trace, not the drive's notes, as in the app (an X1 drive's 24
    // DDID_DEFINE events were 24 "Logger event 20" notes).
    case "TUNNEL_FRAME": case "GNSS_SPAN": case "SCAN": case "DDID_DEFINE": case "TUNNEL_NO_ANSWER": case "LIVE": case "MARK":
      return null;
    case "VIN_BLANK": return "The car's engine has no VIN";
    case "OBD_INFO": {
      const kind = (arg >>> 8) & 0xff, what = kind === 0x04 ? "calibration ID" : kind === 0x0a ? "ECU name" : "OBD info";
      return arg >>> 24 === 0 ? `The engine sent its ${what}` : arg >>> 24 === 1 ? `The engine refused its ${what}` : null;
    }
    case "OBD_29BIT": return "The car answers OBD on 29-bit CAN";
    case "TUNNEL_GUARD": return "The logger kept a request off this car's CAN: it has ENET, so it's read as a BMW";
    case "DRIVE_LIST":
      return arg >>> 24 === 2 ? "The logger logged this car's values it keeps (the phone not needed)"
        : arg >>> 24 === 3 ? "The phone went: the logger logged this car's values on" : null;
    default: return `Logger event ${code}`;
  }
}

/** GNSS_ASSIST events closer than this (s) to the one before are one burst of the phone's assistance. */
export const ASSIST_BURST_GAP = 5;

/**
 * The logger writes a GNSS_ASSIST event after each batch of the phone's assistance frames, with its running totals
 * (4, 7, 10 … 36 frames in 0.8 s): one note per burst, not one per batch, as the iOS app's import does.
 * `first`: by the index in `records` of each burst's first event, the arg of its last (the final counts);
 * `merged`: the burst's other events.
 */
export function assistBursts(records, time) {
  const first = new Map(), merged = new Set();
  let open = null;
  records.forEach((r, i) => {
    const p = r.payload;
    if (r.type !== RECORD_TYPE.EVENT || p.length < PAYLOAD.EVENT.size) return;
    const v = new DataView(p.buffer, p.byteOffset, p.byteLength);
    if (ENUM.EVENT_CODE[v.getUint16(PAYLOAD.EVENT.code, true)] !== "GNSS_ASSIST") return;
    const t = time(r), arg = v.getUint32(PAYLOAD.EVENT.arg, true);
    if (open && t - open.last <= ASSIST_BURST_GAP) {
      first.set(open.index, arg);
      merged.add(i);
      open.last = t;
    } else {
      first.set(i, arg);
      open = { index: i, last: t };
    }
  });
  return { first, merged };
}

/**
 * `v` with `digits` decimals as the app's String(format: "%.Nf") writes it: rounded from its exact binary value, a tie
 * to the even digit (toFixed rounds a tie away from zero, so RPM 1220.25 was 1220.3 here and 1220.2 in the app).
 */
export function fixed(v, digits) {
  const s = v.toFixed(digits);
  if (Math.abs(v) >= 1e21) return s;
  // only a value whose next digit is about 5 can be a tie: the rest skip the exact (slow) form.
  const scaled = Math.abs(v) * 10 ** digits;
  if (scaled < 2 ** 52 && Math.abs(scaled - Math.floor(scaled) - 0.5) > 1e-6) return s;
  const exact = Math.abs(v).toFixed(100), dot = exact.indexOf(".");
  if (!/^50*$/.test(exact.slice(dot + 1 + digits))) return s;
  const kept = exact.slice(0, dot + 1 + digits).replace(/\.$/, "");
  return Number(kept[kept.length - 1]) % 2 === 0 ? (v < 0 ? "-" : "") + kept : s;
}

/** A JSON number with at most `digits` decimals and no trailing zeros, as the app writes them. */
export function jsonNumber(v, digits) {
  if (!Number.isFinite(v)) return "null";
  let s = fixed(v, digits);
  if (s.includes(".")) s = s.replace(/0+$/, "").replace(/\.$/, "");
  return s === "-0" ? "0" : s;
}

/** JSON with its keys sorted, as the app's JSONSerialization(.sortedKeys) writes a header. */
function sortedJson(v) {
  if (Array.isArray(v)) return `[${v.map(sortedJson).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${sortedJson(v[k])}`).join(",")}}`;
  return JSON.stringify(v);
}

const VIN = /^[A-Z0-9]{17}$/;
const iso = (d) => d.toISOString().replace(/\.\d{3}Z$/, "Z");

/** "LOG_00042_20261111-0805.BLR": the session's start, UTC, to the minute; null if not in the name. */
export function startInName(name) {
  const m = /(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})/.exec(name);
  return m ? new Date(Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5])) : null;
}

/**
 * A .BLR file (`bytes`, named `fileName`) as a drive log: { text, vin, session }. `vin` is the VIN
 * the logger read, which isn't written in the log (logs get shared). Throws if it isn't a logger
 * session at all.
 */
export function blrToLog(bytes, fileName = "session.BLR", { app = "Drive Replay (web)" } = {}) {
  const s = readBlr(bytes);
  if (!s.header && !s.records.length) throw new Error(`${fileName} isn't a BLE CAN Logger session: it has no session header and no records.`);
  const t0 = s.records.length ? s.records[0].tUs : 0n;
  const t = (r) => (r.tUs >= t0 ? Number(r.tUs - t0) / 1e6 : 0);
  let started = null;
  for (const r of s.records) {
    if (r.type !== RECORD_TYPE.GNSS_PVT) continue;
    const p = navPvt(r.payload);
    if (p?.date) { started = new Date(p.date.getTime() - t(r) * 1000); break; }
  }
  started ??= startInName(fileName) ?? new Date();
  let vin = s.header?.vin ?? null;
  if (!vin) {
    const ev = s.records.find((r) => r.type === RECORD_TYPE.EVENT && r.payload.length >= PAYLOAD.EVENT.size
      && (r.payload[PAYLOAD.EVENT.code] | (r.payload[PAYLOAD.EVENT.code + 1] << 8)) === 5);
    const text = ev ? String.fromCharCode(...ev.payload.subarray(PAYLOAD.EVENT.text).filter((b) => b !== 0)).trim().toUpperCase() : "";
    vin = VIN.test(text) ? text : null;
  }

  const source = { device: "ble-can-logger", file: fileName };
  if (s.header) {
    source.session = s.header.sessionId;
    const v = s.header.fwVersion;
    if (v) source.firmware = `${v >>> 24}.${(v >>> 16) & 0xff}.${(v >>> 8) & 0xff}`;
  }
  const when = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }).format(started);
  const lines = [sortedJson({
    format: "boostbook-drive", version: 1, name: `Drive ${when} (logger)`, started: iso(started), app, simulated: false,
    car: { name: "", model: "" }, mount: { preset: "upright" }, accel: "car",
    fields: {
      gps: ["lat", "lon", "alt", "hacc", "vacc", "speed", "sacc", "course", "cacc"],
      motion: ["gx", "gy", "gz", "ax", "ay", "az", "rx", "ry", "rz"], baro: ["relalt", "kpa"], acc: ["x", "y", "z"],
    },
    source,
  })];
  const row = (time, key, values, digits) => `{"t":${jsonNumber(time, 3)},"${key}":[${values.map((v, i) => jsonNumber(v, digits[i])).join(",")}]}`;
  const note = (text, time) => lines.push(`{"t":${jsonNumber(time, 3)},"note":${JSON.stringify(text)}}`);

  // The channels this car's session can have (the app's BlrObd.specs(for:): BMW's without a VIN), in its order: a
  // log's channels are listed in this order. The car's values: each gauge and log channel whose source the
  // session has, by the formulas the app's gauges use (gauge-table.js), whenever one of its signals comes.
  const make = vin ? makeOf(vin) : null;
  const specs = channelSpecs(make ?? "bmw");
  const plan = carPlan(s.records, specs, make), carValues = new CarValues(), readings = new Map(), bySignal = new Map();
  plan.forEach((g, i) => {
    for (const key of new Set(g.source.signals)) bySignal.set(key, [...(bySignal.get(key) ?? []), i]);
  });

  // The logger asks for one value at a time; gather a fifth of a second's into each reading.
  const channels = [];
  let values = new Map(), bucketStart = 0, lastT = 0;
  const carRow = (time) => {
    const present = specs.filter((c) => values.has(c.name));
    const added = present.filter((c) => !channels.includes(c));
    if (added.length) {
      channels.push(...added);
      lines.push(sortedJson({ t: +jsonNumber(time, 3), channels: channels.map(({ sources, ...c }) => c) }));
    }
    lines.push(`{"t":${jsonNumber(time, 3)},"car":[${channels.map((c) => (values.has(c.name) ? jsonNumber(values.get(c.name), c.digits + 1) : "null")).join(",")}]}`);
  };
  const flush = () => { if (values.size) carRow(lastT); values = new Map(); };
  // Which of the logger's fixes go in (as the app's import, GpsGate and GpsDrops).
  const gate = new GpsGate(), drops = new GpsDrops();
  const gpsDropped = (d, time) => lines.push(`{"t":${jsonNumber(time, 3)},"gpsdrop":${sortedJson({
    from: +jsonNumber(d.from, 3), n: d.count, until: +jsonNumber(d.until, 3), why: d.why })}}`);
  const add = (name, v, time) => {
    if (name === "Speed") gate.car(v, time);
    if (values.has(name) || time - bucketStart > 0.2) flush();
    if (!values.size) bucketStart = time;
    values.set(name, v);
    lastT = time;
  };
  // the channels the engine unit's own values give (carPlan): the logger's OBD PIDs and its own battery reading
  // for them only where none came in the last 3 s (the logger asks a slow item every 2.5 s at most).
  const ownNames = ownNamesOf(plan);
  const ownAt = new Map();
  const obdAdd = (name, v, time) => {
    if (ownNames.has(name) && ownAt.has(name) && time - ownAt.get(name) <= 3) return;
    add(name, v, time);
  };

  // The accelerometer's samples, each at its own time: a record is stamped with its first sample
  // and written 0.1 s later, so they go in among the other lines by time.
  const acc = [];
  for (const r of s.records) {
    if (r.type !== RECORD_TYPE.IMU || r.payload.length < PAYLOAD.IMU.size + 6) continue;
    const v = new DataView(r.payload.buffer, r.payload.byteOffset, r.payload.byteLength);
    const rate = v.getUint16(PAYLOAD.IMU.rateHz, true);
    if (!rate) continue;
    const n = Math.floor((r.payload.length - PAYLOAD.IMU.size) / 6);
    for (let k = 0; k < n; k++) {
      const o = PAYLOAD.IMU.size + 6 * k, g = (i) => v.getInt16(o + i, true) / 1000;
      acc.push([t(r) + k / rate, g(0), g(2), g(4)]);
    }
  }
  acc.sort((a, b) => a[0] - b[0]);
  let nextAcc = 0;
  const accUpTo = (time) => {
    for (; nextAcc < acc.length && acc[nextAcc][0] <= time; nextAcc++) {
      const [at, x, y, z] = acc[nextAcc];
      lines.push(row(at, "acc", [x, y, z], [3, 3, 3]));
      gate.accel(x, y, z, at);
    }
  };

  const assist = assistBursts(s.records, t);
  s.records.forEach((r, i) => {
    const time = t(r), p = r.payload;
    const reads = carValues.reads(r);
    accUpTo(time);
    const signal = (key, data) => {
      readings.set(key, data);
      for (const gi of bySignal.get(key) ?? []) {
        const v = plan[gi].source.expr === null ? null : evalExpr(plan[gi].source.expr, readings);
        if (v === null) continue;
        if (ownNames.has(plan[gi].name)) ownAt.set(plan[gi].name, time);
        add(plan[gi].name, v, time);
      }
    };
    for (const read of reads) {
      if (read.key === undefined) {
        const value = obdValue(read.pid, read.data);
        if (value) obdAdd(value[0], value[1], time);
        // the car's OBD PIDs are its gauges' too (a BMW's Regen and Pedal; another make's).
        if (obdKey(make, read.pid)) signal(obdKey(make, read.pid), read.data);
        continue;
      }
      signal(read.key, read.data);
    }
    const obd = obdRecord(r);
    if (obd && obdKey(make, obd.pid)) signal(obdKey(make, obd.pid), obd.data);
    if (r.type === RECORD_TYPE.GNSS_PVT) {
      const fix = navPvt(p);
      if (fix?.usable) {
        const why = receiverWhy(fix);
        const verdict = why ? { drop: why } : gate.judge(fix, time);
        if (verdict.drop) drops.drop(time, verdict.drop);
        else {
          for (const d of drops.take()) gpsDropped(d, time);
          const f = verdict.keep, vacc = f.fixType === 2 ? -1 : f.verticalAccuracy;
          lines.push(row(time, "gps", [f.lat, f.lon, f.altitude, f.horizontalAccuracy, vacc, f.speed, f.speedAccuracy, f.course, f.courseAccuracy], [7, 7, 2, 1, 1, 2, 2, 1, 1]));
          lines.push(`{"t":${jsonNumber(time, 3)},"sv":${f.satellites}}`);
        }
      }
    } else if (r.type === RECORD_TYPE.OBD_PID) {
      const o = PAYLOAD.OBD_PID;
      const value = p.length >= o.size && (p[o.service] & 0x3f) === 0x01 ? obdValue(p[o.pid], p.subarray(o.data)) : null;
      if (value) obdAdd(value[0], value[1], time);
    } else if (r.type === RECORD_TYPE.VBAT) {
      if (p.length >= PAYLOAD.VBAT.size) obdAdd("Battery", (p[0] | (p[1] << 8)) / 1000, time);
    } else if (r.type === RECORD_TYPE.EVENT) {
      if (p.length >= PAYLOAD.EVENT.size && !assist.merged.has(i)) {
        const v = new DataView(p.buffer, p.byteOffset, p.byteLength);
        const arg = assist.first.get(i) ?? v.getUint32(PAYLOAD.EVENT.arg, true);
        const text = eventNote(v.getUint16(PAYLOAD.EVENT.code, true), arg);
        if (text !== null) note(text, time);
      }
    }
    // UDS and live values above; raw CAN and the clock's PPS edges aren't in drive logs.
    lastT = Math.max(lastT, time);
  });
  accUpTo(Infinity);
  flush();
  const end = s.records.length ? t(s.records[s.records.length - 1]) : 0;
  for (const d of drops.take()) gpsDropped(d, Math.max(lastT, end));
  if (drops.note) note(drops.note, end);
  if (s.missingRecords > 0) note(`${s.missingRecords} of the logger's records are missing`, end);
  if (s.skippedBytes > 0) note(`${s.skippedBytes} damaged bytes in the logger's file were skipped`, end);
  lines.push(sortedJson({ t: +jsonNumber(end, 3), end: { forward: [0, 0, -1], up: [0, 1, 0], learnt: false } }));
  return { text: lines.join("\n") + "\n", vin, session: s };
}
