// the server side of shared drives (tools/share-server, dropped into the store's src/lib/hoonbook): what it
// takes, and keeping and deleting shares. Node strips the module's types itself (22.6+ with the flag, 23.6+ without).
// node --test tests/js/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const [major, minor] = process.versions.node.split(".").map(Number);
const LIB = new URL("../../tools/share-server/src/lib/hoonbook/shares.ts", import.meta.url);
const skip = !existsSync(LIB) ? "the server's code isn't in this copy" // the public web app's repository
  : major > 23 || (major === 23 && minor >= 6) ? false : "needs Node 23.6+ to load the server's TypeScript";
const lib = skip ? null : await import(LIB.href);

const header = (extra = {}) => ({
  format: "boostbook-drive", version: 1, name: "Pull", started: "2026-12-01T00:00:50Z", car: { model: "X1", chassis: "F48" },
  fields: { gps: ["lat", "lon"], phone: ["lat", "lon"] }, shared: { gps: "off", trimMetres: 0 }, ...extra,
});
const gz = (h, lines = []) => gzipSync(Buffer.from([JSON.stringify(h), ...lines.map((l) => JSON.stringify(l))].join("\n") + "\n"));
const carLines = [{ t: 0, channels: [{ name: "RPM", unit: "rpm" }] }, { t: 0.5, car: [3000] }];

test("a drive the app made to share is taken", { skip }, async () => {
  assert.deepEqual(await lib.checkShare(gz(header(), carLines)), { ok: true, name: "Pull", gps: "off" });
  const trimmed = header({ shared: { gps: "trimmed", trimMetres: 500 } });
  assert.equal((await lib.checkShare(gz(trimmed, [...carLines, { t: 1, gps: [0.01, 0.5, 10, 5, 5, 10, 0.5, 0, 1] }]))).ok, true);
});

test("anything else is refused, saying why", { skip }, async () => {
  const no = async (body, code) => { const r = await lib.checkShare(body); assert.equal(r.ok, false); assert.equal(r.code, code, r.message); };
  await no(Buffer.alloc(0), "empty");
  await no(Buffer.from("{}"), "malformed");
  await no(gzipSync(Buffer.from("not json\n")), "malformed");
  await no(gz({ format: "other" }), "malformed");
  const { shared, ...unshared } = header();
  await no(gz(unshared, carLines), "not-shared");
  await no(gz(header({ car: { name: "Mine", model: "X1" } }), carLines), "private");
  await no(gz(header({ source: { serial: "B1" } }), carLines), "private");
  await no(gz(header(), [...carLines, { t: 2, note: "x", vin: "WBA00000SAMPLE001" }]), "private");
  await no(gz(header(), [...carLines, { t: 1, gps: [0.01, 0.5, 10, 5, 5, 10, 0.5, 0, 1] }]), "private");
  await no(gz(header(), [...carLines, { t: 1, phone: [0.01, 0.5] }]), "private");
  await no(gz(header(), [...carLines, { t: 1, diag: "S 41" }]), "private");
  // A VIN in the last line, with no newline after it, is still seen.
  await no(gzipSync(Buffer.from(JSON.stringify(header()) + "\n" + JSON.stringify({ t: 3, vin: "WBA00000SAMPLE001" }))), "private");
  // A truncated gzip.
  const whole = gz(header(), carLines);
  await no(whole.subarray(0, whole.length - 6), "malformed");
});

test("a gzip bomb or one endless line is refused without unzipping it all", { skip }, async () => {
  // 60 MB of short lines unzips past the 50 MB limit (from a ~60 KB upload).
  const filler = Buffer.alloc(60 * 1024 * 1024, '{"t":0,"car":[1]}\n');
  const bomb = gzipSync(Buffer.concat([Buffer.from(JSON.stringify(header()) + "\n"), filler]));
  assert.ok(bomb.length < lib.MAX_SHARE_BYTES);
  const r = await lib.checkShare(bomb);
  assert.equal(r.code, "too-big", r.message);
  assert.equal(r.status, 413);
  // A 2 MB line (past the 1 MB a line may be).
  const long = gzipSync(Buffer.concat([Buffer.from(JSON.stringify(header()) + "\n"), Buffer.alloc(2 * 1024 * 1024, "x")]));
  assert.equal((await lib.checkShare(long)).code, "malformed");
  // Just under the limit is fine.
  const fine = gzipSync(Buffer.concat([Buffer.from(JSON.stringify(header()) + "\n"), Buffer.alloc(40 * 1024 * 1024, '{"t":0,"car":[1]}\n')]));
  assert.equal((await lib.checkShare(fine)).ok, true);
});

const streamOf = (chunks, { hang = false } = {}) => new ReadableStream({
  async pull(c) {
    if (chunks.length) return c.enqueue(chunks.shift());
    if (hang) return new Promise(() => {}); // a sender that stops sending
    c.close();
  },
});

test("the upload is read with a running cap and a time limit, whatever Content-Length says", { skip }, async () => {
  const mb = new Uint8Array(1024 * 1024);
  let r = await lib.readCapped(streamOf([mb, mb, mb]), 4 * 1024 * 1024, 5000);
  assert.equal(r.ok, true);
  assert.equal(r.body.length, 3 * 1024 * 1024);
  // No Content-Length and 21 MB: refused once past the cap, the rest not read.
  let pulled = 0;
  const endless = new ReadableStream({ pull(c) { pulled++; c.enqueue(mb); } });
  r = await lib.readCapped(endless, lib.MAX_SHARE_BYTES, 5000);
  assert.equal(r.ok, false);
  assert.equal(r.status, 413);
  assert.ok(pulled <= 22, `read ${pulled} MB`);
  // A sender that stalls: 408 after the time limit.
  const t0 = Date.now();
  r = await lib.readCapped(streamOf([mb], { hang: true }), lib.MAX_SHARE_BYTES, 200);
  assert.equal(r.status, 408);
  assert.ok(Date.now() - t0 < 2000);
  assert.deepEqual(await lib.readCapped(null), { ok: true, body: Buffer.alloc(0) });
  assert.equal(lib.MAX_UNZIPPED, 50 * 1024 * 1024);
});

test("shares kept, read and deleted by the token that made them", { skip }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "shares-"));
  try {
    const a = lib.newShareId(), b = lib.newShareId();
    assert.ok(lib.SHARE_ID.test(a) && a !== b);
    const body = gz(header(), carLines);
    await lib.saveShare({ id: a, tokenHash: "t1", at: "", name: "A", gps: "off", bytes: body.length }, body, dir);
    await lib.saveShare({ id: b, tokenHash: "t2", at: "", name: "B", gps: "off", bytes: body.length }, body, dir);
    assert.deepEqual(await lib.readShare(a, dir), body);
    assert.equal(await lib.readShare("../index.jsonl", dir), null);
    assert.equal(await lib.readShare(lib.newShareId(), dir), null);
    assert.deepEqual(await lib.sharesOf("t1", dir), [a]);
    assert.equal(await lib.deleteShares("t2", a, dir), 0, "another install's share stays");
    assert.equal(await lib.deleteShares("t1", a, dir), 1);
    assert.equal(await lib.readShare(a, dir), null);
    assert.deepEqual(await lib.readShare(b, dir), body);
    assert.equal(await lib.deleteShares("t2", undefined, dir), 1);
    assert.deepEqual(await lib.readIndex(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
