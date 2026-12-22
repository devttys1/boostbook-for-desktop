// the ghost car in Drive Replay: another lap (of this drive or another drive at the same track) driven again
// beside the lap watched, with the gap in seconds and metres. Made-up laps of a made-up circle, no real place.
// node --test tests/js/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseLog, processLog, findStartLine, lapsFor, ghostAt, ghostText, lineIn, delta, at, wrap180 } from "../../bmw_service_manager/static/replay/drivelog.js";

const R = 150, LAT0 = -10, LON0 = 10, DEG = Math.PI / 180;
const KX = 111320 * Math.cos(LAT0 * DEG), KY = 110574;

/** A drive round a circle of radius R, clockwise, a fix every 0.2 s: from just before the line, at `speeds` m/s a lap. */
function circleDrive(speeds, name) {
  const lines = [JSON.stringify({ format: "boostbook-drive", version: 1, name, started: "2026-12-01T00:00:00Z", car: { model: "X1" } })];
  const lap = 2 * Math.PI * R;
  let s = -40, t = 0;
  const end = lap * speeds.length + 40;
  while (s <= end) {
    const k = Math.min(speeds.length - 1, Math.max(0, Math.floor(s / lap)));
    const v = speeds[k], th = s / R;
    const x = R * Math.sin(th), y = R * Math.cos(th) - R;
    const course = ((th / DEG) + 90 + 360) % 360;
    lines.push(JSON.stringify({ t: +t.toFixed(3), gps: [LAT0 + y / KY, LON0 + x / KX, 10, 3, 3, v, 0.3, course, 1] }));
    s += v * 0.2; t += 0.2;
  }
  return processLog(parseLog(lines.join("\n")));
}

const drive = circleDrive([20, 16, 20], "Track day");
// The line at the top of the circle, going east (the place passed most often is anywhere in the first and last 40 m).
const [lx, ly] = drive.proj.xy(LAT0, LON0);
const line = { x: lx, y: ly, heading: 90 };
const laps = lapsFor(drive, line);

test("the made-up drive has its laps", () => {
  assert.ok(findStartLine(drive), "a start/finish line found");
  assert.equal(laps.length, 3, `three laps (${laps.map((l) => l.time.toFixed(1))})`);
  assert.ok(laps[0].best || laps[2].best, "a 20 m/s lap is the best");
});

test("the ghost of the best lap drives beside the slow lap, ahead of it", () => {
  const best = laps.find((l) => l.best), slow = laps[1];
  const t = slow.start + slow.time * 0.5;
  const g = ghostAt(drive, slow, { drive, lap: best }, t);
  assert.ok(g, "a ghost mid-lap");
  // On the track: as far from the circle's centre as the car.
  const [gx, gy] = [(g.lon - LON0) * KX, (g.lat - LAT0) * KY + R];
  assert.ok(Math.abs(Math.hypot(gx, gy) - R) < 3, `the ghost on the circle (${Math.hypot(gx, gy).toFixed(1)} m)`);
  // Half way at 16 m/s against 20 m/s: the ghost is 25 % further on.
  const halfLap = Math.PI * R;
  assert.ok(Math.abs(g.metres - halfLap * 0.25) < 15, `the gap in metres (${g.metres.toFixed(1)}, about ${(halfLap * 0.25).toFixed(1)})`);
  assert.ok(g.seconds > 0 && Math.abs(g.seconds - delta(drive, slow, best, t)) < 1e-9, `the gap in seconds, as the delta (${g.seconds.toFixed(2)})`);
  assert.match(ghostText(g), /^\+\d+\.\d\d s · \d+ m behind the ghost$/);
});

test("no ghost on its own lap, outside a lap, or once the ghost has finished", () => {
  const best = laps.find((l) => l.best), slow = laps[1];
  assert.equal(ghostAt(drive, best, { drive, lap: best }, best.start + 5), null);
  assert.equal(ghostAt(drive, null, { drive, lap: best }, 1), null);
  assert.equal(ghostAt(drive, slow, { drive, lap: best }, slow.start + best.time + 1), null, "the ghost has finished");
  assert.equal(ghostAt(drive, slow, null, slow.start + 5), null);
});

test("another drive's best lap at the same track as the ghost", () => {
  const other = circleDrive([25, 25], "Another day");
  const otherLaps = lapsFor(other, lineIn(drive, line, other));
  assert.equal(otherLaps.length, 2, "the other drive's laps through this drive's line");
  const ghost = { drive: other, lap: otherLaps.find((l) => l.best) };
  const mine = laps.find((l) => l.best);
  const t = mine.start + 10;
  const g = ghostAt(drive, mine, ghost, t);
  assert.ok(g && g.metres > 30 && g.seconds > 0, `ahead of a 20 m/s lap (${g?.metres.toFixed(1)} m, ${g?.seconds.toFixed(2)} s)`);
  // Where the other drive was then.
  assert.ok(Math.abs(g.lat - at(other, other.lat, ghost.lap.start + 10)) < 1e-9);
});

test("the car faces the way it goes after laps of a clockwise circuit (wrap180 past −540°)", () => {
  assert.equal(wrap180(-720), 0);
  assert.equal(wrap180(-900), 180 - 360);
  assert.equal(wrap180(725), 5);
  const i = drive.n - 200;
  const moving = (Math.atan2(drive.x[i + 1] - drive.x[i - 1], drive.y[i + 1] - drive.y[i - 1]) / DEG + 360) % 360;
  assert.ok(Math.abs(wrap180(drive.heading[i] - moving)) < 5, `heading ${drive.heading[i].toFixed(1)} against the path's ${moving.toFixed(1)}`);
});

test("the gap's words", () => {
  assert.equal(ghostText({ seconds: -0.104, metres: -3.2 }), "−0.10 s · 3 m ahead of the ghost");
  assert.equal(ghostText({ seconds: NaN, metres: 0.2 }), "level with the ghost");
  assert.equal(ghostText(null), "");
});
