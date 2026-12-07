// SPDX-License-Identifier: Apache-2.0
// Exercise the real fetch, parser, batch store and locks without listening sockets.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { afterEach, test, type TestContext } from "node:test";
import * as anchor from "../anchor.js";
import * as ots from "../ots.js";
import { takeLock, releaseLock } from "../ownedlock.js";
import { freshHome, neverAsk } from "./helper.js";

let A = "http://127.0.0.1:18081", B = "http://127.0.0.1:18082", sequence = 0;
const homes: string[] = [];
afterEach(() => { for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true }); });
function setup() {
  A = `http://127.0.0.1:${18081 + 2 * ++sequence}`;
  B = `http://127.0.0.1:${18082 + 2 * sequence}`;
  delete process.env.TIRESIAS_PRIVATE;
  delete process.env.TIRESIAS_PROFILE;
  process.env.TIRESIAS_ALLOW_PRIVATE = "1";
  const home = freshHome(); homes.push(home); neverAsk(home);
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ anchoring: "on", anchor_calendars: [A, B] }));
  fs.mkdirSync(path.join(home, "anchors"));
  return home;
}
const claim = (msg: Buffer, height = 1) => {
  const s = ots.newStamp(msg); s.atts.push(ots.bitcoinAtt(height)); return ots.serialize(s);
};
const pending = (msg: Buffer, uri: string) => {
  const s = ots.newStamp(msg); s.atts.push(ots.pendingAtt(uri)); return ots.serialize(s);
};
function put(home: string, layout: (s: ots.Stamp) => void, extra: Record<string, unknown> = {}) {
  const root = anchor.fold(Buffer.alloc(32, 1), Buffer.alloc(32), []);
  const s = ots.newStamp(root); layout(s);
  const batch = { v: 1, id: root.toString("hex"), profile: "default", created_at: new Date().toISOString(),
    leaves: [{ fp: "01".repeat(32), salt: "00".repeat(32), kind: "receipt", day: null }], calendars: [],
    ots: ots.serialize(s).toString("base64"), status: "pending", bitcoin: [], upgraded_at: null, ...extra };
  const file = path.join(home, "anchors", batch.id + ".json");
  fs.writeFileSync(file, JSON.stringify(batch), { mode: 0o600 });
  return { file, root, batch, read: () => JSON.parse(fs.readFileSync(file, "utf8")) };
}
type Reply = { raw: Buffer; status?: number; headers?: http.IncomingHttpHeaders };
function transport(t: TestContext, reply: (uri: string, msg: Buffer) => Reply | Promise<Reply>) {
  const hits: { uri: string; message_hex: string }[] = [];
  t.mock.method(http, "request", ((opts: http.RequestOptions, callback: (res: http.IncomingMessage) => void) => {
    const uri = `http://${opts.hostname}:${opts.port}`;
    const message_hex = String(opts.path).split("/").at(-1)!;
    hits.push({ uri, message_hex });
    const req = new Writable({ write(_chunk, _encoding, done) { done(); } });
    req.once("finish", () => {
      void Promise.resolve().then(() => reply(uri, Buffer.from(message_hex, "hex"))).then(r => {
        callback(Object.assign(Readable.from([r.raw]), { statusCode: r.status ?? 200,
          headers: { "content-type": "application/vnd.opentimestamps.v1", ...r.headers } }) as http.IncomingMessage);
      }).catch(e => req.emit("error", e));
    });
    return req;
  }) as typeof http.request);
  return hits;
}
const pair = (uri: string, msg: Buffer) => ({ uri, message_hex: msg.toString("hex") });

test("P.3 a: A's invented descendant Bitcoin claim cannot silence root calendar B", async t => {
  const home = setup();
  const b = put(home, s => {
    s.atts.push(ots.pendingAtt(B));
    const a = ots.chain(s, [{ tag: ots.APPEND, arg: Buffer.from("A") }]);
    a.atts.push(ots.pendingAtt(A));
    ots.chain(a, [{ tag: ots.SHA256 }]).atts.push(ots.bitcoinAtt(1));
  }, { status: "complete", bitcoin: [1] });
  const hits = transport(t, (uri, msg) => ({ raw: uri === A ? claim(msg) : pending(msg, uri) }));
  await anchor.upgrade();
  assert.equal(hits.filter(h => h.uri === B).length, 1);
  assert.equal(b.read().calendar_answers.length, 1);
  assert.equal(b.read().calendar_answers[0].uri, A);
});

test("P.3 b/e/f: N.5 same-node reply records an answer with unchanged proof and is asked only once", async t => {
  const home = setup();
  const b = put(home, s => s.atts.push(ots.pendingAtt(A), ots.bitcoinAtt(1)), { status: "complete", bitcoin: [1] });
  const hits = transport(t, (_uri, msg) => ({ raw: claim(msg) }));
  await anchor.upgrade();
  assert.equal(b.read().ots, b.batch.ots);
  assert.deepEqual(b.read().calendar_answers, [pair(A, b.root)]);
  assert.equal(b.read().v, 1);
  const saved = fs.readFileSync(b.file, "utf8");
  await anchor.upgrade();
  assert.equal(hits.length, 1);
  assert.equal(fs.readFileSync(b.file, "utf8"), saved);
});

test("P.3 c: a legacy eligible batch is asked despite descendant Bitcoin, and the 14-day cutoff stays", async t => {
  const home = setup();
  const b = put(home, s => {
    s.atts.push(ots.pendingAtt(A)); ots.chain(s, [{ tag: ots.SHA256 }]).atts.push(ots.bitcoinAtt(1));
  }, { status: "complete", bitcoin: [1] });
  const hits = transport(t, (_uri, msg) => ({ raw: claim(msg) }));
  await anchor.upgrade(); assert.equal(hits.length, 1);
  const old = { ...b.batch, created_at: new Date(Date.now() - 14 * 86_400_000).toISOString() };
  fs.writeFileSync(b.file, JSON.stringify(old));
  await anchor.upgrade(); assert.equal(hits.length, 1);
  // As before, a batch with no Bitcoin claim keeps retrying beyond the window.
  fs.writeFileSync(b.file, JSON.stringify({ ...old, status: "pending", bitcoin: [], ots: pending(b.root, A).toString("base64") }));
  await anchor.upgrade(); assert.equal(hits.length, 2);
});

const invalid: [string, unknown][] = [
  ["not a list", {}], ["null", null], ["bad pair", [null]], ["array pair", [[]]],
  ["missing message", [{ uri: A }]], ["bad URI", [{ uri: "https://bad.example/?x", message_hex: "00" }]],
  ["long URI", [{ uri: "a".repeat(1001), message_hex: "00" }]],
  ["odd hex", [{ uri: A, message_hex: "0" }]], ["uppercase hex", [{ uri: A, message_hex: "AA" }]],
  ["non hex", [{ uri: A, message_hex: "gg" }]], ["empty message", [{ uri: A, message_hex: "" }]],
  ["long message", [{ uri: A, message_hex: "00".repeat(4097) }]],
  ["too many pairs", Array.from({ length: 257 }, (_, i) => ({ uri: A, message_hex: i.toString(16).padStart(4, "0") }))],
  ["duplicate pair", [{ uri: A, message_hex: "00" }, { uri: A, message_hex: "00" }]],
];
for (const [name, value] of invalid) test(`P.3 d: shape check refuses ${name}`, async t => {
  const home = setup();
  const b = put(home, s => s.atts.push(ots.pendingAtt(A)), { calendar_answers: value });
  const hits = transport(t, (_uri, msg) => ({ raw: claim(msg) }));
  const before = fs.readFileSync(b.file, "utf8");
  assert.equal((await anchor.status()).total_batches, 0);
  await anchor.upgrade(); assert.equal(hits.length, 0);
  assert.equal(fs.readFileSync(b.file, "utf8"), before);
});

test("P.3 f/g: cursor counts stored pairs, skips only the matching URI and message, then wraps", async t => {
  const home = setup(); let aMessage!: Buffer;
  const b = put(home, s => {
    for (let i = 1; i <= 3; i++) {
      const n = ots.chain(s, [{ tag: ots.APPEND, arg: Buffer.from([i]) }]);
      n.atts.push(ots.pendingAtt(A)); if (i === 3) aMessage = n.msg;
    }
    s.atts.push(ots.pendingAtt(B));
  });
  fs.writeFileSync(b.file, JSON.stringify({ ...b.batch, calendar_answers: [pair(A, aMessage)] }));
  const entries = ots.attestations(ots.parse(b.root, Buffer.from(b.batch.ots, "base64"))).filter(p => p.att.kind === "pending");
  const hits = transport(t, (uri, msg) => ({ raw: uri === A ? claim(msg) : pending(msg, uri) }));
  const first = (await anchor.upgrade({ upgradeRequests: 1 })).upgrade;
  assert.equal(first.requests_not_asked, 2);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, "anchors", "continuation"), "utf8")).upgrade.att, 2);
  await anchor.upgrade({ upgradeRequests: 1 });
  await anchor.upgrade({ upgradeRequests: 1 });
  assert.deepEqual(hits, entries.filter(p => !p.msg.equals(aMessage)).map(p => pair(p.att.kind === "pending" ? p.att.uri : "", p.msg)));
  await anchor.upgrade();
  assert.equal(hits.filter(h => h.uri === A).length, 2);
  assert.equal(hits.filter(h => h.uri === B).length, 2);
  assert.equal(b.read().calendar_answers.length, 3);
});

for (const unchanged of [false, true]) test(`P.3 g: concurrent upgrades union answers under the lock with ${unchanged ? "unchanged" : "changed"} proof bytes`, { timeout: 10_000 }, async t => {
  const home = setup();
  const b = put(home, s => s.atts.push(ots.pendingAtt(A), ots.pendingAtt(B), ...(unchanged ? [ots.bitcoinAtt(1)] : [])),
    unchanged ? { status: "complete", bitcoin: [1] } : {});
  let arrive!: () => void, release!: () => void;
  const arrived = new Promise<void>(resolve => { arrive = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  let first = true;
  transport(t, async (uri, msg) => {
    if (first) { first = false; arrive(); await held; return { raw: claim(msg, 1) }; }
    return { raw: uri === A ? pending(msg, A) : claim(msg, unchanged ? 1 : 2) };
  });
  const rename = fs.renameSync; let writes = 0;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === b.file) { writes++; assert.ok(fs.existsSync(b.file + ".lock")); }
    rename(from, to);
  });
  const slow = anchor.upgrade({ upgradeRequests: 1 });
  try { await arrived; await anchor.upgrade(); } finally { release(); }
  await slow;
  assert.equal(writes, 2);
  assert.deepEqual(b.read().calendar_answers.map((p: { uri: string }) => p.uri).sort(), [A, B]);
  assert.deepEqual(b.read().bitcoin, unchanged ? [1] : [1, 2]);
  if (unchanged) assert.equal(b.read().ots, b.batch.ots);
  assert.equal(fs.existsSync(b.file + ".lock"), false);
});

test("P.3 g: a held lock refuses a metadata-only save and the next run asks again", async t => {
  const home = setup();
  const b = put(home, s => s.atts.push(ots.pendingAtt(A), ots.bitcoinAtt(1)), { status: "complete", bitcoin: [1] });
  const hits = transport(t, (_uri, msg) => ({ raw: claim(msg) }));
  const token = takeLock(b.file, 0)!; assert.ok(token);
  try {
    const r = (await anchor.upgrade()).upgrade;
    assert.deepEqual(r.locked_batches, [path.basename(b.file)]);
    assert.equal(b.read().calendar_answers, undefined);
  } finally { releaseLock(b.file, token); }
  await anchor.upgrade(); await anchor.upgrade();
  assert.equal(hits.length, 2);
  assert.deepEqual(b.read().calendar_answers, [pair(A, b.root)]);
});

test("P.3 h: a non-Bitcoin reply remains pending and is never recorded, even beside another claim", async t => {
  const home = setup();
  const b = put(home, s => s.atts.push(ots.pendingAtt(A), ots.bitcoinAtt(1)), { status: "complete", bitcoin: [1] });
  const hits = transport(t, (uri, msg) => {
    const s = ots.newStamp(msg);
    s.atts.push(ots.pendingAtt(uri), { tag: Buffer.alloc(8, 2), payload: Buffer.from("opaque") });
    return { raw: ots.serialize(s) };
  });
  await anchor.upgrade(); await anchor.upgrade();
  assert.equal(hits.length, 2); assert.equal(b.read().calendar_answers, undefined);
  assert.notEqual(b.read().ots, b.batch.ots, "a valid non-Bitcoin addition is still merged");
});

for (const status of [201, 404, 503]) test(`P.3: HTTP ${status} never records a Bitcoin-bearing body`, async t => {
  const home = setup(); const b = put(home, s => s.atts.push(ots.pendingAtt(A)));
  const hits = transport(t, (_uri, msg) => ({ status, raw: claim(msg) }));
  await anchor.upgrade(); assert.equal(b.read().calendar_answers, undefined);
  assert.equal(hits.length, 1);
});

test("P.3: a parse failure never records an answer", async t => {
  const home = setup(); const b = put(home, s => s.atts.push(ots.pendingAtt(A)));
  const hits = transport(t, (_uri, msg) => ({ raw: Buffer.concat([claim(msg), Buffer.from([0])]) }));
  assert.equal((await anchor.upgrade()).upgrade.failed, 1);
  assert.equal(hits.length, 1);
  assert.equal(b.read().calendar_answers, undefined);
});

test("P.3: merged proof validation refuses the direct answer before recording it", async t => {
  const home = setup();
  const b = put(home, s => {
    const tip = ots.chain(s, Array.from({ length: 251 }, () => ({ tag: ots.SHA256 })));
    tip.atts.push(ots.pendingAtt(A));
  });
  const hits = transport(t, (_uri, msg) => {
    const s = ots.newStamp(msg);
    ots.chain(s, Array.from({ length: 4 }, () => ({ tag: ots.SHA256 }))).atts.push(ots.bitcoinAtt(1));
    return { raw: ots.serialize(s) };
  });
  const before = fs.readFileSync(b.file, "utf8");
  assert.equal((await anchor.upgrade()).upgrade.failed, 1);
  assert.equal(hits.length, 1);
  assert.equal(fs.readFileSync(b.file, "utf8"), before);
});

test("P.3: merged batch validation refuses a 65th height without recording the answer", async t => {
  const home = setup();
  const heights = Array.from({ length: 64 }, (_, i) => i);
  const b = put(home, s => s.atts.push(ots.pendingAtt(A), ...heights.map(ots.bitcoinAtt)), { status: "complete", bitcoin: heights });
  const hits = transport(t, (_uri, msg) => ({ raw: claim(msg, 64) }));
  const before = fs.readFileSync(b.file, "utf8");
  assert.equal((await anchor.upgrade()).upgrade.failed, 1);
  assert.equal(hits.length, 1);
  assert.equal(fs.readFileSync(b.file, "utf8"), before);
});

test("P.3: an answer union exceeding the bound under the lock keeps the latest valid batch", async t => {
  const home = setup();
  const b = put(home, s => s.atts.push(ots.pendingAtt(A), ots.bitcoinAtt(1)), { status: "complete", bitcoin: [1] });
  let latest = "";
  transport(t, (_uri, msg) => {
    // Another completed writer fills the metadata while this request is in flight.
    const token = takeLock(b.file, 0)!; assert.ok(token);
    try {
      latest = JSON.stringify({ ...b.batch, calendar_answers: Array.from({ length: 256 }, (_, i) => ({ uri: B, message_hex: i.toString(16).padStart(4, "0") })) });
      fs.writeFileSync(b.file, latest);
    } finally { releaseLock(b.file, token); }
    return { raw: claim(msg) };
  });
  assert.equal((await anchor.upgrade()).upgrade.failed, 1);
  assert.equal(fs.readFileSync(b.file, "utf8"), latest);
  assert.equal((await anchor.status()).total_batches, 1, "the bounded metadata remains readable");
});

test("P.3: one recorded URI cannot suppress another URI for the same message", async t => {
  const home = setup();
  const b = put(home, s => s.atts.push(ots.pendingAtt(A), ots.pendingAtt(B), ots.bitcoinAtt(1)), { status: "complete", bitcoin: [1] });
  fs.writeFileSync(b.file, JSON.stringify({ ...b.batch, calendar_answers: [pair(A, b.root)] }));
  const hits = transport(t, (_uri, msg) => ({ raw: claim(msg) }));
  await anchor.upgrade(); await anchor.upgrade();
  assert.deepEqual(hits, [pair(B, b.root)]);
  assert.equal(b.read().calendar_answers.length, 2);
});
