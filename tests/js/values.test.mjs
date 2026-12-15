// Drive Replay's Values tab: the drive file's text is escaped, as the chips and the picker do.
// node --test tests/js/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseLog, processLog, valuesHtml, esc } from "../../bmw_service_manager/static/replay/drivelog.js";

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

test("the Values tab escapes a channel's name, unit, group and states from the file", () => {
  const bad = "<img src=x onerror=alert(1)>";
  const d = processLog(longDrive(60, { name: bad, unit: bad, group: bad }));
  const html = valuesHtml(d, 30);
  assert.ok(!html.includes("<img"), html);
  assert.ok(html.includes(esc(bad)), html);
  // A state's word from the file.
  const s = processLog(longDrive(60, { name: "Lamp", states: [bad, bad, bad] }));
  const sh = valuesHtml(s, 30);
  assert.ok(!sh.includes("<img"), sh);
  assert.ok(sh.includes(`<td class="v">${esc(bad)}</td>`), sh);
  // A count's labels from the file.
  const c = processLog(longDrive(60, { name: "Gear", kind: "count", labels: [bad, bad, bad] }));
  assert.ok(!valuesHtml(c, 30).includes("<img"));
});

test("esc covers the five characters", () => {
  assert.equal(esc(`<a href="x" title='y'>&</a>`), "&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;");
});
