// Drive logs from the iOS app's Logger tab (docs/drive-logging.md): reading them, and working
// out what the car did at every moment, for Drive Replay.
//
// A log holds the iPhone's sensors as they came (motion 25 or 50 times a second, GPS about once
// a second, the barometer) and the car's values as the gauges read them. `processLog` puts it all
// on one timeline, RATE samples a second:
//
// - Position: the GPS fixes, joined by curves whose direction and speed at each fix are the
//   GPS's own (Doppler) speed and course, so the car moves smoothly between fixes.
// - Pitch and roll: gravity in the phone, against the car's up and forward in the phone's axes.
//   Up is from Level (gravity on level ground) if it was set, else gravity averaged while parked.
//   Forward is learnt from the drive: the phone's acceleration lines up with the car's forward
//   axis when it speeds up or brakes (GPS), and averages out across it in bends.
// - Heading: the gyro's turn rate about the car's up, held to the GPS course while moving.
// - Height: the barometer's changes, set to the GPS's average height; else the GPS's, smoothed.
//
// A BLE CAN Logger session has the logger's accelerometer instead ("acc" rows, 100 a second, in g,
// in the logger's own axes: what it feels, so 1 g up at rest). The app learns the car's up
// and forward in those axes when it imports the session and writes them in the "end" line
// ("axes": "logger"); `solveLoggerMount` uses those, else works them out as the app does. The
// logger has no gyro: heading and turn rate come from the GPS course, and pitch and roll from the
// accelerometer over a second, less what the speed and the turn say the car accelerates by.
// (The header's "accel": "car" is about the iPhone's motion rows, the way the car accelerates
// rather than Core Motion's; it says nothing about the logger's axes.)
//
// Car axes follow ISO 8855: forward, left, up. Lateral g and yaw rate are positive to the left.

import { shownText, shownUnit } from "./units.js";
import { looksLikeBlr, blrToLog } from "./blr.js";

export const RATE = 25;
/** The GPS's speed counts as fresh between fixes at most this far apart (s), and half as far beyond the ends. */
export const GPS_FRESH = 2;
const G = 9.80665;
const DEG = Math.PI / 180;

// MARK: vectors (plain arrays)

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scale = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]); return l > 1e-9 ? scale(a, 1 / l) : a; };
const reject = (a, n) => sub(a, scale(n, dot(a, n)));
// any angle, however far round: the heading's passes add up turns, and JavaScript's % keeps the sign, so past
// −540° (three laps of a clockwise circuit) the old ((d + 540) % 360) − 180 came out 180° off: the car drove backwards.
export const wrap180 = (d) => ((((d + 180) % 360) + 360) % 360) - 180;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** The car's up and forward in the phone's axes for each mount preset (x: screen right, y: screen top, z: out of the screen). */
const PRESETS = {
  upright: { up: [0, 1, 0], forward: [0, 0, -1] },
  flat: { up: [0, 0, 1], forward: [0, 1, 0] },
};

// MARK: reading

/**
 * The log's text, from a File, Blob, ArrayBuffer or Response: gzipped (.bblog.gz) or not, or a
 * BLE CAN Logger session (.BLR) turned into a drive log. `name` is the file's, for a session
 * without a GPS time (a File's own name otherwise).
 */
export async function readLog(source, name = source?.name ?? "") {
  let bytes;
  if (source instanceof ArrayBuffer) bytes = new Uint8Array(source);
  else if (source instanceof Uint8Array) bytes = source;
  else bytes = new Uint8Array(await source.arrayBuffer());
  if (looksLikeBlr(bytes, name)) return blrToLog(bytes, name || "session.BLR").text;
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) return gunzipText(bytes);
  return new TextDecoder().decode(bytes);
}

/** A File's, Blob's, Response's or ArrayBuffer's bytes (a Response can be read once: the drive is read from these). */
export async function logBytes(source) {
  if (source instanceof Uint8Array) return source;
  if (source instanceof ArrayBuffer) return new Uint8Array(source);
  return new Uint8Array(await source.arrayBuffer());
}

/**
 * What the page keeps of an opened drive for its .bblog export: the file's own bytes, small (a .BLR, a .bblog.gz)
 * or gzipped (a plain .bblog), never the log's text beside the worked-out drive. A 2-3 hour drive's text is hundreds of
 * MB; kept as well, it doubled what the page held.
 */
export async function keepLog(bytes, name = "") {
  if (looksLikeBlr(bytes, name) || (bytes[0] === 0x1f && bytes[1] === 0x8b)) return bytes;
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
}

/** The drive log as the Logger tab shares it (.bblog.gz), from what `keepLog` kept: a .BLR's turned into its log. */
export async function exportLog(kept, name = "") {
  const text = await readLog(kept, name);
  return new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip")), { headers: { "Content-Type": "application/gzip" } }).blob();
}

/**
 * A .bblog.gz's text, chunk by chunk: a log cut short (a full phone, a pulled USB drive) keeps what decoded
 * before the cut, where reading it whole lost it all. parseLog skips the cut-off last line.
 */
export async function gunzipText(bytes) {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
  const decoder = new TextDecoder(), parts = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(decoder.decode(value, { stream: true }));
    }
  } catch (e) {
    if (!parts.length) throw new Error("This .bblog.gz is damaged: nothing in it could be read.");
    console.warn(`The drive log is cut short (${e?.cause?.message ?? e?.message ?? e}): opening what was read.`);
  }
  parts.push(decoder.decode());
  return parts.join("");
}

/** The longest drive the replay opens: past it, a clock that jumped, not a drive. */
export const MAX_HOURS = 24;
/** A last row this far past the one before it is a clock that jumped, not the drive, s. */
const JUMP = 3600;

/**
 * whether `v` of channel `name` is what a unit sends with no value, not a reading (the app's EngineOffValues):
 * the B58 / N55 DME's oil temp 0x0040 (exactly 0 °C) and OBD's fuel level 0 with the engine off, and an oil pressure
 * below the air's (below 0) at any time. Other channels at 0 are readings.
 */
export function engineOffNoValue(name, v, engineOff) {
  if (name === "Oil temp" || name === "Fuel level") return engineOff && Math.abs(v) < 0.05;
  if (name === "Oil pressure") return v < 0;
  return false;
}

/**
 * Channels renamed after drives were saved under the old name (the app's GaugeRenames): an old drive opens with the
 * name now. OBD's PID 11 and the makes' own throttle values are the throttle valve, as BMW's DDE and DME name
 * it; on a diesel that's the intake flap, nearly open, not the pedal. No prototype: a value named
 * "constructor" or "toString" isn't renamed to Object's own function.
 */
export const CHANNEL_RENAMES = Object.freeze(Object.assign(Object.create(null), { "Throttle": "Throttle valve" }));

/** The log's lines, sorted by kind. Lines that don't parse (a cut-off last line) are skipped. */
export function parseLog(text) {
  const lines = text.split("\n");
  let header = null;
  try { header = JSON.parse(lines[0]); } catch { /* not JSON */ }
  if (!header || header.format !== "boostbook-drive") throw new Error("This isn't a Boostbook drive log (.bblog) or a logger session (.BLR).");
  if (header.version > 1) throw new Error("This log is from a newer Boostbook. Update the web app to open it.");
  const raw = {
    header, motion: [], acc: [], gps: [], baro: [], car: [], marks: [], notes: [], stops: [], end: null,
    // A logger session's iPhone: its fixes the track doesn't use, and its motion ("pm": as "m").
    phoneGps: [], phoneMotion: [],
    gpsDrops: [], // stretches of the logger's fixes the app left out: {t, from, until, n, why}
    channels: [], // every channel, in the order first seen
  };
  // The motion's acceleration is the way the car accelerates ("accel": "car"); a real iPhone's
  // logs without it (builds up to 14) have Core Motion's, which points the other way.
  const flip = !header.simulated && header.accel !== "car" ? -1 : 1;
  let current = []; // the latest channel list: indexes into raw.channels
  const byName = new Map();
  let engineOff = false; // by the readings' RPM and the engine notes; not known: running
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (!row || typeof row !== "object") continue;
    const t = row.t;
    if (typeof t !== "number" || !Number.isFinite(t)) continue;
    // a line of the wrong shape ("gps": 5, "channels": null) is skipped, not the whole log.
    try { readRow(row, t); } catch { /* skipped */ }
  }
  trimTimes(raw);
  return raw;

  function readRow(row, t) {
    if (row.m) { const m = row.m; raw.motion.push([t, m[0], m[1], m[2], flip * m[3], flip * m[4], flip * m[5], m[6], m[7], m[8]]); }
    else if (row.pm) { if (row.pm.length === 9) raw.phoneMotion.push([t, ...row.pm]); }
    else if (row.phone) { if (row.phone.length === 9) raw.phoneGps.push([t, ...row.phone]); }
    // The logger's accelerometer (g, its own axes): kept as it came.
    else if (row.acc) { if (row.acc.length === 3) raw.acc.push([t, row.acc[0], row.acc[1], row.acc[2]]); }
    // A logger session imported with the iPhone's track marks each fix "logger" or "phone": kept at [10].
    else if (row.gps) raw.gps.push(row.src ? [t, ...row.gps, row.src] : [t, ...row.gps]);
    else if (row.baro) raw.baro.push([t, ...row.baro]);
    else if (row.car) {
      const values = {};
      row.car.forEach((v, k) => {
        if (v === null || current[k] === undefined) return;
        const name = raw.channels[current[k]].name;
        // a drive saved before has OBD's "not available" (0xFF) as Speed 255 km/h: no value.
        if (name === "Speed" && v === 255) return;
        values[name] = v;
      });
      // what the units send with the engine off (oil temp 0 °C, fuel 0 %, oil pressure below 0): no value.
      if (Number.isFinite(values.RPM)) engineOff = values.RPM <= 0;
      for (const name of Object.keys(values)) if (engineOffNoValue(name, values[name], engineOff)) delete values[name];
      raw.car.push([t, values]);
    } else if (row.channels) {
      current = row.channels.map((c) => {
        if (CHANNEL_RENAMES[c.name]) c = { ...c, name: CHANNEL_RENAMES[c.name] };
        if (!byName.has(c.name)) { byName.set(c.name, raw.channels.length); raw.channels.push(c); }
        return byName.get(c.name);
      });
    } else if (row.mark !== undefined) raw.marks.push({ t, label: row.mark });
    else if (row.note !== undefined) {
      raw.notes.push({ t, text: row.note });
      // the logger's engine notes say whether the engine runs.
      if (String(row.note).startsWith("Engine started")) engineOff = false;
      else if (String(row.note).startsWith("Engine stopped")) engineOff = true;
    }
    // Where the app joined two sessions of one car across a short stop: {t, until, label}.
    else if (row.stop) raw.stops.push({ t, ...row.stop });
    else if (row.gpsdrop) raw.gpsDrops.push({ t, ...row.gpsdrop });
    // The logger's axes are its own: the iPhone's flip isn't theirs.
    else if (row.end) raw.end = { t, ...row.end, forward: row.end.axes === "logger" ? row.end.forward : row.end.forward?.map((v) => flip * v) };
  }
}

/**
 * rows in time order (a row out of order broke the binary searches), each kind's last rows dropped while they
 * are more than an hour past the one before (a logger clock that jumped), and a drive over MAX_HOURS refused with a
 * plain message rather than a timeline that hangs or can't be allocated.
 */
function trimTimes(raw) {
  const timed = ["motion", "acc", "gps", "baro", "car", "phoneGps", "phoneMotion"];
  for (const k of timed) {
    const a = raw[k];
    for (let i = 1; i < a.length; i++) if (a[i][0] < a[i - 1][0]) { a.sort((x, y) => x[0] - y[0]); break; }
    while (a.length > 1 && a.at(-1)[0] - a.at(-2)[0] > JUMP) a.pop();
  }
  const lastOf = () => timed.reduce((m, k) => Math.max(m, raw[k].at(-1)?.[0] ?? 0), 0);
  const last = lastOf();
  // A lone row of a kind, or the end line, far past the rest.
  for (const k of timed) if (raw[k].length === 1 && raw[k][0][0] - last > JUMP) raw[k].pop();
  if (raw.end && raw.end.t - last > JUMP) raw.end = null;
  const end = Math.max(lastOf(), raw.end?.t ?? 0);
  if (end > MAX_HOURS * 3600) {
    throw new Error(`This drive's times run to ${Math.round(end / 3600).toLocaleString()} hours: Drive Replay opens drives of up to ${MAX_HOURS} hours. The logger's clock may have jumped.`);
  }
}

// MARK: working it out

/** Index of the last element of sorted `ts` at or before t (−1 if none). */
export function before(ts, t) {
  let lo = 0, hi = ts.length - 1;
  if (hi < 0 || t < ts[0]) return -1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ts[mid] <= t) lo = mid; else hi = mid - 1;
  }
  return lo;
}

/** Metres east and north of `origin`, and back: flat-earth, plenty for a drive. */
function projector(origin) {
  const kx = 111320 * Math.cos(origin.lat * DEG), ky = 110574;
  return {
    xy: (lat, lon) => [(lon - origin.lon) * kx, (lat - origin.lat) * ky],
    ll: (x, y) => [origin.lat + y / ky, origin.lon + x / kx],
  };
}

function median(a) {
  if (!a.length) return 0;
  const s = [...a].sort((p, q) => p - q);
  return s[s.length >> 1];
}

/**
 * The car's up and forward in the phone's axes, and how they were found.
 * `fixes` are good GPS fixes [t, ..., speed at 6].
 */
export function solveMount(raw, fixes) {
  const { header, motion } = raw;
  const preset = PRESETS[header.mount?.preset] || PRESETS.upright;
  let up, upFrom;
  if (header.mount?.level?.length === 3) { up = norm(scale(header.mount.level, -1)); upFrom = "level"; }
  else if (motion.length) {
    // Gravity while parked (speed under 0.5 m/s); if never parked, over the whole drive.
    const fixT = fixes.map((f) => f[0]);
    let sum = [0, 0, 0], n = 0;
    for (const m of motion) {
      const k = before(fixT, m[0]);
      if (k >= 0 && fixes[k][6] >= 0 && fixes[k][6] < 0.5) { sum = [sum[0] + m[1], sum[1] + m[2], sum[2] + m[3]]; n++; }
    }
    if (n < 50) { sum = [0, 0, 0]; n = 0; for (const m of motion) { sum = [sum[0] + m[1], sum[1] + m[2], sum[2] + m[3]]; n++; } }
    up = norm(scale(sum, -1 / n)); upFrom = n ? "parked" : "preset";
  } else { up = preset.up; upFrom = "preset"; }

  // Forward: speeding up and braking (GPS) against the phone's acceleration square to up.
  let acc = [0, 0, 0], weight = 0, count = 0, spread = 0;
  let mi = 0;
  for (let k = 1; k < fixes.length; k++) {
    const [t0, v0] = [fixes[k - 1][0], fixes[k - 1][6]], [t1, v1] = [fixes[k][0], fixes[k][6]];
    if (v0 < 0 || v1 < 0 || t1 - t0 < 0.3 || t1 - t0 > 3) continue;
    while (mi < motion.length && motion[mi][0] <= t0) mi++;
    let h = [0, 0, 0], n = 0, turn = 0;
    for (let j = mi; j < motion.length && motion[j][0] <= t1; j++) {
      const a = reject([motion[j][4], motion[j][5], motion[j][6]], up);
      h = [h[0] + a[0], h[1] + a[1], h[2] + a[2]]; n++;
      turn += dot([motion[j][7], motion[j][8], motion[j][9]], up);
    }
    if (!n) continue;
    h = scale(h, 1 / n);
    const along = (v1 - v0) / (t1 - t0) / G;
    if (Math.abs(along) < 0.05 || Math.max(v0, v1) < 2) continue;
    // Not while cornering: braking into bends would pull forward towards their side.
    if (Math.abs(turn / n) * (v0 + v1) / 2 / G > 0.05) continue;
    acc = [acc[0] + h[0] * along, acc[1] + h[1] * along, acc[2] + h[2] * along];
    weight += along * along; spread += dot(h, h); count++;
  }
  let forward, forwardFrom, confidence = 0;
  const learnt = reject(acc, up);
  if (count >= 12 && weight > 0.1 && Math.hypot(...learnt) > 1e-6) {
    forward = norm(learnt); forwardFrom = "drive";
    confidence = Math.hypot(...acc) / Math.sqrt(weight * spread);
  } else if (raw.end?.forward?.length === 3) {
    forward = norm(reject(raw.end.forward, up)); forwardFrom = "phone";
  } else {
    forward = reject(preset.forward, up);
    if (Math.hypot(...forward) < 0.2) forward = reject(Math.abs(up[2]) < 0.9 ? [0, 0, -1] : [0, 1, 0], up);
    forward = norm(forward); forwardFrom = "preset";
  }
  return { up, forward, left: cross(up, forward), upFrom, forwardFrom, confidence };
}

/**
 * How late the GPS reports each fix (s): an iPhone's GPS smooths its fixes and gives them out
 * about 2 s after the car was there (1.9 s in the X1). Found from how its speed changes against
 * the car's own wheel speed, and how its course turns against the gyro (about `up`), over each
 * fix's interval at lags of 0 to 3 s: the lag that fits best, or 0 if neither fits well.
 */
export function findGpsLag(raw, fixes, up) {
  // Running integrals, so a value's change over any interval is a subtraction.
  const integral = (pts) => {
    const ts = pts.map((p) => p[0]), sum = new Float64Array(pts.length);
    for (let k = 1; k < pts.length; k++) sum[k] = sum[k - 1] + (pts[k][1] + pts[k - 1][1]) / 2 * (ts[k] - ts[k - 1]);
    return (t) => {
      const k = before(ts, t);
      if (k < 0 || k >= pts.length - 1) return NaN;
      const s = (t - ts[k]) / (ts[k + 1] - ts[k]);
      return sum[k] + (pts[k][1] + (pts[k + 1][1] - pts[k][1]) * s / 2) * s * (ts[k + 1] - ts[k]);
    };
  };
  const tries = [];
  // The car's speed (m/s); its change over a fix's interval against the GPS's.
  const wheels = raw.car.filter(([, v]) => Number.isFinite(v.Speed)).map(([t, v]) => [t, v.Speed / 3.6]);
  if (wheels.length > 100) {
    const wt = wheels.map((w) => w[0]);
    const speed = (t) => {
      const k = before(wt, t);
      if (k < 0 || k >= wheels.length - 1 || wt[k + 1] - wt[k] > 2) return NaN;
      return wheels[k][1] + (wheels[k + 1][1] - wheels[k][1]) * (t - wt[k]) / (wt[k + 1] - wt[k]);
    };
    tries.push({ ok: (a, b) => a[6] >= 0 && b[6] >= 0 && Math.max(a[6], b[6]) > 1, gps: (a, b) => b[6] - a[6], other: (t0, t1) => speed(t1) - speed(t0) });
  }
  // The gyro's turn about up (° left +) against the course's (compass, clockwise +).
  if (raw.motion.length > 100) {
    const turned = integral(raw.motion.map((m) => [m[0], (up[0] * m[7] + up[1] * m[8] + up[2] * m[9]) / DEG]));
    tries.push({ ok: (a, b) => a[8] >= 0 && b[8] >= 0 && Math.min(a[6], b[6]) > 3, gps: (a, b) => -wrap180(b[8] - a[8]), other: (t0, t1) => turned(t1) - turned(t0) });
  }
  let best = { lag: 0, fit: 0 };
  for (const { ok, gps, other } of tries) {
    const pairs = [];
    for (let k = 1; k < fixes.length; k++) {
      const a = fixes[k - 1], b = fixes[k], dt = b[0] - a[0];
      // The lag is the iPhone's: the logger's fixes don't count.
      if (a[10] === "logger" || b[10] === "logger") continue;
      if (dt >= 0.3 && dt <= 1.5 && ok(a, b)) pairs.push([a[0], b[0], gps(a, b)]);
    }
    if (pairs.length < 30) continue;
    for (let lag = 0; lag <= 3.001; lag += 0.05) {
      let n = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
      for (const [t0, t1, x] of pairs) {
        const y = other(t0 - lag, t1 - lag);
        if (!Number.isFinite(y)) continue;
        n++; sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y;
      }
      if (n < 30) continue;
      const fit = (n * sxy - sx * sy) / Math.sqrt((n * sxx - sx * sx) * (n * syy - sy * sy));
      if (fit > best.fit) best = { lag, fit };
    }
  }
  return best.fit > 0.8 ? Math.round(best.lag * 100) / 100 : 0;
}

// MARK: the logger's accelerometer

/** The speeds (m/s) to learn the logger's mount from and to tell it's parked: the GPS's, else the car's. */
function speedsFor(raw, fixes) {
  const gps = fixes.filter((f) => f[6] >= 0).map((f) => [f[0], f[6]]);
  if (gps.length >= 10) return { from: "GPS", s: gps };
  const car = raw.car.filter(([, v]) => Number.isFinite(v.Speed)).map(([t, v]) => [t, v.Speed / 3.6]);
  return car.length >= 10 ? { from: "car speed", s: car } : null;
}

/**
 * The car's up and forward in the logger's axes, null without its accelerometer. `rest` is what it
 * reads parked (g), `scale` takes it to 1 g (within 10 %). Up and forward are the app's, from
 * the log's end ("axes": "logger", learnt); else up is gravity while parked (over the whole drive if
 * it never was), and forward is learnt here as `solveMount` learns the iPhone's: the speed's changes
 * against the accelerometer square to up. Without enough of those, the logger's usual mount
 * (forward along its −z) stands in.
 */
export function solveLoggerMount(raw, fixes) {
  const acc = raw.acc;
  if (!acc || acc.length < 100) return null;
  const speeds = speedsFor(raw, fixes);
  const st = speeds ? speeds.s.map((p) => p[0]) : [];
  const still = (t) => { const k = before(st, t); return k >= 0 && t - st[k] < 3 && speeds.s[k][1] < 0.5; };
  let sum = [0, 0, 0], n = 0;
  if (speeds) for (const a of acc) if (still(a[0])) { sum = [sum[0] + a[1], sum[1] + a[2], sum[2] + a[3]]; n++; }
  const atRest = n >= 100;
  if (!atRest) { sum = [0, 0, 0]; n = 0; for (const a of acc) { sum = [sum[0] + a[1], sum[1] + a[2], sum[2] + a[3]]; n++; } }
  const rest = scale(sum, 1 / n), g = Math.hypot(...rest);
  if (g < 0.5) return null;
  const k = atRest && g >= 0.9 && g <= 1.1 ? 1 / g : 1;
  const end = raw.end?.axes === "logger" && raw.end.learnt && raw.end.up?.length === 3 && raw.end.forward?.length === 3 ? raw.end : null;
  const up = norm(end ? end.up : rest);
  const upFrom = end ? "logger" : atRest ? "rest" : "average";
  let forward, forwardFrom, confidence = 0;
  if (end && Math.hypot(...reject(end.forward, up)) > 0.2) { forward = norm(reject(end.forward, up)); forwardFrom = "logger"; }
  else {
    let sumA = [0, 0, 0], weight = 0, spread = 0, count = 0;
    const fixT = fixes.map((f) => f[0]);
    const course = (t) => { const j = before(fixT, t); return j >= 0 && fixes[j][8] >= 0 ? fixes[j][8] : NaN; };
    if (speeds) {
      const s = speeds.s;
      let ai = 0, k0 = 0;
      for (let j = 1; j < s.length; j++) {
        if (s[j][0] - s[k0][0] < 1) continue; // about a second apart: the car's speed comes in whole km/h
        const [t0, v0] = s[k0], [t1, v1] = s[j];
        k0 = j;
        if (t1 - t0 > 3) continue;
        while (ai < acc.length && acc[ai][0] <= t0) ai++;
        let h = [0, 0, 0], c = 0;
        for (let q = ai; q < acc.length && acc[q][0] <= t1; q++) {
          const a = reject([acc[q][1] - rest[0], acc[q][2] - rest[1], acc[q][3] - rest[2]], up);
          h = [h[0] + a[0], h[1] + a[1], h[2] + a[2]]; c++;
        }
        if (!c) continue;
        h = scale(h, k / c);
        const along = (v1 - v0) / (t1 - t0) / G;
        if (Math.abs(along) < 0.05 || Math.max(v0, v1) < 2) continue;
        // Not while cornering (by the GPS's course: the logger has no gyro).
        const turn = wrap180(course(t1) - course(t0)) / (t1 - t0);
        if (Number.isFinite(turn) && Math.abs(turn) * DEG * (v0 + v1) / 2 / G > 0.05) continue;
        sumA = [sumA[0] + h[0] * along, sumA[1] + h[1] * along, sumA[2] + h[2] * along];
        weight += along * along; spread += dot(h, h); count++;
      }
    }
    const learnt = reject(sumA, up);
    if (count >= 12 && weight > 0.1 && Math.hypot(...learnt) > 1e-6) {
      forward = norm(learnt); forwardFrom = "drive";
      confidence = Math.hypot(...sumA) / Math.sqrt(weight * spread);
    } else {
      forward = reject([0, 0, -1], up);
      if (Math.hypot(...forward) < 0.2) forward = reject([1, 0, 0], up);
      forward = norm(forward); forwardFrom = "preset";
    }
  }
  return { up, forward, left: cross(up, forward), upFrom, forwardFrom, confidence, from: end?.from ?? speeds?.from ?? null, rest, scale: k };
}

/**
 * the logger's accelerometer low-passed for display. The car's own vibration is most of what it
 * hears (the X1's B47 idles at 28.7 Hz, its second order; half the moving signal is above 5 Hz), and a
 * driver's braking and cornering are under 2 Hz. A 2nd-order Butterworth at 5 Hz, run forwards then
 * backwards (zero phase: no delay), each run of evenly spaced samples on its own, the ends padded by
 * mirroring. The app's AccelLowPass (ios-app LowPass.swift) is the same filter. `acc`: [t, x, y, z]
 * rows in time order; the same rows back, filtered; the log keeps the raw ones.
 */
export const ACC_CUTOFF = 5;

/** A 2nd-order Butterworth low-pass as one biquad (bilinear, cut-off pre-warped). */
export function butterworth2(cutoff, rate) {
  const fc = Math.min(Math.max(cutoff, 1e-6), rate * 0.49);
  const k = Math.tan(Math.PI * fc / rate), r2 = Math.SQRT2;
  const norm = 1 / (1 + r2 * k + k * k);
  const b0 = k * k * norm;
  return { b0, b1: 2 * b0, b2: b0, a1: 2 * (k * k - 1) * norm, a2: (1 - r2 * k + k * k) * norm };
}

/** Forwards through `f` (direct form II transposed), primed at the first sample (no start-up step). */
export function forwardPass(f, x) {
  const y = new Float64Array(x.length);
  if (!x.length) return y;
  let z2 = (f.b2 - f.a2) * x[0], z1 = (f.b1 - f.a1) * x[0] + z2;
  for (let i = 0; i < x.length; i++) {
    const v = x[i], out = f.b0 * v + z1;
    z1 = f.b1 * v - f.a1 * out + z2;
    z2 = f.b2 * v - f.a2 * out;
    y[i] = out;
  }
  return y;
}

/**
 * Forwards then backwards, the ends padded with `pad` samples mirrored about the first and last ones
 * (an even mirror: an odd one, as scipy's filtfilt pads, keeps the end sample's own value, the
 * engine's hum and all).
 */
export function zeroPhase(f, x, pad) {
  if (x.length < 2) return Float64Array.from(x);
  const p = Math.min(pad, x.length - 1), n = x.length;
  const ext = new Float64Array(n + 2 * p);
  for (let i = 0; i < p; i++) ext[i] = x[p - i];
  for (let i = 0; i < n; i++) ext[p + i] = x[i];
  for (let i = 1; i <= p; i++) ext[p + n - 1 + i] = x[n - 1 - i];
  const y = forwardPass(f, forwardPass(f, ext).reverse()).reverse();
  return y.slice(p, p + n);
}

export function lowPassAcc(acc, cutoff = ACC_CUTOFF) {
  if (!acc || acc.length < 3) return acc;
  const d = [];
  for (let i = 1; i < acc.length; i++) if (acc[i][0] > acc[i - 1][0]) d.push(acc[i][0] - acc[i - 1][0]);
  if (!d.length) return acc;
  d.sort((a, b) => a - b);
  const dt = d[Math.floor(d.length / 2)];
  // Readings thinned to near twice the cut-off have nothing left to take out.
  if (!(dt > 0) || cutoff >= 0.4 / dt) return acc;
  const f = butterworth2(cutoff, 1 / dt), pad = Math.round(0.6 / dt);
  const out = acc.map((a) => a.slice());
  let start = 0;
  for (let i = 1; i <= acc.length; i++) {
    if (i < acc.length && acc[i][0] - acc[i - 1][0] <= 2.5 * dt) continue;
    if (i - start > 2) {
      for (let c = 1; c <= 3; c++) {
        const y = zeroPhase(f, acc.slice(start, i).map((a) => a[c]), pad);
        for (let j = start; j < i; j++) out[j][c] = y[j - start];
      }
    }
    start = i;
  }
  return out;
}

/**
 * The logger's accelerometer on the timeline (n steps of 1/rate s), in the car's axes: longG and
 * latG (g, forward and left) over 0.2 s, as the iPhone's; pitch and roll (°) over a second, less
 * what `speed` (m/s on the timeline, NaN where not known) and the turn say the car accelerates by;
 * yaw (°/s, left +) from `heading` (compass °) while moving.
 */
const ROLL_HALF = 1.5;

export function loggerMotion(acc, mount, n, rate, speed, heading) {
  const at = acc.map((a) => a[0]);
  const S = [new Float64Array(acc.length + 1), new Float64Array(acc.length + 1), new Float64Array(acc.length + 1)];
  for (let j = 0; j < acc.length; j++) for (let c = 0; c < 3; c++) S[c][j + 1] = S[c][j] + acc[j][c + 1] * mount.scale;
  const mean = (t, half) => {
    let k0 = before(at, t - half) + 1, k1 = before(at, t + half);
    if (k1 < k0) { const k = clamp(before(at, t), 0, acc.length - 1); k0 = k; k1 = k; } // none so close: the nearest
    const c = k1 - k0 + 1;
    return [(S[0][k1 + 1] - S[0][k0]) / c, (S[1][k1 + 1] - S[1][k0]) / c, (S[2][k1 + 1] - S[2][k0]) / c];
  };
  const rest = scale(mount.rest, mount.scale);
  const P = new Float64Array(n), R = new Float64Array(n), LG = new Float64Array(n), AG = new Float64Array(n), W = new Float64Array(n);
  const h = Math.max(1, Math.round(rate / 2));
  const asinDeg = (v) => Math.asin(clamp(v, -1, 1)) / DEG;
  for (let i = 0; i < n; i++) {
    const i0 = Math.max(0, i - h), i1 = Math.min(n - 1, i + h), dt = (i1 - i0) / rate;
    const v = speed[i];
    if (Number.isFinite(v) && v > 2 && dt > 0) W[i] = -wrap180(heading[i1] - heading[i0]) / dt;
  }
  // The turn's sideways pull (g), summed for means over any stretch. The GPS's course turns late
  // and unevenly, so roll is over ROLL_HALF either side, which evens that out.
  const side = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) side[i + 1] = side[i] + (Number.isFinite(speed[i]) ? speed[i] * W[i] * DEG / G : 0);
  const hr = Math.max(1, Math.round(ROLL_HALF * rate));
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const a = sub(mean(t, 0.1), rest);
    LG[i] = dot(mount.forward, a); AG[i] = dot(mount.left, a);
    const i0 = Math.max(0, i - h), i1 = Math.min(n - 1, i + h);
    const dv = speed[i1] - speed[i0];
    const along = Number.isFinite(dv) && i1 > i0 ? dv / ((i1 - i0) / rate) / G : 0;
    P[i] = asinDeg(dot(mount.forward, mean(t, 0.5)) - along);
    const j0 = Math.max(0, i - hr), j1 = Math.min(n - 1, i + hr);
    R[i] = asinDeg(dot(mount.left, mean(t, ROLL_HALF)) - (side[j1 + 1] - side[j0]) / (j1 - j0 + 1));
  }
  return { pitch: P, roll: R, longG: LG, latG: AG, yaw: W };
}

// MARK: xDrive's torque

/**
 * What the estimate needs of a car: kerb weight with a driver (kg), rolling radius (m),
 * wheelbase (m), the share of its weight on the front axle, its centre of gravity's height (m)
 * and its drag area (m²). Makers' figures, rounded; `rear` and `front` (by xDrive's kind) stand
 * in for cars not listed.
 */
export const CAR_FIGURES = {
  F48: { mass: 1700, radius: 0.341, wheelbase: 2.67, front: 0.58, cg: 0.6, cda: 0.74 }, // X1 xDrive18d
  F15: { mass: 2200, radius: 0.37, wheelbase: 2.933, front: 0.5, cg: 0.66, cda: 0.98 }, // X5 xDrive40d
  rear: { mass: 1650, radius: 0.34, wheelbase: 2.67, front: 0.6, cg: 0.58, cda: 0.72 },
  front: { mass: 1900, radius: 0.35, wheelbase: 2.9, front: 0.5, cg: 0.6, cda: 0.8 },
};

// MARK: Which wheels drive

/**
 * BMW's front-drive platforms (UKL, FAAR) and the MINIs: the front axle always drives and xDrive
 * (ALL4) adds the rear through a clutch. Every other BMW chassis drives the rear. As the app's
 * Drivetrain.frontDriveChassis (TypeKeys.swift).
 */
export const FRONT_DRIVE_CHASSIS = new Set([
  "F39", "F40", "F44", "F45", "F46", "F48", "F49", "F52", "F54", "F55", "F56", "F57", "F60",
  "F65", "F66", "F67", "U06", "U10", "U11", "U12", "U25", "J01", "J05",
  "R50", "R52", "R53", "R55", "R56", "R57", "R58", "R59", "R60", "R61",
]);

/** "F20" from the log's chassis ("F20", "F20 LCI", an order's "F020") or its model ("M140i (F20)", "F020"); "" if none. */
export function chassisCode(car = {}) {
  for (const s of [car.chassis, /\(([A-Za-z]\d{2,3})/.exec(car.model || "")?.[1], car.model]) {
    const m = /^([EFGIJRU])0?(\d{2})(?:\s|$)/i.exec(String(s || "").trim());
    if (m) return m[1].toUpperCase() + m[2];
  }
  return "";
}

/**
 * The axle that always drives ("front" or "rear") and xDrive's ("rear": a clutch to the rear
 * axle; "front": a transfer case to the front; "none"). The log's own word first; else the
 * chassis (an F20 drives the rear, an F48 the front) and xDrive from the model's name or the
 * axle values the log has. A log that says nothing at all is drawn front-drive with xDrive's clutch
 * to the rear if it has a Rear axle value, as before.
 */
export function drivetrain(car = {}, byName = {}) {
  const code = chassisCode(car);
  const front = FRONT_DRIVE_CHASSIS.has(code) ? true
    : /^[EFGU]/.test(code) || code === "I01" ? false : null;
  let driven = car.driven || (front === null ? null : front ? "front" : "rear");
  let xdrive = car.xdrive;
  if (!xdrive && driven && /xDrive|ALL4/.test(car.model || "")) xdrive = driven === "front" ? "rear" : "front";
  if (!xdrive) {
    xdrive = byName["Rear axle"] ? "rear" : byName["Front axle"] ? "front" : "none";
    // An axle value for the axle that always drives isn't xDrive's.
    if (driven && xdrive === driven) xdrive = "none";
  }
  driven ||= xdrive === "front" ? "rear" : "front";
  return { driven, xdrive };
}

/** The figures for the log's car: by its chassis code, else by its kind of xDrive. */
export function carFigures(car = {}, xdrive = car.xdrive) {
  const code = car.chassis || /\(([A-Z]\d{2})/.exec(car.model || "")?.[1];
  const known = CAR_FIGURES[code];
  return known ? { ...known, chassis: code } : { ...CAR_FIGURES[xdrive === "front" ? "front" : "rear"], chassis: null };
}

/**
 * The torque xDrive passes, worked out. The axle values (Rear axle, Front axle) are what the
 * clutch is set to carry: a slipping clutch passes just that, but a locked one only what that
 * axle's tyres take, its share of the torque the road takes from all four wheels. So it passes
 * the smaller of the two. The road's torque: the car's weight × (its acceleration from the wheels'
 * speed, and the hill from the height over distance), with rolling and air resistance, at the
 * rolling radius; no more than the engine's power could give at that wheel speed. The share: the
 * weight on the axle, which moves back speeding up and climbing. Both are at the wheels, as the
 * clutch's figure appears to be (its pull-aways only fit that).
 * Returns { wheels, xdrive } (Float32Arrays on the timeline, NaN where not known), or null.
 */
export function estimateXdrive(drive, figures) {
  const axle = drive.byName["Rear axle"] || drive.byName["Front axle"];
  const speed = drive.byName.Speed;
  if (!axle || !speed) return null;
  const toRear = axle.name === "Rear axle";
  const { mass, radius, wheelbase, front, cg, cda } = figures;
  const n = drive.n, R = drive.rate, sv = speed.values;
  const torque = drive.byName.Torque?.values, rpm = drive.byName.RPM?.values;
  const wheels = new Float32Array(n).fill(NaN), xdrive = new Float32Array(n).fill(NaN);
  const half = Math.round(R / 2), hill = Math.round(2.5 * R);
  for (let i = 0; i < n; i++) {
    const v = sv[i] / 3.6;
    const a0 = sv[Math.max(0, i - half)], a1 = sv[Math.min(n - 1, i + half)];
    if (!Number.isFinite(v) || !Number.isFinite(a0) || !Number.isFinite(a1)) continue;
    const accel = (a1 - a0) / 3.6 / ((Math.min(n - 1, i + half) - Math.max(0, i - half)) / R);
    const j0 = Math.max(0, i - hill), j1 = Math.min(n - 1, i + hill), run = drive.dist[j1] - drive.dist[j0];
    const grade = run > 5 ? clamp((drive.alt[j1] - drive.alt[j0]) / run, -0.35, 0.35) : 0;
    const moving = v > 0.3 || Math.abs(accel) > 0.05;
    let force = mass * (1.04 * accel + G * grade) + (moving ? 0.012 * mass * G + 0.6 * cda * v * v : 0);
    let total = force * radius;
    // No more than the engine's power through the gears at this wheel speed.
    if (torque && rpm && v > 2 && Number.isFinite(torque[i]) && Number.isFinite(rpm[i])) {
      total = Math.min(total, Math.max(0, torque[i]) * rpm[i] * 2 * Math.PI / 60 / (v / radius));
    }
    wheels[i] = total;
    const rearShare = clamp(1 - front + (accel / G + grade) * cg / wheelbase, 0.2, 0.8);
    const share = toRear ? rearShare : 1 - rearShare;
    const set = axle.values[i];
    if (Number.isFinite(set)) xdrive[i] = clamp(Math.min(set, share * total), 0, Math.max(0, set));
  }
  return { wheels, xdrive, axle: axle.name };
}

/**
 * An iPhone's motion rows ([t, gravity, acceleration, rotation]) in the car's terms on the timeline T (n samples):
 * pitch and roll (°), forward and sideways g (averaged over 0.2 s), turn rate (°/s, left +).
 */
function motionSeries(motion, mount, T, n) {
  const P = new Float64Array(n), R = new Float64Array(n), LG = new Float64Array(n), AG = new Float64Array(n), W = new Float64Array(n);
  const mt = motion.map((m) => m[0]);
  // Each motion sample in the car's terms, then averaged over each timeline step.
  const per = motion.map((m) => {
    const g = [m[1], m[2], m[3]], a = [m[4], m[5], m[6]], r = [m[7], m[8], m[9]];
    const upWorld = norm(scale(g, -1));
    return [
      Math.asin(clamp(dot(mount.forward, upWorld), -1, 1)) / DEG,
      Math.asin(clamp(dot(mount.left, upWorld), -1, 1)) / DEG,
      dot(mount.forward, a), dot(mount.left, a), dot(mount.up, r) / DEG,
    ];
  });
  // Acceleration jitters with the road: averaged over 0.2 s.
  const half = 0.1;
  for (let i = 0; i < n; i++) {
    const t = T[i];
    let k0 = before(mt, t - half), k1 = before(mt, t + half);
    k0 = Math.max(0, k0 + 1); k1 = Math.max(k0, k1);
    if (k1 >= per.length) k1 = per.length - 1;
    const k = clamp(before(mt, t), 0, per.length - 1);
    P[i] = per[k][0]; R[i] = per[k][1]; W[i] = per[k][4];
    let lg = 0, ag = 0, c = 0;
    for (let j = k0; j <= k1; j++) { lg += per[j][2]; ag += per[j][3]; c++; }
    LG[i] = c ? lg / c : per[k][2]; AG[i] = c ? ag / c : per[k][3];
  }
  return { P, R, LG, AG, W };
}

/**
 * A logger session's two tracks: the logger's fixes ("gps" marked logger, or unmarked) and the iPhone's (marked
 * phone, and its own series, "phone" lines), each [lon, lat] in time order, the logger's thinned to 5 a second.
 * Null unless both have a line to draw.
 */
export function sourceTracks(raw) {
  if (!raw.header.source) return null;
  const ok = (g) => g[4] >= 0 && g[4] <= 50 && Math.abs(g[1]) <= 90 && Math.abs(g[2]) <= 180;
  let last = -Infinity;
  const logger = raw.gps.filter((g) => g[10] !== "phone" && ok(g)).sort((a, b) => a[0] - b[0])
    .filter((g) => (g[0] - last >= 0.2 ? ((last = g[0]), true) : false));
  const phone = [...raw.gps.filter((g) => g[10] === "phone"), ...raw.phoneGps].filter(ok).sort((a, b) => a[0] - b[0]);
  if (logger.length < 2 || phone.length < 2) return null;
  const line = (fs) => fs.map((g) => [g[2], g[1]]);
  return { logger: line(logger), phone: line(phone) };
}

/** A channel the player adds (from the iPhone, or the logger's accelerometer), drawn and charted like the car's. */
function derived(name, unit, digits, min, max, values, group = "iPhone") {
  return { name, unit, group, digits, min, max, values, derived: true };
}

/**
 * Everything the player needs, on one timeline of RATE samples a second:
 * t, x/y (m east/north of the start), lat, lon, alt, speed (m/s), heading (compass °),
 * pitch/roll (°), longG/latG (g, forward/left), yaw (°/s, left +), dist (m); and the car's channels.
 */
/** A Date from a log's time, or null for none or one that isn't a date. */
function validDate(v) {
  if (v === undefined || v === null || v === "") return null;
  const d = new Date(v);
  return Number.isFinite(d.getTime()) ? d : null;
}

export function processLog(raw) {
  const { header } = raw;
  let fixes = raw.gps.filter((g) => g[4] >= 0 && g[4] <= 50 && Math.abs(g[1]) <= 90 && Math.abs(g[2]) <= 180)
    .sort((a, b) => a[0] - b[0]);
  // Each fix at when the car was there, so the map keeps time with the gyro and the car's values.
  const gpsLag = findGpsLag(raw, fixes, solveMount(raw, fixes).up);
  // Only the iPhone's: a logger session's own fixes keep their times.
  if (gpsLag) fixes = fixes.map((f) => (f[10] === "logger" ? f : [f[0] - gpsLag, ...f.slice(1)])).sort((a, b) => a[0] - b[0]);
  const lastT = Math.max(
    raw.motion.at(-1)?.[0] ?? 0, raw.gps.at(-1)?.[0] ?? 0, raw.car.at(-1)?.[0] ?? 0, raw.end?.t ?? 0);
  const n = Math.max(2, Math.floor(lastT * RATE) + 1);
  const T = new Float64Array(n);
  for (let i = 0; i < n; i++) T[i] = i / RATE;
  const duration = T[n - 1];

  const origin = fixes.length ? { lat: fixes[0][1], lon: fixes[0][2] } : { lat: 0, lon: 0 };
  const proj = projector(origin);

  // Position: Hermite curves between fixes, tangents from the GPS's speed and course.
  const X = new Float64Array(n), Y = new Float64Array(n), V = new Float64Array(n);
  const gpsHeading = new Float64Array(n).fill(NaN);
  // How far off the GPS's speed may be (km/h): its own estimate, where a fix is fresh; else none.
  const VE = new Float32Array(n).fill(NaN);
  if (fixes.length) {
    const fx = fixes.map((f) => {
      const [x, y] = proj.xy(f[1], f[2]);
      const speed = Math.max(0, f[6]);
      const course = f[8];
      const ok = course >= 0 && speed > 0.8;
      const sacc = f[6] >= 0 && f[7] >= 0 ? f[7] * 3.6 : NaN;
      return { t: f[0], x, y, speed, sacc, course: ok ? course : NaN, vx: ok ? speed * Math.sin(course * DEG) : 0, vy: ok ? speed * Math.cos(course * DEG) : 0 };
    });
    // Without a course (an old phone, a parked car), velocity from the neighbouring fixes.
    for (let k = 0; k < fx.length; k++) {
      if (!Number.isNaN(fx[k].course) || fx[k].speed < 0.8) continue;
      const a = fx[Math.max(0, k - 1)], b = fx[Math.min(fx.length - 1, k + 1)];
      const dt = b.t - a.t;
      if (dt > 0) { fx[k].vx = (b.x - a.x) / dt; fx[k].vy = (b.y - a.y) / dt; }
    }
    const ft = fx.map((f) => f.t);
    for (let i = 0; i < n; i++) {
      const t = T[i];
      let k = before(ft, t);
      if (k < 0) { X[i] = fx[0].x; Y[i] = fx[0].y; V[i] = fx[0].speed; gpsHeading[i] = fx[0].course; if (fx[0].t - t <= GPS_FRESH / 2) VE[i] = fx[0].sacc; continue; }
      if (k >= fx.length - 1) { const f = fx.at(-1); X[i] = f.x; Y[i] = f.y; V[i] = f.speed; gpsHeading[i] = f.course; if (t - f.t <= GPS_FRESH / 2) VE[i] = f.sacc; continue; }
      const a = fx[k], b = fx[k + 1], h = b.t - a.t, s = (t - a.t) / h;
      if (h <= GPS_FRESH) VE[i] = Math.max(a.sacc, b.sacc);
      if (h > 5) { // a gap in the GPS: straight across it
        X[i] = a.x + (b.x - a.x) * s; Y[i] = a.y + (b.y - a.y) * s; V[i] = a.speed + (b.speed - a.speed) * s; continue;
      }
      const h00 = 2 * s ** 3 - 3 * s ** 2 + 1, h10 = s ** 3 - 2 * s ** 2 + s, h01 = -2 * s ** 3 + 3 * s ** 2, h11 = s ** 3 - s ** 2;
      X[i] = h00 * a.x + h10 * h * a.vx + h01 * b.x + h11 * h * b.vx;
      Y[i] = h00 * a.y + h10 * h * a.vy + h01 * b.y + h11 * h * b.vy;
      V[i] = a.speed + (b.speed - a.speed) * s;
      if (!Number.isNaN(a.course) && !Number.isNaN(b.course)) gpsHeading[i] = (a.course + wrap180(b.course - a.course) * s + 360) % 360;
    }
  }

  // The iPhone's motion, on the timeline.
  const mount = solveMount(raw, fixes);
  let P = new Float64Array(n), R = new Float64Array(n), LG = new Float64Array(n), AG = new Float64Array(n), W = new Float64Array(n);
  // The iPhone's gyro turns the heading; a logger session's accelerometer has none.
  const hasGyro = raw.motion.length > 10;
  const loggerMount = hasGyro ? null : solveLoggerMount(raw, fixes);
  const hasMotion = hasGyro || !!loggerMount;
  if (hasGyro) ({ P, R, LG, AG, W } = motionSeries(raw.motion, mount, T, n));

  // Heading: the gyro's turn, held to the GPS course while moving (compass: clockwise +).
  const H = new Float64Array(n);
  {
    let first = 0;
    for (let i = 0; i < n; i++) if (!Number.isNaN(gpsHeading[i])) { first = gpsHeading[i]; break; }
    // Forwards, then backwards, each pulled towards the course; averaged, so neither lags.
    const pull = (i) => (!Number.isNaN(gpsHeading[i]) && V[i] > 2 ? Math.min(0.08, 0.02 * V[i] / 2) : 0);
    const fwd = new Float64Array(n), back = new Float64Array(n);
    let h = first;
    for (let i = 0; i < n; i++) {
      if (i > 0) h += hasGyro ? -W[i] / RATE : 0;
      const k = pull(i);
      if (k) h += wrap180(gpsHeading[i] - h) * (hasGyro ? k : 1);
      fwd[i] = h;
    }
    h = fwd[n - 1];
    for (let i = n - 1; i >= 0; i--) {
      if (i < n - 1) h -= hasGyro ? -W[i + 1] / RATE : 0;
      const k = pull(i);
      if (k) h += wrap180(gpsHeading[i] - h) * (hasGyro ? k : 1);
      back[i] = h;
    }
    for (let i = 0; i < n; i++) H[i] = (fwd[i] + wrap180(back[i] - fwd[i]) / 2 + 720) % 360;
  }

  // Height: the barometer's changes on the GPS's average, else the GPS smoothed.
  const A = new Float64Array(n);
  {
    const good = fixes.filter((f) => f[5] >= 0);
    const gt = good.map((f) => f[0]);
    const gpsAlt = (t) => {
      const k = before(gt, t);
      if (k < 0) return good[0]?.[3] ?? 0;
      if (k >= good.length - 1) return good.at(-1)[3];
      const s = (t - gt[k]) / (gt[k + 1] - gt[k]);
      return good[k][3] + (good[k + 1][3] - good[k][3]) * s;
    };
    if (raw.baro.length > 2 && good.length) {
      const bt = raw.baro.map((b) => b[0]);
      const baroAt = (t) => {
        const k = clamp(before(bt, t), 0, raw.baro.length - 1);
        if (k >= raw.baro.length - 1) return raw.baro[k][1];
        const s = clamp((t - bt[k]) / (bt[k + 1] - bt[k]), 0, 1);
        return raw.baro[k][1] + (raw.baro[k + 1][1] - raw.baro[k][1]) * s;
      };
      const offset = median(good.map((f) => f[3] - baroAt(f[0])));
      for (let i = 0; i < n; i++) A[i] = baroAt(T[i]) + offset;
    } else {
      // GPS heights wander by metres from fix to fix: averaged over 6 s, centred.
      const w = 3 * RATE;
      const rawA = Float64Array.from(T, gpsAlt);
      for (let i = 0; i < n; i++) {
        let sum = 0, c = 0;
        for (let j = Math.max(0, i - w); j <= Math.min(n - 1, i + w); j += 5) { sum += rawA[j]; c++; }
        A[i] = sum / c;
      }
    }
  }

  const LAT = new Float64Array(n), LON = new Float64Array(n), D = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const [la, lo] = proj.ll(X[i], Y[i]);
    LAT[i] = la; LON[i] = lo;
    if (i) D[i] = D[i - 1] + Math.hypot(X[i] - X[i - 1], Y[i] - Y[i - 1]);
  }

  // The car's values on the timeline: joined between readings up to 2 s apart, or where a channel
  // is read less often (the logger's coolant and intake air, every 2 s: the DME's values in
  // turn through F303) up to 3 of its own usual steps; never across the engine stopping.
  const breaks = joinBreaks(raw);
  const channels = raw.channels.map((c) => {
    const values = new Float32Array(n).fill(NaN);
    const pts = [];
    raw.car.forEach(([t, v]) => { if (v[c.name] !== undefined) pts.push([t, v[c.name]]); });
    const pt = pts.map((p) => p[0]);
    const limits = gapLimits(pt, breaks);
    // A state or a gear holds its value until the next reading: never halfway between.
    const step = channelKind(c) !== "bar";
    for (let i = 0; i < n; i++) {
      const k = before(pt, T[i]);
      if (k < 0) continue;
      if (k >= pts.length - 1) { if (T[i] - pt[k] < (limits.at(-1) ?? 2)) values[i] = pts[k][1]; continue; }
      const gap = pt[k + 1] - pt[k];
      if (gap > limits[k]) { if (T[i] - pt[k] < Math.min(1, limits[k] / 2)) values[i] = pts[k][1]; continue; }
      values[i] = step ? pts[k][1] : pts[k][1] + (pts[k + 1][1] - pts[k][1]) * (T[i] - pt[k]) / gap;
    }
    return { ...c, values };
  });
  // The logger's accelerometer, now the speed is known: the car's wheels' where read (in the
  // X1 they follow the accelerometer far better than the GPS's speed does), else the GPS's.
  if (loggerMount) {
    const carSpeed = channels.find((c) => c.name === "Speed")?.values;
    const gps = fixes.length > 1;
    // a log saved before has OBD's "not available" as 255 km/h: not a speed.
    const speed = Float64Array.from(V, (v, i) => (carSpeed && Number.isFinite(carSpeed[i]) && carSpeed[i] < 255 ? carSpeed[i] / 3.6 : gps ? v : NaN));
    // Low-passed at 5 Hz first: the engine's vibration isn't the car's motion.
    ({ pitch: P, roll: R, longG: LG, latG: AG, yaw: W } = loggerMotion(lowPassAcc(raw.acc), loggerMount, n, RATE, speed, H));
  }
  // A logger session's iPhone motion beside the logger's: its own mount (learnt from the drive as a phone
  // drive's), and channels of its own; the 3D car and the instruments can take either (motionSources).
  let phoneMotion = null;
  if (!hasGyro && raw.phoneMotion.length > 10) {
    // Its forward is learnt from speed changes between fixes 0.3-3 s apart: the logger's 20 a second, one a second.
    let last = -Infinity;
    const perSecond = fixes.filter((f) => (f[0] - last >= 1 ? ((last = f[0]), true) : false));
    const pm = solveMount({ header: { ...header, mount: { preset: "upright" } }, motion: raw.phoneMotion, end: null }, perSecond);
    phoneMotion = { mount: pm, ...motionSeries(raw.phoneMotion, pm, T, n) };
  }
  const motionGroup = hasGyro ? "iPhone" : "Logger";
  const heights = extent(A); // not Math.min(...A): past ~83 minutes that throws
  const phone = [
    derived("GPS speed", "km/h", 0, 0, 200, Float32Array.from(V, (v) => v * 3.6)),
    derived("Height", "m", 0, Math.floor(Math.min(heights.min, 0) / 50) * 50, Math.ceil(Math.max(heights.max, 100) / 50) * 50, Float32Array.from(A)),
  ];
  if (hasMotion) {
    phone.push(
      derived("Pitch", "°", 1, -30, 30, Float32Array.from(P), motionGroup),
      derived("Roll", "°", 1, -30, 30, Float32Array.from(R), motionGroup),
      derived("Forward g", "g", 2, -1, 1, Float32Array.from(LG), motionGroup),
      derived("Sideways g", "g", 2, -1, 1, Float32Array.from(AG), motionGroup),
      derived("Turn rate", "°/s", 0, -40, 40, Float32Array.from(W), motionGroup),
    );
  }
  if (phoneMotion) {
    phone.push(
      derived("iPhone pitch", "°", 1, -30, 30, Float32Array.from(phoneMotion.P)),
      derived("iPhone roll", "°", 1, -30, 30, Float32Array.from(phoneMotion.R)),
      derived("iPhone forward g", "g", 2, -1, 1, Float32Array.from(phoneMotion.LG)),
      derived("iPhone sideways g", "g", 2, -1, 1, Float32Array.from(phoneMotion.AG)),
      derived("iPhone turn rate", "°/s", 0, -40, 40, Float32Array.from(phoneMotion.W)),
    );
  }

  // No prototype: a value named "constructor" or "toString" is the drive's or nothing.
  const names = () => Object.assign(Object.create(null), Object.fromEntries([...channels, ...phone].map((c) => [c.name, c])));
  let byName = names();
  // xDrive's torque, worked out from the clutch's figure and the road's.
  const figures = carFigures(header.car || {});
  const est = estimateXdrive({ n, rate: RATE, byName, dist: D, alt: A }, figures);
  if (est) {
    const group = byName[est.axle].group;
    channels.push(
      { name: "All wheels (est.)", unit: "Nm", group, digits: 0, min: 0, max: 3000, values: est.wheels, derived: true },
      { name: "xDrive (est.)", unit: "Nm", group, digits: 0, min: 0, max: 1000, values: est.xdrive, derived: true },
    );
    byName = names();
  }
  // Litres per 100 km: the engine's fuel rate over the car's speed, as the iOS Economy gauge
  // (FuelEconomy.swift); blank below 5 km/h, where it heads for infinity.
  const fuel = economy(byName["Fuel rate"], byName["Speed"], n, RATE);
  if (fuel) {
    channels.push({ name: "Economy", unit: "l/100 km", group: byName["Fuel rate"].group, digits: 1, min: 0, max: 20,
      values: fuel.values, derived: true });
    byName = names();
  }
  return {
    fuel: fuel ? { litres: fuel.litres, km: fuel.km } : null,
    figures,
    header, raw, duration, n, rate: RATE, origin, proj, mount: loggerMount ?? mount, gpsLag, hasMotion, hasGps: fixes.length > 1,
    motionFrom: hasGyro ? "phone" : loggerMount ? "logger" : null,
    // Both sources of a logger session: the map's two tracks, and the motion the car and instruments take.
    tracks: sourceTracks(raw),
    motionSources: loggerMount && phoneMotion ? {
      logger: { pitch: P, roll: R, longG: LG, latG: AG, yaw: W },
      phone: { pitch: phoneMotion.P, roll: phoneMotion.R, longG: phoneMotion.LG, latG: phoneMotion.AG, yaw: phoneMotion.W },
    } : null,
    phoneMount: phoneMotion?.mount ?? null,
    t: T, x: X, y: Y, lat: LAT, lon: LON, alt: A, speed: V, speedError: VE, heading: H, pitch: P, roll: R,
    longG: LG, latG: AG, yaw: W, dist: D,
    channels, phone, byName,
    marks: raw.marks, notes: raw.notes, stops: raw.stops,
    engine: engineMarks(raw.notes, duration), // Engine started / stopped on the strip chart
    // Stretches of the logger's GPS left out, sorted, those under a second widened to one so they show.
    // Each line comes when its stretch is over: {t, from, until, n, why}.
    gpsDrops: raw.gpsDrops.map(({ from, ...g }) => ({ ...g, t: from ?? g.t, until: Math.max(g.until ?? from ?? g.t, (from ?? g.t) + 1) }))
      .sort((a, b) => a.t - b.t),
    // a 'started' that isn't a date is none (KML's times and the sync's clock read it).
    started: validDate(header.started),
  };
}

/**
 * How far apart a channel's readings (sorted times) may be and still be joined (s), for each step
 * between them: 3 of the channel's own usual steps, at least JOIN_MIN (2.5 s: a 2 s step comes a little late) and
 * at most JOIN_MAX.
 *
 * Usual: the step that half the time is spent in, rather than the middle one of the steps counted;
 * the longer of that around the step (JOIN_AROUND either side, the step itself left out) and over
 * the whole drive. The X1's DME values come through F303 in turn: a burst of quick
 * readings while one is a shown gauge, then 3 to 4 s without while the others have their turn.
 * Counted, the quick ones are most of the steps ('s median said 0.13 s, so every turn broke the
 * line); by time, the turns are most of the drive. A channel that really stopped (the phone's
 * tunnel closed for 20 s, the logger without the DME for minutes) is still a gap.
 *
 * `breaks` (optional): moments the line never joins across with a step longer than 2 s: the engine
 * stopping, a joined drive's stops. Each {t, until}.
 */
export const JOIN_AROUND = 20, JOIN_MAX = 60, JOIN_MIN = 2.5;

// Steps sorted into lengths on a log scale (5 ms to JOIN_MAX, about 12 % apart), each bin weighed
// by the time its steps take: the usual step is read off those, so a long drive's fast channel
// (16,000 readings) costs a pass, not a sort per step.
const BINS = 80, BIN_LO = 0.005, BIN_SPAN = Math.log(JOIN_MAX / BIN_LO);
const binOf = (s) => Math.min(BINS - 1, Math.max(0, Math.floor((Math.log(s / BIN_LO) / BIN_SPAN) * BINS)));
const binTop = (b) => BIN_LO * Math.exp(((b + 1) / BINS) * BIN_SPAN);
/** The step half the time (of `weight`'s bins, `total` in all) is spent in: 0 for none. */
function timeMiddle(weight, total) {
  if (total <= 1e-9) return 0;
  let sum = 0;
  for (let q = 0; q < BINS; q++) { sum += weight[q]; if (sum >= total / 2 - 1e-9) return binTop(q); }
  return binTop(BINS - 1);
}

export function gapLimits(times, breaks = []) {
  const n = times.length - 1;
  if (n < 1) return [];
  const steps = new Float64Array(n);
  for (let k = 0; k < n; k++) steps[k] = times[k + 1] - times[k];
  const all = new Float64Array(BINS);
  let allTotal = 0;
  for (const s of steps) if (s <= JOIN_MAX) { all[binOf(s)] += s; allTotal += s; }
  const drive = timeMiddle(all, allTotal);
  const weight = new Float64Array(BINS);
  let total = 0, lo = 0, hi = 0; // the window: steps lo..hi-1
  const put = (j, sign) => { if (steps[j] <= JOIN_MAX) { weight[binOf(steps[j])] += sign * steps[j]; total += sign * steps[j]; } };
  const limits = new Array(n);
  for (let k = 0; k < n; k++) {
    while (hi < n && times[hi + 1] <= times[k + 1] + JOIN_AROUND) put(hi++, +1);
    while (lo < k && times[lo] < times[k] - JOIN_AROUND) put(lo++, -1);
    put(k, -1); // the step itself says nothing about whether it's usual
    const around = timeMiddle(weight, total);
    put(k, +1);
    const a = times[k], b = times[k + 1];
    let limit = Math.min(JOIN_MAX, Math.max(JOIN_MIN, 3 * Math.max(around, drive)));
    if (b - a > 2 && breaks.some((x) => x.t <= b && (x.until ?? x.t) >= a)) limit = 2;
    limits[k] = limit;
  }
  return limits;
}

/**
 * The engine's moments from a drive's notes, as the iOS Graph marks them (GraphGaps.swift): `markers`
 * [{t, label: "Engine started" | "Engine stopped", on}] and `off` [{t, until}], the engine off: from the start to the
 * first Engine started (when that comes first), and from each Engine stopped to the next start or the drive's end.
 */
export function engineMarks(notes, duration) {
  const markers = [];
  for (const n of notes ?? []) {
    if (/^Engine started\b/.test(n.text)) markers.push({ t: n.t, label: "Engine started", on: true });
    else if (/^Engine stopped\b/.test(n.text)) markers.push({ t: n.t, label: "Engine stopped", on: false });
  }
  markers.sort((a, b) => a.t - b.t);
  const off = [];
  if (markers.length && markers[0].on && markers[0].t > 0) off.push({ t: 0, until: markers[0].t });
  let offAt = null;
  for (const m of markers) {
    if (!m.on) { if (offAt === null) offAt = m.t; }
    else if (offAt !== null) { if (m.t > offAt) off.push({ t: offAt, until: m.t }); offAt = null; }
  }
  if (offAt !== null && duration > offAt) off.push({ t: offAt, until: duration });
  return { markers, off };
}

/** Where a drive's lines never join across (gapLimits' breaks): the engine stopping, a joined drive's stops. */
export function joinBreaks(raw) {
  const out = raw.notes.filter((x) => /^Engine stopped\b/.test(x.text)).map((x) => ({ t: x.t, until: x.t }));
  for (const s of raw.stops ?? []) out.push({ t: s.t, until: s.until ?? s.t });
  return out;
}

/** Economy from the Fuel rate (l/h) and Speed (km/h) channels on the timeline: l/100 km at each
 *  sample, and the litres and km over the stretches where both were read. Null without them. */
export function economy(rate, speed, n, sampleRate) {
  if (!rate || !speed) return null;
  const values = new Float32Array(n).fill(NaN);
  let litres = 0, km = 0;
  const dt = 1 / sampleRate / 3600;
  for (let i = 0; i < n; i++) {
    const lph = rate.values[i], kmh = speed.values[i];
    if (!Number.isFinite(lph) || !Number.isFinite(kmh)) continue;
    litres += Math.max(lph, 0) * dt;
    km += Math.max(kmh, 0) * dt;
    if (kmh >= 5) values[i] = Math.min(Math.max(lph, 0) / kmh * 100, 99.9);
  }
  return km > 0 || litres > 0 ? { values, litres, km } : null;
}

/** The gear's words when a log doesn't give them (one written before): park −2, reverse −1, neutral 0. */
const GEAR_LABELS = { "-2": "P", "-1": "R", 0: "N" };

/**
 * How a channel shows its value: "state" (on or off: Regen, AdBlue warning), "count" (a small whole
 * number: the gear) or "bar" (along a range). A log written before names no kind: its Gear is a count too.
 */
export function channelKind(c) {
  if (c?.states) return "state";
  if (c?.kind === "count" || c?.labels || c?.name === "Gear") return "count";
  return "bar";
}

/** A channel's value as text: a state's word, a gear's N or R, else the number (with its unit unless `unit` is false). */
export function channelText(c, v, unit = true) {
  if (!Number.isFinite(v)) return "—";
  if (c.states) return String(c.states[Math.round(v)] ?? v);
  if (channelKind(c) === "count") { const n = Math.round(v); return (c.labels ?? GEAR_LABELS)[n] ?? String(n); }
  return shownText(v, c.unit, c.digits ?? 0, unit); // in the units the app chose, else as kept
}

/** Text made safe to put inside HTML: a drive file's channel names, units and states are anyone's. */
export const esc = (text) => String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/**
 * The smallest and largest finite values of `arr` ({ min, max }; Infinity and -Infinity when it has none, as
 * Math.min() and Math.max() of nothing), in one pass.
 * Not Math.min(...arr): spreading a drive's samples (25 a second) into one call passes the engine's limit on
 * arguments at about 83 minutes ("Maximum call stack size exceeded"), and the drive wouldn't open.
 */
export function extent(arr) {
  let min = Infinity, max = -Infinity;
  for (const v of arr) {
    if (!Number.isFinite(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return { min, max };
}

/** The Values tab's rows at time t, as HTML: every text from the file escaped. */
export function valuesHtml(d, t) {
  const rows = [];
  let group = null;
  for (const c of [...d.phone, ...d.channels]) {
    if (c.group !== group) { group = c.group; rows.push(`<tr class="group"><td colspan="3">${esc(group ?? "")}</td></tr>`); }
    const v = at(d, c.values, t);
    const text = channelText(c, v);
    const kind = channelKind(c);
    let bar = "";
    if (kind === "bar") {
      const lo = Number(c.min ?? 0), hi = Number(c.max ?? 1);
      const f = Number.isFinite(v) ? Math.max(0, Math.min(1, (v - lo) / (hi - lo))) : 0;
      bar = `<div class="meter"><span style="width:${Number.isFinite(f) ? (f * 100).toFixed(0) : 0}%"></span></div>`;
    } else if (kind === "state") {
      // On or off: a lamp, lit while on, no bar. A gear has neither: its N, R or digit alone.
      bar = `<span class="lamp${Number.isFinite(v) && Math.round(v) > 0 ? " on" : ""}"></span>`;
    }
    rows.push(`<tr><td>${esc(c.name)}</td><td class="bar">${bar}</td><td class="v">${esc(text)}</td></tr>`);
  }
  return rows.join("");
}

/** The value of `arr` at time t, between samples. */
export function at(drive, arr, t) {
  const f = clamp(t * drive.rate, 0, drive.n - 1);
  const i = Math.floor(f), s = f - i;
  if (i >= drive.n - 1) return arr[drive.n - 1];
  const a = arr[i], b = arr[i + 1];
  // At the edge of a stretch without readings, the side that has one (a reading just after a gap
  // falls between two samples; the readout showed — until the next sample).
  if (Number.isNaN(a)) return b;
  if (Number.isNaN(b)) return a;
  return a + (b - a) * s;
}

/** The heading at t, between samples, the short way round. */
export function headingAt(drive, t) {
  const f = clamp(t * drive.rate, 0, drive.n - 1);
  const i = Math.floor(f), s = f - i;
  if (i >= drive.n - 1) return drive.heading[drive.n - 1];
  return (drive.heading[i] + wrap180(drive.heading[i + 1] - drive.heading[i]) * s + 360) % 360;
}

/** A channel's value at t (NaN for none). */
export function value(drive, name, t) {
  const c = drive.byName[name];
  return c ? at(drive, c.values, t) : NaN;
}

// MARK: the readout

/** True when the drive has `name` with a value somewhere: the readout's rows are the values a drive has. */
export function hasValues(drive, name) {
  const c = drive.byName[name];
  return !!c && c.values.some(Number.isFinite);
}

/** The values the readout shows under the speed, in turn: those the drive has, at most `count`, then Height. */
export const HUD_PICKS = ["RPM", "Pedal", "Throttle valve", "Torque", "xDrive (est.)", "Rear axle", "Front axle",
  "Boost", "Gear", "Load", "Coolant", "Oil temp", "Intake air", "Battery"];

/**
 * The readout's rows for a drive: the first `count` of HUD_PICKS it has values for, the pedal or else the
 * throttle valve (never both), one of xDrive's values, then Height. A rear-drive car's log (no Torque, no axle) shows
 * its boost and the next values it has instead of empty rows.
 */
export function hudRows(drive, count = 4) {
  const rows = [];
  for (const name of HUD_PICKS) {
    if (rows.length >= count || !hasValues(drive, name)) continue;
    if (name === "Throttle valve" && rows.includes("Pedal")) continue;
    if (/axle$/.test(name) && rows.some((r) => /axle|xDrive/.test(r))) continue;
    rows.push(name);
  }
  if (hasValues(drive, "Height")) rows.push("Height");
  return rows;
}

/**
 * How far off the car's own speed may be (km/h): half its last digit (OBD's is whole km/h), and 1 % for its
 * tyres' wear and pressure (the logger drives' car speed is within 1.5 % of a good GPS fix's, mostly 0.5 %).
 */
export function carSpeedError(kmh, digits = 0) {
  return 0.5 * 10 ** -digits + 0.01 * Math.abs(kmh);
}

const NO_SPEED = 0, CAR = 1, GPS = 2;
const speedSources = new WeakMap();

/** Whether the GPS's speed `g` and the car's `c` (km/h) agree, within twice their errors put together. */
function speedsAgree(c, g, gpsError, digits) {
  return Math.abs(g - c) <= 2 * (gpsError + carSpeedError(c, digits));
}

/**
 * Whether the GPS's speed keeps time with the car's over the drive: agreeing for 90 % of at least 30 s
 * moving (15 km/h on). An iPhone's fixes in a logger session can run seconds behind the car's readings (6 s in one
 * F20 drive), and then its own estimate of its error says nothing.
 */
export function gpsKeepsTime(drive) {
  const car = drive.byName.Speed;
  if (!car || !drive.speedError) return false;
  let moving = 0, agreed = 0;
  for (let i = 0; i < drive.n; i++) {
    const c = car.values[i], e = drive.speedError[i];
    if (!(c >= 15) || !Number.isFinite(e)) continue;
    moving++;
    if (speedsAgree(c, drive.speed[i] * 3.6, e, car.digits ?? 0)) agreed++;
  }
  return moving >= 30 * drive.rate && agreed >= 0.9 * moving;
}

/**
 * Whose speed the readout shows at each sample: where both were read, the more accurate, by the GPS's own
 * estimate of its speed's error against carSpeedError; then changing only when the other is a fifth better, so it
 * doesn't flick back and forth near where they're even. The car's wherever the GPS doesn't keep time with it
 * (gpsKeepsTime) or doesn't agree with it there. A choice held for under 2 s is the one before's (hard braking:
 * the car's reading a moment behind). Where one was read, that one; neither, the GPS's line.
 */
function speedSourcesOf(drive) {
  let from = speedSources.get(drive);
  if (from) return from;
  const n = drive.n;
  from = new Uint8Array(n);
  const both = new Uint8Array(n);
  const car = drive.byName.Speed, digits = car?.digits ?? 0;
  const keeps = gpsKeepsTime(drive);
  let last = NO_SPEED;
  for (let i = 0; i < n; i++) {
    const c = car ? car.values[i] : NaN, g = drive.speedError?.[i] ?? NaN;
    if (Number.isFinite(c) && Number.isFinite(g)) {
      both[i] = 1;
      const e = carSpeedError(c, digits);
      if (!keeps || !speedsAgree(c, drive.speed[i] * 3.6, g, digits)) from[i] = CAR;
      else from[i] = last === GPS ? (e < 0.8 * g ? CAR : GPS) : last === CAR ? (g < 0.8 * e ? GPS : CAR) : g < e ? GPS : CAR;
      last = from[i];
    } else {
      from[i] = Number.isFinite(c) ? CAR : GPS;
      last = NO_SPEED; // the one read isn't the better: once both are again, the better of them
    }
  }
  const shortest = 2 * drive.rate;
  for (let i = 0; i < n;) {
    let j = i + 1;
    while (j < n && both[j] === both[i] && from[j] === from[i]) j++;
    if (both[i] && j - i < shortest && i > 0 && both[i - 1]) from.fill(from[i - 1], i, j);
    i = j;
  }
  speedSources.set(drive, from);
  return from;
}

/**
 * The speed the readout shows at t: the car's own or the GPS's, the more accurate where both were read
 * (`from` says which, `both` whether the other was read too).
 */
export function speedAt(drive, t) {
  const i = Math.floor(clamp(t * drive.rate, 0, drive.n - 1));
  const car = value(drive, "Speed", t);
  const both = Number.isFinite(car) && Number.isFinite(drive.speedError?.[i]);
  // Just before a reading after a gap, the car's (at's edge): the GPS's only where both were read and it's the better.
  const gps = speedSourcesOf(drive)[i] === GPS && Number.isFinite(drive.byName.Speed?.values[i]);
  if (Number.isFinite(car) && !gps) return { kmh: car, from: "car", both };
  return { kmh: at(drive, drive.speed, t) * 3.6, from: "gps", both };
}

/**
 * The drive's path as the map draws it: every `step`-th sample, at most about 4000 points,
 * as [lon, lat], with each point's sample index (`at`, for its colour). The car is placed from the
 * same samples (at), so it sits on this line at every moment.
 */
export function trackLine(drive) {
  const step = Math.max(1, Math.round(drive.n / 4000));
  const coords = [], index = [];
  for (let i = 0; i < drive.n; i += step) {
    coords.push([drive.lon[i], drive.lat[i]]);
    index.push(i);
  }
  return { coords, index, step };
}

// MARK: laps

/**
 * Where laps start and finish: the place on the drive passed most often, going the same way.
 * Returns {x, y, heading} or null if the drive never comes back past a place.
 */
export function findStartLine(drive) {
  const stride = Math.max(1, Math.round(drive.rate / 5)); // search at 5 a second
  const idx = [];
  for (let i = 0; i < drive.n; i += stride) if (drive.speed[i] > 5) idx.push(i);
  if (idx.length < 20) return null;
  let best = null;
  const candStride = Math.max(1, Math.round(idx.length / 400));
  for (let c = 0; c < idx.length; c += candStride) {
    const i = idx[c];
    const cx = drive.x[i], cy = drive.y[i], ch = drive.heading[i];
    let passes = 0, lastT = -1e9;
    for (const j of idx) {
      if (Math.abs(drive.x[j] - cx) > 12 || Math.abs(drive.y[j] - cy) > 12) continue;
      if (Math.hypot(drive.x[j] - cx, drive.y[j] - cy) > 12 || Math.abs(wrap180(drive.heading[j] - ch)) > 45) continue;
      if (drive.t[j] - lastT > 20) passes++;
      lastT = drive.t[j];
    }
    if (passes >= 2 && (!best || passes > best.passes)) best = { passes, x: cx, y: cy, heading: ch, t: drive.t[i] };
  }
  return best;
}

/**
 * Laps through `line` ({x, y, heading}): each crossing going its way, 15 m either side.
 * Returns [{n, start, end, time, distance, maxSpeed, best}] for each lap between crossings.
 */
export function lapsFor(drive, line, halfWidth = 15) {
  if (!line) return [];
  const fx = Math.sin(line.heading * DEG), fy = Math.cos(line.heading * DEG); // the way through
  const crossings = [];
  for (let i = 1; i < drive.n; i++) {
    const a = (drive.x[i - 1] - line.x) * fx + (drive.y[i - 1] - line.y) * fy;
    const b = (drive.x[i] - line.x) * fx + (drive.y[i] - line.y) * fy;
    if (!(a < 0 && b >= 0)) continue;
    const s = a / (a - b);
    const px = drive.x[i - 1] + (drive.x[i] - drive.x[i - 1]) * s - line.x;
    const py = drive.y[i - 1] + (drive.y[i] - drive.y[i - 1]) * s - line.y;
    if (Math.abs(-px * fy + py * fx) > halfWidth) continue; // along the line, beyond its end
    const t = drive.t[i - 1] + s / drive.rate;
    if (crossings.length && t - crossings.at(-1) < 10) continue;
    crossings.push(t);
  }
  const laps = [];
  for (let k = 1; k < crossings.length; k++) {
    const start = crossings[k - 1], end = crossings[k];
    const i0 = Math.round(start * drive.rate), i1 = Math.min(drive.n - 1, Math.round(end * drive.rate));
    let maxSpeed = 0;
    for (let i = i0; i <= i1; i++) maxSpeed = Math.max(maxSpeed, drive.speed[i]);
    laps.push({ n: k, start, end, time: end - start, distance: drive.dist[i1] - drive.dist[i0], maxSpeed, best: false });
  }
  // Laps much longer than the rest (a stop in the pits) aren't timed laps.
  const typical = median(laps.map((l) => l.time));
  const timed = laps.filter((l) => l.time < typical * 1.5);
  const best = timed.reduce((b, l) => (!b || l.time < b.time ? l : b), null);
  if (best) best.best = true;
  return laps;
}

/** Seconds gained (−) or lost (+) against `ref` lap at time t in `lap`, by distance along each. */
export function delta(drive, lap, ref, t) {
  if (!lap || !ref || lap === ref) return NaN;
  return deltaTo(drive, lap, drive, ref, t);
}

/**
 * the same against a lap of another drive (`refDrive`, a ghost): seconds behind (+) or ahead (−) of it, by
 * distance along each lap. NaN past the reference lap's end.
 */
export function deltaTo(drive, lap, refDrive, ref, t) {
  if (!lap || !ref) return NaN;
  const d = at(drive, drive.dist, t) - at(drive, drive.dist, lap.start);
  const refT = timeAtDistance(refDrive, ref, d);
  return Number.isFinite(refT) ? (t - lap.start) - (refT - ref.start) : NaN;
}

/** When (s in its drive) `lap` had covered `d` metres from its start; NaN beyond its end. */
function timeAtDistance(drive, lap, d) {
  const target = at(drive, drive.dist, lap.start) + d;
  let lo = Math.round(lap.start * drive.rate), hi = Math.min(drive.n - 1, Math.round(lap.end * drive.rate));
  if (target > drive.dist[hi] || d < 0) return NaN;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (drive.dist[mid] < target) lo = mid; else hi = mid; }
  const span = drive.dist[hi] - drive.dist[lo];
  return drive.t[lo] + (span > 0 ? (target - drive.dist[lo]) / span / drive.rate : 0);
}

// MARK: the ghost car

/**
 * The start/finish line (in `drive`'s metres, {x, y, heading}) in `other`'s: the same place on the ground, for another
 * drive's laps at the same track.
 */
export function lineIn(drive, line, other) {
  if (!line) return null;
  const [lat, lon] = drive.proj.ll(line.x, line.y);
  const [x, y] = other.proj.xy(lat, lon);
  return { x, y, heading: line.heading };
}

/**
 * The ghost: `ghost.lap` of `ghost.drive` (this drive or another's) driven again beside `lap` of `drive`, from the
 * same moment at the line. At t in `drive`: where the ghost is ({lat, lon, heading, pitch, roll}), the gap in seconds
 * (+: behind the ghost) and in metres (+: the ghost is ahead), or null outside `lap` or once the ghost has finished.
 */
export function ghostAt(drive, lap, ghost, t) {
  if (!lap || !ghost?.lap || t < lap.start || t > lap.end) return null;
  const g = ghost.drive ?? drive, gl = ghost.lap;
  if (g === drive && gl === lap) return null;
  const elapsed = t - lap.start;
  if (elapsed > gl.time) return null;
  const gt = gl.start + elapsed;
  const metres = (at(g, g.dist, gt) - at(g, g.dist, gl.start)) - (at(drive, drive.dist, t) - at(drive, drive.dist, lap.start));
  return {
    lat: at(g, g.lat, gt), lon: at(g, g.lon, gt), heading: headingAt(g, gt),
    pitch: g.hasMotion ? at(g, g.pitch, gt) : 0, roll: g.hasMotion ? at(g, g.roll, gt) : 0,
    seconds: deltaTo(drive, lap, g, gl, t), metres,
  };
}

/** "+0.42 s · 12 m behind the ghost", "−0.10 s · 3 m ahead". */
export function ghostText(gap) {
  if (!gap) return "";
  const s = Number.isFinite(gap.seconds) ? `${gap.seconds >= 0 ? "+" : "−"}${Math.abs(gap.seconds).toFixed(2)} s · ` : "";
  const m = Math.round(Math.abs(gap.metres));
  return m === 0 ? `${s}level with the ghost` : `${s}${m} m ${gap.metres > 0 ? "behind" : "ahead of"} the ghost`;
}

// MARK: shared links

/** A share's id, as Boostbook's server makes them (22 base64url characters): anything else isn't fetched. */
export const SHARE_ID = /^[A-Za-z0-9_-]{22}$/;
/** Where the hosted page fetches a shared drive: beside it, on the same server (docs/hoonbook.md §8). */
export const shareApi = (id) => `/api/hoonbook/shares/${encodeURIComponent(id)}`;
/** A drive shared from the app without its GPS: no map to draw, but the car, its values and the charts still play. */
export const sharedWithoutGps = (drive) => !drive.hasGps && drive.header?.shared?.gps === "off";

// MARK: exports

const xml = (s) => String(s).replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" }[c]));

/**
 * KML for Google Earth: the path on the ground, and a time-stamped track with the car's heading,
 * pitch and roll and its values, which Earth plays back with its time slider (2 points a second).
 */
export function toKml(drive, { laps = [], name } = {}) {
  const title = name || drive.header.name || "Drive";
  const step = Math.max(1, Math.round(drive.rate / 2));
  const start = drive.started ? drive.started.getTime() : Date.UTC(2000, 0, 1);
  const idx = [];
  for (let i = 0; i < drive.n; i += step) idx.push(i);
  const fields = [
    ["speed", `Speed (${shownUnit("km/h").unit})`, (i) => shownUnit("km/h").value(drive.speed[i] * 3.6), 1],
    ["height", "Height (m)", (i) => drive.alt[i], 1],
    ...(drive.hasMotion ? [["pitch", "Pitch (°)", (i) => drive.pitch[i], 1], ["roll", "Roll (°)", (i) => drive.roll[i], 1],
      ["forward_g", "Forward g", (i) => drive.longG[i], 2], ["sideways_g", "Sideways g", (i) => drive.latG[i], 2]] : []),
    // In the units the app chose, else as kept.
    ...drive.channels.map((c) => { const u = shownUnit(c.unit); return [c.name.replace(/\W+/g, "_").toLowerCase(), `${c.name}${u.unit ? ` (${u.unit})` : ""}`, (i) => u.value(c.values[i]), Math.max((c.digits ?? 1) + 1 + u.digitShift, 0)]; }),
  ];
  const coords = idx.map((i) => `${drive.lon[i].toFixed(7)},${drive.lat[i].toFixed(7)},0`).join(" ");
  const out = [];
  out.push('<?xml version="1.0" encoding="UTF-8"?>',
    '<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:gx="http://www.google.com/kml/ext/2.2">',
    `<Document><name>${xml(title)}</name>`,
    '<Style id="path"><LineStyle><color>ff2a5cff</color><width>4</width></LineStyle></Style>',
    '<Style id="car"><IconStyle><scale>1.2</scale><Icon><href>http://maps.google.com/mapfiles/kml/shapes/cabs.png</href></Icon></IconStyle><LineStyle><color>00000000</color></LineStyle></Style>',
    '<Schema id="drive">',
    ...fields.map(([id, label]) => `<gx:SimpleArrayField name="${id}" type="float"><displayName>${xml(label)}</displayName></gx:SimpleArrayField>`),
    "</Schema>",
    `<Placemark><name>${xml(title)}: path</name><styleUrl>#path</styleUrl><LineString><tessellate>1</tessellate><altitudeMode>clampToGround</altitudeMode><coordinates>${coords}</coordinates></LineString></Placemark>`,
    `<Placemark><name>${xml(title)}</name><styleUrl>#car</styleUrl><gx:Track><altitudeMode>clampToGround</altitudeMode>`);
  for (const i of idx) out.push(`<when>${new Date(start + drive.t[i] * 1000).toISOString()}</when>`);
  for (const i of idx) out.push(`<gx:coord>${drive.lon[i].toFixed(7)} ${drive.lat[i].toFixed(7)} 0</gx:coord>`);
  for (const i of idx) out.push(`<gx:angles>${drive.heading[i].toFixed(1)} ${drive.pitch[i].toFixed(1)} ${drive.roll[i].toFixed(1)}</gx:angles>`);
  out.push('<ExtendedData><SchemaData schemaUrl="#drive">');
  for (const [id, , f, d] of fields) {
    out.push(`<gx:SimpleArrayData name="${id}">`);
    for (const i of idx) { const v = f(i); out.push(`<gx:value>${Number.isFinite(v) ? v.toFixed(d) : ""}</gx:value>`); }
    out.push("</gx:SimpleArrayData>");
  }
  out.push("</SchemaData></ExtendedData></gx:Track></Placemark>");
  for (const lap of laps) {
    const i = Math.round(lap.start * drive.rate);
    out.push(`<Placemark><name>Lap ${lap.n}: ${formatTime(lap.time, true)}${lap.best ? " (best)" : ""}</name><TimeStamp><when>${new Date(start + lap.start * 1000).toISOString()}</when></TimeStamp><Point><coordinates>${drive.lon[i].toFixed(7)},${drive.lat[i].toFixed(7)},0</coordinates></Point></Placemark>`);
  }
  for (const m of drive.marks) {
    const i = Math.min(drive.n - 1, Math.round(m.t * drive.rate));
    out.push(`<Placemark><name>${xml(m.label)}</name><Point><coordinates>${drive.lon[i].toFixed(7)},${drive.lat[i].toFixed(7)},0</coordinates></Point></Placemark>`);
  }
  out.push("</Document></kml>");
  return out.join("\n");
}

/** CSV, 10 rows a second: time, position, attitude and every channel. */
export function toCsv(drive) {
  const step = Math.max(1, Math.round(drive.rate / 10));
  const cols = [
    ["time_s", (i) => drive.t[i].toFixed(2)],
    ["lat", (i) => drive.lat[i].toFixed(7)], ["lon", (i) => drive.lon[i].toFixed(7)],
    ["height_m", (i) => drive.alt[i].toFixed(1)],
    [shownUnit("km/h").unit === "mph" ? "speed_mph" : "speed_kmh", (i) => shownUnit("km/h").value(drive.speed[i] * 3.6).toFixed(1)],
    ["heading_deg", (i) => drive.heading[i].toFixed(1)], ["distance_m", (i) => drive.dist[i].toFixed(1)],
    ...(drive.hasMotion ? [["pitch_deg", (i) => drive.pitch[i].toFixed(2)], ["roll_deg", (i) => drive.roll[i].toFixed(2)],
      ["forward_g", (i) => drive.longG[i].toFixed(3)], ["sideways_g", (i) => drive.latG[i].toFixed(3)],
      ["turn_rate_dps", (i) => drive.yaw[i].toFixed(2)]] : []),
    // In the units the app chose, else as kept.
    ...drive.channels.map((c) => {
      const u = shownUnit(c.unit), d = Math.max((c.digits ?? 1) + 1 + u.digitShift, 0);
      return [`${c.name}${u.unit ? ` (${u.unit})` : ""}`, (i) => (Number.isFinite(c.values[i]) ? +u.value(c.values[i]).toFixed(d) : "")];
    }),
  ];
  // a channel name starting = + - @ (or a tab or return) would be a formula in a spreadsheet: quoted, after a '.
  const quote = (s) => {
    const cell = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
    return /[",\n']/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
  };
  const rows = [cols.map(([h]) => quote(h)).join(",")];
  for (let i = 0; i < drive.n; i += step) rows.push(cols.map(([, f]) => f(i)).join(","));
  return rows.join("\n");
}

/** "1:02:03", "2:03.4" with tenths, or "−0.42" for a delta. */
export function formatTime(seconds, tenths = false) {
  if (!Number.isFinite(seconds)) return "—";
  const sign = seconds < 0 ? "−" : "";
  const s = Math.abs(seconds);
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, sec = s % 60;
  const secText = tenths ? sec.toFixed(tenths === 2 ? 2 : 1).padStart(tenths === 2 ? 5 : 4, "0") : String(Math.floor(sec)).padStart(2, "0");
  return sign + (h ? `${h}:${String(m).padStart(2, "0")}:` : `${m}:`) + secText;
}
