// The car's values in a logger session: the records the phone's tunnel and the logger's own drive list left
// (UDS_DID, F30x split by its DDID_DEFINE events, LIVE_VALUES by their LIVE_LIST) turned into the gauges' and log
// channels' values, as the iOS app's import does (BlrCarValues.swift). The gauges' sources and formulas come from the
// app's own specs through gauge-table.js (generated: ios-app/tools/gauges/gen-gauges.sh), so the web app and the app
// work out the same values.

import { RECORD_TYPE, PAYLOAD, ENUM } from "./blr-schema.js";
import { GAUGE_TABLE } from "./gauge-table.js";

const hex = (v, n) => v.toString(16).toUpperCase().padStart(n, "0");

/** A signal's key, as the app's `Signal.description`: "12:4841", "7E0>7E8:1310", "7E0>7E8:21:AA", "29>10:F40C" (an
 * E-series BMW unit's local ID, "18:21:0A": liveRead). */
export const signalKey = (ecu, did) => `${hex(ecu, 2)}:${hex(did, 4)}`;
const can11Key = (tx, rx, did) => `${hex(tx, 3)}>${hex(rx, 3)}:${hex(did, 4)}`;

/** The unit a signal's key names ("12", "7E0>7E8"): what a source's variants are about. */
const unitOf = (key) => key.slice(0, key.indexOf(":"));

/** The make of the car with this VIN (CarMake(vin:)): "bmw", "ford", "vwGroup", "porsche", "toyota" or "other". */
export function makeOf(vin) {
  return GAUGE_TABLE.makes[String(vin).toUpperCase().slice(0, 3)] ?? "other";
}

/** The channels a session of this make's car can have, as the app's import has them (BlrObd.specs(for:)): BMW's for no VIN. */
export function channelSpecs(make) {
  const rows = GAUGE_TABLE.specs[make] ?? GAUGE_TABLE.specs.bmw;
  return rows.map(([name, sources]) => ({ ...GAUGE_TABLE.channels[name], sources: sources.map((i) => GAUGE_TABLE.sources[i]) }));
}

// ---- The formulas (GaugeExpr.swift's `eval`) ----

function unsigned(d, at, size) {
  if (!d || d.length < at + size) return null;
  let v = 0;
  for (let i = at; i < at + size; i++) v = v * 256 + d[i];
  return v;
}

/** A source's formula over the latest data of each signal (a Map by key): a number, or null for no value. */
export function evalExpr(e, r) {
  if (typeof e === "number") return e;
  const [op, a, b, c] = e;
  const both = (f) => {
    const x = evalExpr(a, r);
    if (x === null) return null;
    const y = evalExpr(b, r);
    return y === null ? null : f(x, y);
  };
  switch (op) {
    case "u": return unsigned(r.get(a), b, c);
    case "s16": { const d = r.get(a); return d && d.length >= b + 2 ? ((d[b] << 8) | d[b + 1]) << 16 >> 16 : null; }
    case "s32": { const d = r.get(a); return d && d.length >= b + 4 ? ((d[b] << 24) | (d[b + 1] << 16) | (d[b + 2] << 8) | d[b + 3]) : null; }
    case "f32": {
      const d = r.get(a);
      if (!d || d.length < b + 4) return null;
      return new DataView(Uint8Array.from(d.slice(b, b + 4)).buffer).getFloat32(0, false);
    }
    case "egs": { const d = r.get(a); return !d || !d.length ? null : d.length === 1 ? d[0] : d[0] * 256 + d[1]; }
    case "+": return both((x, y) => x + y);
    case "-": return both((x, y) => x - y);
    case "*": return both((x, y) => x * y);
    case "/": return both((x, y) => x / y);
    case "min": return both((x, y) => Math.min(x, y));
    case "max": return both((x, y) => Math.max(x, y));
    case "and": { const x = evalExpr(a, r); return x === null ? null : Number(BigInt(Math.trunc(x)) & BigInt(b)); }
    case "within": { const x = evalExpr(a, r); return x === null || (b !== null && x < b) || (c !== null && x > c) ? null : x; }
    case "except": { const x = evalExpr(a, r); return x === null || b.includes(x) ? null : x; }
    case "table": { const x = evalExpr(a, r); return x === null ? null : (b[String(Math.trunc(x))] ?? null); }
    case "above": { const x = evalExpr(a, r); return x === null ? null : x > b ? 1 : 0; }
    case "anyBits": { const x = evalExpr(a, r); return x === null ? null : (BigInt(Math.trunc(x)) & BigInt(b)) !== 0n ? 1 : 0; }
    case "or": { const x = evalExpr(a, r); return x !== null ? x : evalExpr(b, r); }
    // a maths channel's nodes. Raw readings have no logged values and no history: no value.
    case "abs": { const x = evalExpr(a, r); return x === null ? null : Math.abs(x); }
    case "value": case "lag": return null;
    default: throw new Error(`gauge-table.js: unknown formula ${op}`);
  }
}

// ---- The records (BlrCarValues.reads) ----

const hexBytes = (s) => {
  const c = s.replace(/[^0-9a-fA-F]/g, "");
  const out = [];
  for (let i = 0; i + 1 < c.length; i += 2) out.push(parseInt(c.slice(i, i + 2), 16));
  return out;
};

const ROUTE = { obd: 1, can11: 2, can29: 3, dcan: 4, enet: 5 };

/** A live list item's bytes after its length byte (LiveItem.parse), or null if it can't be read. */
export function liveItem(p) {
  const route = p[0];
  if (!(route >= 1 && route <= 5)) return null;
  const unitLen = route === ROUTE.can11 ? 4 : 1;
  if (p.length < 1 + unitLen + 6) return null;
  const it = { route, ecu: 0, reqId: 0, replyId: 0 };
  if (route === ROUTE.can11) {
    it.reqId = p[1] | (p[2] << 8);
    it.replyId = p[3] | (p[4] << 8);
    if (it.reqId > 0x7ff || it.replyId > 0x7ff) return null;
  } else {
    it.ecu = p[1];
    if (route === ROUTE.obd && it.ecu !== 0xff && it.ecu > 7) return null;
  }
  const q = 1 + unitLen;
  it.cutAt = p[q + 3];
  it.cutLen = p[q + 4];
  const n = p[q + 5];
  if (!(n >= 1 && n <= 7) || it.cutLen > 63) return null;
  if (p.length < q + 6 + n) return null;
  it.req = Array.from(p.subarray(q + 6, q + 6 + n));
  return it;
}

/** A live list item's value back as what the phone made the item from (BlrCarValues.read): a signal's or an OBD PID's. */
export function liveRead(it, data) {
  const sid = it.req[0], cut = it.cutAt === 0 && it.cutLen === 0, did = () => (it.req[1] << 8) | it.req[2];
  if (!cut) return null;
  switch (it.route) {
    case ROUTE.obd: return sid === 0x01 && it.req.length === 2 ? { pid: it.req[1], data } : null;
    case ROUTE.enet: case ROUTE.dcan:
      if (sid === 0x22 && it.req.length === 3) return { key: signalKey(it.ecu, did()), data };
      // an E-series unit's KWP2000 local ID (the gearbox's 21 01 / 21 0A), "18:21:0A"
      if (sid === 0x21 && it.req.length === 2) return { key: `${hex(it.ecu, 2)}:21:${hex(it.req[1], 2)}`, data };
      return null;
    case ROUTE.can11:
      if (sid === 0x22 && it.req.length === 3) return { key: can11Key(it.reqId, it.replyId, did()), data };
      if (sid === 0x21 && it.req.length === 2) return { key: `${hex(it.reqId, 3)}>${hex(it.replyId, 3)}:21:${hex(it.req[1], 2)}`, data };
      if (sid === 0x01 && it.req.length === 2) return { key: can11Key(it.reqId, it.replyId, 0xf400 | it.req[1]), data };
      return null;
    case ROUTE.can29: return sid === 0x22 && it.req.length === 3 ? { key: `29>${hex(it.ecu, 2)}:${hex(did(), 4)}`, data } : null;
    default: return null;
  }
}

/**
 * The values a session's records carry, record by record, as the app's BlrCarValues: `reads(record)` gives each value
 * it carries ({key, data} for a signal, {pid, data} for an OBD PID) and learns from it (a DID's definition, a live list).
 */
export class CarValues {
  constructor() {
    this.ddid = new Map();      // ecu -> did -> [{src, pos, size}]
    this.lists = new Map();
    this.building = new Map();
  }

  reads(r) {
    const p = r.payload;
    switch (r.type) {
      case RECORD_TYPE.UDS_DID: {
        const u = PAYLOAD.UDS_DID;
        if (p.length < u.size) return [];
        const ecu = p[u.ecu], did = p[u.did] | (p[u.did + 1] << 8), data = p.subarray(u.data);
        const defs = this.ddid.get(ecu)?.get(did);
        if (defs?.length) {
          const out = [];
          let at = 0;
          for (const d of defs) {
            if (at + d.size > data.length) break;
            out.push({ key: signalKey(ecu, d.src), data: [...new Array(Math.max(0, d.pos - 1)).fill(0), ...data.subarray(at, at + d.size)] });
            at += d.size;
          }
          return out;
        }
        return [{ key: signalKey(ecu, did), data }];
      }
      case RECORD_TYPE.EVENT: {
        const e = PAYLOAD.EVENT;
        if (p.length < e.size) return [];
        const v = new DataView(p.buffer, p.byteOffset, p.byteLength);
        if (ENUM.EVENT_CODE[v.getUint16(e.code, true)] !== "DDID_DEFINE") return [];
        const arg = v.getUint32(e.arg, true);
        const ecu = arg & 0xff, did = (arg >>> 8) & 0xffff, sub = arg >>> 24;
        if (!this.ddid.has(ecu)) this.ddid.set(ecu, new Map());
        const byDid = this.ddid.get(ecu);
        if (sub === 3) byDid.set(did, []);
        if (sub === 1) {
          const b = hexBytes(String.fromCharCode(...p.subarray(e.text).filter((x) => x !== 0)));
          if (!byDid.has(did)) byDid.set(did, []);
          for (let k = 0; k + 4 <= b.length; k += 4) byDid.get(did).push({ src: (b[k] << 8) | b[k + 1], pos: b[k + 2], size: b[k + 3] });
        }
        return [];
      }
      case RECORD_TYPE.LIVE_LIST: {
        if (p.length < 3) return [];
        const list = p[1], piece = p[2] & 0x7f, last = (p[2] & 0x80) !== 0;
        let pos = piece === 0 && p.length >= 5 ? 5 : 3;
        const items = [];
        while (pos < p.length) {
          const n = p[pos], end = Math.min(p.length, pos + 1 + n);
          items.push(liveItem(p.subarray(pos + 1, end)));
          pos += 1 + n;
        }
        if (piece === 0) this.building.set(list, []);
        this.building.set(list, [...(this.building.get(list) ?? []), ...items]);
        if (last) { this.lists.set(list, this.building.get(list)); this.building.delete(list); }
        return [];
      }
      case RECORD_TYPE.LIVE_VALUES: {
        if (p.length < 5) return [];
        const items = this.lists.get(p[0]);
        if (!items) return [];
        const n = p[4], out = [];
        let pos = 5, count = 0;
        while (pos + 3 <= p.length && count < n) {
          const wl = p[pos + 2], len = wl & 0x3f;
          if (pos + 3 + len > p.length) break;
          const item = p[pos], what = wl >> 6, data = p.subarray(pos + 3, pos + 3 + len);
          count++;
          pos += 3 + len;
          const it = item < items.length ? items[item] : null;
          if (what !== 0 || !it) continue;
          const read = liveRead(it, data);
          if (read) out.push(read);
        }
        return out;
      }
      default:
        return [];
    }
  }
}

/** The units' variants (job files) by their 22 F150 answers in the session (BlrCarValues.variants), by unit ("12"). */
export function variants(records) {
  const v = new Map(), u = PAYLOAD.UDS_DID;
  for (const r of records) {
    const p = r.payload;
    if (r.type !== RECORD_TYPE.UDS_DID || p.length < u.size + 3) continue;
    if ((p[u.did] | (p[u.did + 1] << 8)) !== 0xf150) continue;
    const unit = hex(p[u.ecu], 2), index = hex((p[u.data] << 16) | (p[u.data + 1] << 8) | p[u.data + 2], 6);
    const sgbd = GAUGE_TABLE.variants[unit]?.[index];
    if (sgbd) v.set(unit, sgbd);
  }
  return v;
}

/** Whether a source could be on this car (CarContext.allows, with only the units' variants known). */
function allows(source, cars) {
  if (source.manualOnly) return false;   // a manual gearbox is only known live (no EGS answering)
  const v = cars.get(unitOf(source.signals[0]));
  if (v === undefined) return !source.needsVariant;   // a job file's own layout needs the job file known
  if (source.notFor?.includes(v)) return false;
  return !source.only || source.only.includes(v);
}

/** The channels a plan gives from the engine unit's own values that the logger's OBD PIDs name too (BlrCarValues.ownNames). */
export function ownNames(plan) {
  const own = new Set(GAUGE_TABLE.ownNames ?? []);
  return new Set(plan.map((g) => g.name).filter((n) => own.has(n)));
}

/**
 * An OBD PID's signal key: the car's OBD PIDs are its gauges' values too (BlrCarValues.obdSignal, at CarMake.obdEngine).
 * A BMW's are its DME's, as `Signal.obd` ("12:F48B", the X1's Regen and Pedal); every other make's, the engine
 * at 7E0>7E8 (a Toyota's OBD engine too, though its own values are at 700>708). No VIN (`make` null): a BMW's,
 * as the channels (`channelSpecs`) and the engine unit's own values are.
 */
export function obdKey(make, pid) {
  return !make || make === "bmw" ? signalKey(0x12, 0xf400 | pid) : can11Key(0x7e0, 0x7e8, 0xf400 | pid);
}

/** An OBD_PID record's service 01 PID and data from the engine (BlrCarValues.obdRecord), or null. */
export function obdRecord(r) {
  const o = PAYLOAD.OBD_PID, p = r.payload;
  if (r.type !== RECORD_TYPE.OBD_PID || p.length < o.size || (p[o.service] & 0x3f) !== 0x01 || p[o.ecu] !== 0) return null;
  return { pid: p[o.pid], data: p.subarray(o.data) };
}

/**
 * The gauges and log channels a session's values give (BlrCarValues.plan): for each channel the logger's own OBD PIDs
 * don't name, the first source this car could have whose signals the session has. [{name, source}], in the specs' order.
 * `make`: the car's (makeOf its VIN; null for none, read as a BMW), whose OBD PIDs are its gauges' values too (`obdKey`). A BMW's (or
 * no VIN's) RPM, Load, Coolant, Intake air and Battery too, by its engine unit's own values where the session has them
 * (`GAUGE_TABLE.ownNames`): blr.js takes the logger's OBD PIDs for them only where none came lately.
 */
export function carPlan(records, specs, make = null) {
  const cv = new CarValues(), seen = new Set();
  for (const r of records) {
    for (const read of cv.reads(r)) {
      if (read.key) seen.add(read.key);
      else if (obdKey(make, read.pid)) seen.add(obdKey(make, read.pid));
    }
    const o = obdRecord(r);
    if (o && obdKey(make, o.pid)) seen.add(obdKey(make, o.pid));
  }
  const cars = variants(records), named = new Set(GAUGE_TABLE.obdNames);
  const plan = [];
  for (const spec of specs) {
    if (named.has(spec.name)) continue;
    const source = spec.sources.find((s) => allows(s, cars) && s.signals.every((k) => seen.has(k)));
    if (source) plan.push({ name: spec.name, source });
  }
  const own = new Set(!make || make === "bmw" ? GAUGE_TABLE.ownNames ?? [] : []);
  for (const spec of specs) {
    if (!named.has(spec.name) || !own.has(spec.name)) continue;
    const source = spec.sources.find((s) => allows(s, cars) && s.signals.every((k) => seen.has(k) && !k.startsWith("12:F4")));
    if (source) plan.push({ name: spec.name, source });
  }
  return plan;
}
