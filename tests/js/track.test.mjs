// Drive Replay: the car on the drawn line. The map draws the path from trackLine's points and
// places the car with `at` from the same samples; over a whole drive the car never leaves that
// line. node --test tests/js/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { missing, fixtureText } from "./fixtures.mjs";
import { parseLog, processLog, trackLine, at } from "../../bmw_service_manager/static/replay/drivelog.js";

// 2 min of the 28 Nov drive (iPhone GPS + the car over ENET) the ticket's screenshot is from
// (tests/fixtures/README.md).
const FIXTURE = new URL("../fixtures/drive-x1-phone-chase-132.bblog.gz", import.meta.url);
const skip = missing(FIXTURE);
const drive = skip ? null : processLog(parseLog(fixtureText(FIXTURE)));

/** How far (m) a point is from the line's segments k0..k1. */
function offLine(pts, p, k0, k1) {
  let best = Infinity;
  for (let k = Math.max(0, k0); k < Math.min(pts.length - 1, k1); k++) {
    const [ax, ay] = pts[k], [bx, by] = pts[k + 1];
    const dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy;
    const s = len ? Math.min(1, Math.max(0, ((p[0] - ax) * dx + (p[1] - ay) * dy) / len)) : 0;
    best = Math.min(best, Math.hypot(ax + s * dx - p[0], ay + s * dy - p[1]));
  }
  return best;
}

test("the car is on the drawn line at every moment of the drive", { skip }, () => {
  assert.ok(drive.hasGps && drive.duration > 100, `a drive to follow (${drive.duration} s)`);
  const { coords, index, step } = trackLine(drive);
  assert.ok(coords.length > 100 && coords.length <= 4001, `${coords.length} points`);
  assert.deepEqual(coords[5], [drive.lon[index[5]], drive.lat[index[5]]], "the line's points are the drive's samples");
  const pts = coords.map(([lon, lat]) => drive.proj.xy(lat, lon));
  let worst = 0, when = 0, moved = 0;
  // Every frame at 25 fps, from the first moment to the last.
  for (let t = 0; t <= drive.duration; t += 0.04) {
    const p = drive.proj.xy(at(drive, drive.lat, t), at(drive, drive.lon, t));
    const k = Math.floor((t * drive.rate) / step);
    // Near its own place on the line (not a crossing of the path elsewhere).
    const off = offLine(pts, p, k - 2, k + 3);
    if (off > worst) { worst = off; when = t; }
    moved = Math.max(moved, at(drive, drive.dist, t));
  }
  assert.ok(moved > 1500, `it drove ${Math.round(moved)} m`);
  assert.ok(worst < 1.5, `the car is ${worst.toFixed(2)} m off the line at ${when.toFixed(2)} s`);
});

test("on a long drive the line thins its points, and the car still sits on it", { skip }, () => {
  // The whole drive was 26 min at 25 samples a second: 40 000 samples, every 10th drawn. Thin
  // this one the same way (as if it had 10 times the samples) and check again.
  const step = 10;
  const pts = [];
  for (let i = 0; i < drive.n; i += step) pts.push(drive.proj.xy(drive.lat[i], drive.lon[i]));
  let worst = 0;
  for (let t = 0; t <= drive.duration; t += 0.04) {
    const p = drive.proj.xy(at(drive, drive.lat, t), at(drive, drive.lon, t));
    const k = Math.floor((t * drive.rate) / step);
    worst = Math.max(worst, offLine(pts, p, k - 2, k + 3));
  }
  // Chords of 0.4 s at 90 km/h on the drive's curves: well under a lane.
  assert.ok(worst < 1.5, `${worst.toFixed(2)} m`);
});
