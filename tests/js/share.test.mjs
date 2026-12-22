// a drive shared from the app as a link opens in the hosted Drive Replay (/replay/?share=<id>). A drive shared
// without its GPS plays with no map. node --test tests/js/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseLog, processLog, SHARE_ID, shareApi, sharedWithoutGps } from "../../bmw_service_manager/static/replay/drivelog.js";

/** A made-up drive of 60 s: the car's RPM and speed, the iPhone's motion; GPS fixes only when `gps`. */
function log({ shared, gps = false } = {}) {
  const lines = [JSON.stringify({ format: "boostbook-drive", version: 1, name: "Shared", started: "2026-12-01T00:00:00Z", car: { model: "X1" }, ...(shared ? { shared } : {}) })];
  lines.push(JSON.stringify({ t: 0, channels: [{ name: "RPM", unit: "rpm" }, { name: "Speed", unit: "km/h" }] }));
  for (let s = 0; s < 60; s++) {
    lines.push(JSON.stringify({ t: s + 0.5, car: [2000 + s * 50, s * 2] }));
    lines.push(JSON.stringify({ t: s, m: [0, 0, -1, 0, 0, 0, 0, 0, 0] }));
    if (gps) lines.push(JSON.stringify({ t: s, gps: [s * 1e-4, 0.5, 10, 5, 5, 10, 0.5, 0, 1] }));
  }
  return lines.join("\n");
}

test("only the server's own share ids are fetched, from beside the page", () => {
  assert.ok(SHARE_ID.test("abcdefghijABCDEFGHIJ_-"));
  for (const bad of ["", "short", "../../etc/passwd/xxxxxxxx", "abcdefghijABCDEFGHIJ_-x", "abcdefghij ABCDEFGHIJ_"]) assert.ok(!SHARE_ID.test(bad), bad);
  assert.equal(shareApi("abcdefghijABCDEFGHIJ_-"), "/api/hoonbook/shares/abcdefghijABCDEFGHIJ_-");
});

test("a drive shared without GPS plays: its values, no map", () => {
  const d = processLog(parseLog(log({ shared: { gps: "off" } })));
  assert.equal(d.hasGps, false);
  assert.ok(sharedWithoutGps(d));
  assert.deepEqual(d.channels.map((c) => c.name), ["RPM", "Speed"]);
  assert.ok(d.duration >= 59);
});

test("a drive of the owner's own without GPS still isn't one to play", () => {
  assert.ok(!sharedWithoutGps(processLog(parseLog(log()))));
  assert.ok(!sharedWithoutGps(processLog(parseLog(log({ shared: { gps: "trimmed" }, gps: true })))));
});
