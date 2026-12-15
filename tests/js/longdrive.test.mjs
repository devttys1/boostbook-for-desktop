// Drives over about 83 minutes wouldn't open in Drive Replay or the overlay: Math.min(...samples)
// passes the engine's limit on a call's arguments (25 samples a second: ~125,000 at 83 minutes).
// node --test tests/js/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { parseLog, processLog, extent, valuesHtml } from "../../bmw_service_manager/static/replay/drivelog.js";
import { driveSpeed } from "../../bmw_service_manager/static/overlay/sync.js";

const FIELDS = { gps: ["lat", "lon", "alt", "hacc", "vacc", "speed", "sacc", "course", "cacc"] };

/** A logger drive of `seconds`: a fix a second (heading north at 15 m/s, height 850-900 m), Boost every 5 s. */
function longDrive(seconds, channel = { name: "Boost", unit: "bar" }) {
  const lines = [JSON.stringify({ format: "boostbook-drive", version: 1, accel: "car", fields: FIELDS }),
    JSON.stringify({ t: 0, channels: [channel] })];
  for (let t = 0; t <= seconds; t++) {
    lines.push(JSON.stringify({ t, gps: [-33.44 + t * 15 / 111195, 149.55, 850 + 50 * Math.sin(t / 600), 3, 4, 15, 0.5, 0, 3] }));
    if (t % 5 === 0) lines.push(JSON.stringify({ t, car: [1 + (t % 60) / 60] }));
  }
  return parseLog(lines.join("\n"));
}

for (const [label, hours] of [["3-hour", 3], ["10-hour", 10]]) {
  test(`a ${label} drive opens in Drive Replay and the overlay`, () => {
    const d = processLog(longDrive(hours * 3600));
    assert.ok(d.duration >= hours * 3600 - 1, `${d.duration} s`);
    assert.ok(d.n > 125000, `${d.n} samples: past the old limit`);
    const height = d.byName.Height;
    assert.ok(height.min <= 800 && height.max >= 900, `${height.min}-${height.max}`);
    const { min, max } = extent(d.alt);
    assert.ok(min > 790 && max < 910, `${min}-${max}`);
    // The overlay's sync chart: the drive's speed every 0.1 s, its top.
    const ds = driveSpeed(d);
    assert.ok(ds.length > hours * 36000 - 10, `${ds.length}`);
    assert.ok(Math.abs(extent(ds).max - 15) < 0.5, `${extent(ds).max}`);
    assert.match(valuesHtml(d, d.duration - 1), /Boost/);
  });
}

test("extent skips what isn't a number, and is Infinity/-Infinity of nothing", () => {
  assert.deepEqual(extent([3, NaN, -2, Infinity, 7]), { min: -2, max: 7 });
  assert.deepEqual(extent(new Float32Array([NaN])), { min: Infinity, max: -Infinity });
  assert.deepEqual(extent(new Float64Array(200000).fill(4)), { min: 4, max: 4 });
});

test("no replay or overlay file spreads a drive's samples into Math.min / Math.max", () => {
  const dirs = ["replay", "overlay"].map((d) => new URL(`../../bmw_service_manager/static/${d}/`, import.meta.url));
  const found = [];
  for (const dir of dirs) {
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".js"))) {
      readFileSync(new URL(f, dir), "utf8").split("\n").forEach((text, i) => {
        if (/^\s*\*/.test(text)) return; // a doc comment
        const line = text.replace(/\/\/.*$/, "");
        // The one allowed: two buttons' edges (replay.js, the map's credits).
        if (/Math\.(min|max)\([^)]*\.\.\./.test(line) && !/Math\.max\(\.\.\.left\)/.test(line)) found.push(`${f}:${i + 1}`);
      });
    }
  }
  assert.deepEqual(found, []);
});
