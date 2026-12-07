// the logger's accelerometer low-passed at 5 Hz before Drive Replay draws it (Forward g, Sideways g,
// the G-G plot, pitch and roll). The same filter as the app's AccelLowPass (ios-app LowPass.swift).
// node --test tests/js/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { butterworth2, forwardPass, zeroPhase, lowPassAcc, parseLog, processLog } from "../../bmw_service_manager/static/replay/drivelog.js";

const close = (a, b, tol, what) => assert.ok(Math.abs(a - b) < tol, `${what}: ${a} against ${b}`);

test("the filter is scipy's butter(2, 5 / 50): the same coefficients as the app's", () => {
  const f = butterworth2(5, 100);
  close(f.b0, 0.02008337, 1e-8, "b0");
  close(f.b1, 0.04016673, 1e-8, "b1");
  close(f.b2, 0.02008337, 1e-8, "b2");
  close(f.a1, -1.56101808, 1e-8, "a1");
  close(f.a2, 0.64135154, 1e-8, "a2");
});

test("a 1 g step with the engine's 28.7 Hz at 0.1 g: the hum goes, the step stays quick", () => {
  const rate = 100, stepAt = 3;
  const t = Array.from({ length: 6 * rate }, (_, i) => i / rate);
  const x = t.map((s) => (s >= stepAt ? 1 : 0) + 0.1 * Math.sin(2 * Math.PI * 28.7 * s));
  const f = butterworth2(5, rate);
  for (const [name, y] of [["zero phase", zeroPhase(f, x, 60)], ["forwards only (live)", forwardPass(f, x)]]) {
    let hum = 0;
    for (let i = 0; i < t.length; i++) {
      // Away from the step and the run's last 0.2 s (an end has no "after" to average with).
      if ((t[i] > 1 && t[i] < 2.5) || (t[i] > 4.5 && t[i] < 5.8)) hum = Math.max(hum, Math.abs(y[i] - (t[i] >= stepAt ? 1 : 0)));
    }
    assert.ok(hum < 0.005, `${name}: the 28.7 Hz left is ${(hum * 1000).toFixed(2)} mg`);
    const reached = t.find((s, i) => s >= stepAt - 0.5 && y[i] >= 0.9);
    assert.ok(reached !== undefined && reached - stepAt <= 0.15, `${name}: 90 % at ${(reached - stepAt).toFixed(2)} s after the step`);
  }
});

test("a gap isn't filtered across, and the rows keep their times", () => {
  const acc = [];
  for (let i = 0; i < 300; i++) acc.push([i / 100, 0, -1, 0]);
  for (let i = 0; i < 300; i++) acc.push([5 + i / 100, 0.5, -1, 0]);
  const out = lowPassAcc(acc);
  assert.equal(out.length, acc.length);
  assert.deepEqual(out.map((a) => a[0]), acc.map((a) => a[0]));
  close(out[299][1], 0, 1e-9, "the end of the first run doesn't feel the second");
  close(out[300][1], 0.5, 1e-9, "the second starts at its own level");
  assert.equal(acc[300][1], 0.5, "the raw rows are left as they were");
});

/** A logger log: the X1's mount (up along -y, forward along -z, so left is +x), 100 readings a second. */
function loggerLog(seconds, lateral) {
  const lines = [JSON.stringify({ format: "boostbook-drive", version: 1, accel: "car", simulated: false, mount: { preset: "upright" } })];
  for (let i = 0; i < seconds * 100; i++) {
    const t = i / 100;
    lines.push(JSON.stringify({ t: +t.toFixed(3), acc: [+lateral(t).toFixed(4), -1, 0] }));
  }
  lines.push(JSON.stringify({ t: seconds, end: { axes: "logger", learnt: true, from: "GPS", up: [0, -1, 0], forward: [0, 0, -1] } }));
  return lines.join("\n");
}

test("Sideways g at idle: the B47's hum and a 12 Hz shake don't show", () => {
  const hum = (t) => 0.1 * Math.sin(2 * Math.PI * 28.7 * t) + 0.05 * Math.sin(2 * Math.PI * 12 * t + 1);
  const d = processLog(parseLog(loggerLog(60, hum)));
  assert.equal(d.motionFrom, "logger");
  let most = 0;
  for (let i = 0; i < d.n; i++) if (d.t[i] > 2 && d.t[i] < 58) most = Math.max(most, Math.abs(d.latG[i]));
  assert.ok(most < 0.003, `sideways g at idle within ${(most * 1000).toFixed(1)} mg of 0`);
});

test("a bend at 0.3 g is still 0.3 g, on time", () => {
  const bend = (t) => (t >= 30 && t < 40 ? 0.3 : 0) + 0.1 * Math.sin(2 * Math.PI * 28.7 * t);
  const d = processLog(parseLog(loggerLog(60, bend)));
  // Gravity here is the drive's mean (no speed to say when it stood still), so against the straight before it.
  const straight = d.latG[Math.round(20 * d.rate)];
  const at = (s) => d.latG[Math.round(s * d.rate)] - straight;
  for (const s of [31, 35, 39]) close(at(s), 0.3, 0.01, `sideways g at ${s} s`);
  close(at(30.2), 0.3, 0.03, "a fifth of a second into it");
  close(at(29.6), 0, 0.01, "not before it");
});
