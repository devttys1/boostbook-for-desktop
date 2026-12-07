// Drive Replay with a logger session's iPhone beside the logger: the iPhone's own fixes ("phone" lines and
// fixes marked phone) as a second track, and its motion ("pm" lines, as an iPhone drive's "m") as channels of its
// own and a source for the 3D car and the instruments. node --test tests/js/*.test.mjs
//
// The logger drive is loggeraccel's fixture (the X1's 25 Nov drive, 4 min); its iPhone is made up from the
// logger's own motion, in an iPhone held upright facing the driver (car forward = the phone's -z, up = +y).
import { test } from "node:test";
import assert from "node:assert/strict";
import { missing, fixtureText } from "./fixtures.mjs";
import { parseLog, processLog, sourceTracks } from "../../bmw_service_manager/static/replay/drivelog.js";

const FIXTURE = new URL("../fixtures/logger-drive-x1-0854.bblog.gz", import.meta.url);
const skip = missing(FIXTURE);
const x1 = fixtureText(FIXTURE);
const base = skip ? null : processLog(parseLog(x1));
const G = 9.80665;

/** The fixture with the iPhone's motion at 25 a second and its fixes once a second, 3 m north of the logger's. */
function withPhone() {
  const rows = [];
  for (let i = 0; i < base.n; i += base.rate / 25) {
    const t = base.t[i], lg = base.longG[i], ag = base.latG[i], yaw = base.yaw[i] * Math.PI / 180;
    // gravity (−up), acceleration (forward·lg + left·ag; left = up × forward = −x), rotation (up·yaw)
    rows.push(JSON.stringify({ t: +t.toFixed(3), pm: [0, -1, 0, -ag, 0, -lg, 0, yaw, 0].map((v) => +v.toFixed(4)) }));
  }
  for (let i = 0; i < base.n; i += base.rate) {
    rows.push(JSON.stringify({ t: +base.t[i].toFixed(3), phone: [base.lat[i] + 3 / 110574, base.lon[i], 30, 5, 4, base.speed[i], 0.5, base.heading[i], 3] }));
  }
  return x1.trimEnd() + "\n" + rows.join("\n") + "\n";
}

function corr(a, b) {
  let n = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    n++; sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y;
  }
  return (n * sxy - sx * sy) / Math.sqrt((n * sxx - sx * sx) * (n * syy - sy * sy));
}

test("a logger session's iPhone lines are read", { skip }, () => {
  const raw = parseLog(withPhone());
  assert.ok(raw.phoneMotion.length > 5000, `${raw.phoneMotion.length} iPhone motion readings`);
  assert.ok(raw.phoneGps.length > 200, `${raw.phoneGps.length} iPhone fixes of its own`);
  assert.equal(raw.motion.length, 0, "not taken as an iPhone drive's motion");
  assert.equal(parseLog(x1).phoneMotion.length, 0, "a session without: none");
});

test("the iPhone's motion as channels of its own, and a source the car can take", { skip }, () => {
  const d = processLog(parseLog(withPhone()));
  assert.equal(d.motionFrom, "logger", "the drive's own motion stays the logger's");
  for (const name of ["iPhone pitch", "iPhone roll", "iPhone forward g", "iPhone sideways g", "iPhone turn rate"]) {
    assert.equal(d.byName[name]?.group, "iPhone", name);
  }
  assert.equal(d.phoneMount.forwardFrom, "drive", "the iPhone's forward learnt from the drive");
  const r = corr(d.byName["iPhone forward g"].values, d.byName["Forward g"].values);
  assert.ok(r > 0.95, `the iPhone's forward g follows the logger's: r = ${r.toFixed(3)}`);
  assert.ok(d.motionSources?.logger && d.motionSources?.phone, "both sources for the toggle");
  assert.equal(d.motionSources.logger.longG, d.longG, "the logger's by default");
  Object.assign(d, d.motionSources.phone);
  assert.equal(d.longG, d.motionSources.phone.longG, "the toggle swaps in the iPhone's");
  assert.equal(processLog(parseLog(x1)).motionSources, null, "a session without the iPhone's motion: no toggle");
});

test("the two tracks, each as its source drew it", { skip }, () => {
  const raw = parseLog(withPhone());
  const tracks = sourceTracks(raw);
  assert.ok(tracks.logger.length > 500 && tracks.phone.length > 200, `${tracks.logger.length} and ${tracks.phone.length} points`);
  const lt = raw.gps.filter((g) => g[10] !== "phone").map((g) => g[0]);
  assert.ok(tracks.logger.length <= (lt.at(-1) - lt[0]) * 5 + 1, "the logger's thinned to 5 a second");
  assert.equal(tracks.phone[0].length, 2, "[lon, lat]");
  assert.equal(sourceTracks(parseLog(x1)), null, "only one source: no second track");
  assert.ok(processLog(raw).tracks, "the drive carries them for the map");
});
