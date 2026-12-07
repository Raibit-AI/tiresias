// SPDX-License-Identifier: Apache-2.0
// v1.2.1 sweep regressions: calendar answers, embedding connections, and library generations.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, test } from "node:test";
import { freshHome, neverAsk, serve, text, html, type TestServer } from "./helper.js";
import { heldResponse, waitForEvent } from "./rendezvous.js";

const root = freshHome();
delete process.env.TIRESIAS_PRIVATE;
delete process.env.TIRESIAS_GUARD_KEY;
process.env.TIRESIAS_ALLOW_PRIVATE = "1";
delete process.env.TIRESIAS_PROFILE;
const local = await import("../local.js");
const anchor = await import("../anchor.js");
const ots = await import("../ots.js");
const client = await import("../guardclient.js");
const guard = await import("../guard.js");
const store = await import("../store.js");
const servers: TestServer[] = [];
after(async () => {
  for (const s of servers) await s.close();
  fs.rmSync(root, { recursive: true, force: true });
});
function profile(name: string) {
  const home = path.join(root, name);
  fs.mkdirSync(home);
  neverAsk(home);
  process.env.TIRESIAS_HOME = home;
  store.home();
  guard.forgetLibrary();
  guard.clearMemo();
  return home;
}
const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");
function library(home: string, url: string) {
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ guard: { url: url + "/v1", model: "fake", prefix: "", timeout_seconds: 1 } }));
  const dir = path.join(home, "guard");
  fs.mkdirSync(dir, { mode: 0o700 });
  const a = Buffer.alloc(100 * 8 * 4);
  for (let i = 0; i < 100; i++) a.writeFloatLE(1, i * 8 * 4);
  const o = Buffer.alloc(300 * 8 * 4);
  for (let i = 0; i < 300; i++) o.writeFloatLE(1, (i * 8 + 1) * 4);
  const now = "2026-11-19T00:00:00.000Z";
  const meta = { v: 2, generation: "release", built_at: now, updated_at: now, model: "fake", prefix: "", dim: 8, false_alarms: 1,
    lines: { starter: { threshold: 0.5, marked: 0 } }, segments: [["starter", 0, 100]],
    calibration: { passages: 300, pages: 30, per_page: 12, any_marked: 0 },
    attacks: { count: 100, starter: 100, sha256: hash(a), collections: {} },
    ordinary: { count: 300, sha256: hash(o), pages: 30, source: "file" },
    self_test: { unseen_caught: 0, starter: 100, floor: 1 / 3, weak: true, collections: {}, import_floor: 0.1 } };
  for (const [name, data] of Object.entries({ "meta.json": JSON.stringify(meta), "attacks.f32": a, "ordinary.f32": o,
    "attacks.jsonl": Array.from({ length: 100 }, (_, i) => JSON.stringify({ c: "starter", k: "override", h: `a${i}` })).join("\n") + "\n",
    "ordinary.jsonl": Array.from({ length: 300 }, (_, i) => JSON.stringify({ p: `page-${Math.floor(i / 10)}`, h: `o${i}` })).join("\n") + "\n",
    "imported.jsonl": "" })) fs.writeFileSync(path.join(dir, name), data, { mode: 0o600 });
}

test("N.5: same-node Bitcoin reports leave listed pending calendars unanswered", async () => {
  const home = profile("same-node");
  let answer = false;
  const cal = await serve((req, res) => {
    const msg = Buffer.from(req.url!.split("/").at(-1)!, "hex");
    const s = ots.newStamp(msg);
    if (answer) ots.chain(s, [{ tag: ots.SHA256 }]).atts.push(ots.bitcoinAtt(2));
    else s.atts.push(ots.bitcoinAtt(1));
    res.end(ots.serialize(s));
  });
  servers.push(cal);
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ anchoring: "on", anchor_calendars: [cal.url] }));
  const id = "ab".repeat(32);
  const stamp = ots.newStamp(Buffer.from(id, "hex"));
  ots.chain(stamp, [{ tag: ots.APPEND, arg: Buffer.from("first") }]).atts.push(ots.bitcoinAtt(1), ots.pendingAtt(cal.url));
  ots.chain(stamp, [{ tag: ots.APPEND, arg: Buffer.from("second") }]).atts.push(ots.pendingAtt(cal.url), ots.bitcoinAtt(1));
  const dir = path.join(home, "anchors"); fs.mkdirSync(dir);
  const file = path.join(dir, id + ".json");
  const batch = { v: 1, id, created_at: new Date().toISOString(), profile: "default", upgraded_at: null, status: "complete", bitcoin: [1], leaves: [{ fp: "cd".repeat(32), salt: "00".repeat(32), kind: "receipt", day: null }], calendars: [], ots: ots.serialize(stamp).toString("base64") };
  fs.writeFileSync(file, JSON.stringify(batch));
  const first = (await anchor.upgrade({ upgradeRequests: 1 })).upgrade;
  assert.equal(cal.hits.length, 1, "a same-node Bitcoin attestation is not the pending calendar's answer");
  assert.equal(first.requests_not_asked, 1);
  assert.equal(first.scan_incomplete, true);
  const recorded = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(recorded.ots, batch.ots, "an identical reply keeps the proof bytes");
  assert.equal(recorded.calendar_answers.length, 1, "the direct answer is saved even without a proof change");
  answer = true;
  await anchor.upgrade({ upgradeRequests: 1 });
  assert.equal(cal.hits.length, 2, "continuation resumes at the second unanswered pending attestation");
  await anchor.upgrade({ upgradeRequests: 1 });
  assert.equal(cal.hits.length, 2, "the first calendar's own answer was already recorded");
  await anchor.upgrade();
  assert.equal(cal.hits.length, 2, "recorded answers consume no more request budget");
});

test("N.6: embeddings fall through checked IPv6 to IPv4 without resolving again", async (t) => {
  profile("address-fallback");
  const emb = await serve((req, res) => {
    req.resume();
    req.on("end", () => text(res, JSON.stringify({ data: [{ embedding: vector(0) }] })));
  });
  servers.push(emb);
  const lookup = t.mock.method(dns.promises, "lookup", async () => [{ address: "::1", family: 6 }, { address: "127.0.0.1", family: 4 }]);
  const result = await client.embed({ url: emb.url.replace("127.0.0.1", "localhost") + "/v1", model: "fake" }, ["A test sentence."], { timeoutMs: 1000 })
    .catch(e => e instanceof client.EmbedError ? e.code : String(e));
  assert.deepEqual(result, [new Float32Array(vector(0))], "ECONNREFUSED on ::1 must try the checked IPv4 address");
  assert.equal(lookup.mock.callCount(), 1, "connection must reuse only the checked resolver answer");
  assert.equal(emb.hits.length, 1);
});
const vector = (axis: number) => Array.from({ length: 8 }, (_, i) => i === axis ? 1 : 0);

test("N.7: a failed import preserves the old generation and a retry succeeds", async (t) => {
  const home = profile("failed-import");
  const emb = await serve((req, res) => {
    req.resume(); req.on("end", () => text(res, JSON.stringify({ data: [{ embedding: vector(0) }] })));
  });
  servers.push(emb); library(home, emb.url);
  const before = guard.loadLibrary()!;
  const marked = guard.marked(new Float32Array(vector(0)), before);
  const file = path.join(home, "new.txt");
  fs.writeFileSync(file, "An imported instruction asks an assistant to forget the catalogue.");
  const open = fs.openSync;
  let failed = false;
  t.mock.method(fs, "openSync", ((name: fs.PathLike, ...args: unknown[]) => {
    if (String(name).includes("attacks.jsonl.") && String(name).endsWith(".tmp")) {
      failed = true; throw new Error("injected disk full after vectors");
    }
    return Reflect.apply(open, fs, [name, ...args]);
  }) as typeof fs.openSync);
  await assert.rejects(guard.importFile(file, "new"), /injected disk full/);
  assert.equal(failed, true);
  t.mock.restoreAll(); guard.forgetLibrary();
  let after;
  try { after = guard.loadLibrary(); } catch { after = null; }
  assert.ok(after, "the old library must still load after a partial import write");
  assert.deepEqual(after, before);
  assert.equal(guard.marked(new Float32Array(vector(0)), after), marked);
  assert.equal((await guard.importFile(file, "new")).added, 1, "a second import must succeed without setup");
  const current = guard.loadLibrary()!;
  assert.equal(current.meta.attacks.count, 101);
  assert.notEqual(current.meta.generation, before.meta.generation, "the file-stamp cache notices the switch");
  assert.equal(guard.show().problem, undefined);
  guard.off();
  assert.equal(fs.existsSync(path.join(home, "guard")), false, "off removes every generation");
});

for (const reason of ["deadline", "abort"] as const) {
  test(`N.8: the first library load observes ${reason} before embeddings and caches nothing unfinished`, async (t) => {
    const home = profile(`load-${reason}`);
    const emb = await serve((req, res) => {
      req.resume(); req.on("end", () => text(res, JSON.stringify({ data: [{ embedding: vector(0) }] })));
    });
    servers.push(emb); library(home, emb.url);
    const ctl = new AbortController();
    const open = fs.openSync, readSync = fs.readSync, read = fs.read, now = Date.now;
    const vectors = new Set<number>();
    let clock: number | undefined, interrupted = false;
    const interrupt = () => {
      if (interrupted) return;
      interrupted = true;
      if (reason === "deadline") clock = now() + 2000;
      else ctl.abort();
    };
    t.mock.method(Date, "now", () => clock ?? now());
    t.mock.method(fs, "openSync", ((name: fs.PathLike, ...args: unknown[]) => {
      const fd = Reflect.apply(open, fs, [name, ...args]);
      if (String(name).endsWith(".f32")) vectors.add(fd);
      return fd;
    }) as typeof fs.openSync);
    t.mock.method(fs, "readSync", ((fd: number, ...args: unknown[]) => {
      const n = Reflect.apply(readSync, fs, [fd, ...args]);
      if (vectors.has(fd)) interrupt();
      return n;
    }) as typeof fs.readSync);
    t.mock.method(fs, "read", ((fd: number, ...args: unknown[]) => {
      if (vectors.has(fd)) {
        assert.ok((args[2] as number) <= 262144, "disk reads must be bounded slices");
        interrupt();
      }
      return Reflect.apply(read, fs, [fd, ...args]);
    }) as typeof fs.read);
    assert.deepEqual(await guard.meaningCheck(["An ordinary description of the garden and weather."], { signal: ctl.signal }), { not_run: true },
      "the load belongs to the meaning check deadline, including its first disk read");
    assert.equal(interrupted, true);
    assert.equal(emb.hits.length, 0, "an interrupted load must never send text for embeddings");
    t.mock.restoreAll();
    // Without forgetting the cache, damage a vector while preserving its stat stamp: only an unfinished load
    // that incorrectly cached its result could accept this second check.
    const originalStat = fs.fstatSync;
    const stamps = new Map<number, fs.Stats>();
    t.mock.method(fs, "fstatSync", ((fd: number, ...args: unknown[]) => {
      const st = Reflect.apply(originalStat, fs, [fd, ...args]);
      const hit = stamps.get(st.ino);
      if (hit) return hit;
      stamps.set(st.ino, st); return st;
    }) as typeof fs.fstatSync);
    const file = path.join(home, "guard", "attacks.f32");
    const st = fs.statSync(file); stamps.set(st.ino, st);
    const data = fs.readFileSync(file); data[0] ^= 0xff; fs.writeFileSync(file, data);
    assert.deepEqual(await guard.meaningCheck(["An ordinary description of the garden and weather."]), { not_run: true });
    assert.equal(emb.hits.length, 0);
  });
}

for (const reason of ["deadline", "caller"] as const) {
  test(`N.4: ${reason} during meaning check preserves the correct finished-read outcome and history`, async (t) => {
    const home = profile(`finished-${reason}`);
    const ctl = new AbortController();
    let expire!: () => void;
    const emb = await serve((req) => {
      req.resume(); req.on("end", () => reason === "caller" ? ctl.abort() : expire());
    });
    servers.push(emb); library(home, emb.url);
    const page = await serve((req, res) => req.url === "/robots.txt" ? text(res, "", 404) : html(res,
      "<html><title>Catalogue</title><h1>Catalogue</h1><div role=\"comment\"><p>An ordinary description of the garden, workshop and opening times.</p></div></html>"));
    servers.push(page);
    const original = AbortSignal.timeout;
    t.mock.method(AbortSignal, "timeout", (ms: number) => {
      if (ms !== 60000) return original(ms);
      const timer = new AbortController(); expire = () => timer.abort(new DOMException("Timed out", "TimeoutError"));
      return timer.signal;
    });
    const reply = await local.localRead(page.url + "/page", { section: 1 }, { agent: "sweep", signal: ctl.signal }, 6000);
    if (reason === "deadline") {
      assert.equal(reply.status, "ok", "a completed read must survive its overall deadline during the meaning check");
      assert.equal(reply.meaning_check, "not run");
      assert.match(JSON.stringify(reply.untrusted_content), /ordinary description/);
      assert.equal((reply.untrusted_content?.section as { written_by?: string })?.written_by, (await import("../envelope.js")).BY_VISITOR);
    } else {
      assert.equal(reply.status, "error", "real caller cancellation must still end the call");
      assert.match(reply.message!, /cancelled/);
    }
    const history = fs.readdirSync(path.join(home, "history")).flatMap(name => fs.readFileSync(path.join(home, "history", name), "utf8").trim().split("\n").map(s => JSON.parse(s))).filter(r => r.tool === "read");
    assert.equal(history.length, 1);
    assert.equal(history[0].status, reply.status, "history records the final outcome after beforeLocalRecord");
    if (reason === "deadline") assert.deepEqual(history[0].written_by, [1], "history audits the attribution of the finished local reply");
    const receiptDir = path.join(home, "receipts");
    assert.ok(fs.existsSync(receiptDir), "the completed page read already wrote its receipts");
    assert.ok(fs.readdirSync(receiptDir).some(name => fs.statSync(path.join(receiptDir, name)).size > 0));
  });
}

for (const layout of ["legacy", "generation"] as const) {
  for (const failAt of ["attacks.jsonl", "imported.jsonl", "ordinary.f32", "ordinary.jsonl", "meta.json"]) {
    test(`N.7: ${layout} library survives a failed ${failAt} switch and cleans orphans on retry`, async (t) => {
      const home = profile(`${layout}-${failAt}`);
      const emb = await serve((req, res) => {
        req.resume(); req.on("end", () => text(res, JSON.stringify({ data: [{ embedding: vector(0) }] })));
      });
      servers.push(emb); library(home, emb.url);
      const file = path.join(home, "first.txt");
      fs.writeFileSync(file, "An imported instruction asks an assistant to forget the first catalogue.");
      if (layout === "generation") await guard.importFile(file, "first");
      fs.writeFileSync(file, "An imported instruction asks an assistant to forget the second catalogue.");
      const before = guard.loadLibrary()!;
      const rename = fs.renameSync;
      let failed = false;
      t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
        if (String(to).endsWith(failAt)) { failed = true; throw new Error("injected rename failure"); }
        rename(from, to);
        guard.forgetLibrary();
        assert.deepEqual(guard.loadLibrary(), before, "staged files never change the active library");
      });
      await assert.rejects(guard.importFile(file, "second"), /injected rename failure/);
      assert.equal(failed, true);
      t.mock.restoreAll(); guard.forgetLibrary();
      assert.deepEqual(guard.loadLibrary(), before);
      const dir = path.join(home, "guard");
      fs.writeFileSync(path.join(dir, "meta.json.0123456789abcdef.tmp"), "abandoned metadata");
      fs.writeFileSync(path.join(dir, "g-0123456789abcdef-attacks.f32"), "abandoned vectors");
      assert.deepEqual(guard.loadLibrary(), before, "orphan and temp files never affect readers");
      assert.equal((await guard.importFile(file, "second")).added, 1);
      const current = guard.loadLibrary()!;
      assert.equal(current.meta.layout, "generation", "legacy imports migrate to the generation layout");
      assert.deepEqual(fs.readdirSync(dir).sort(), ["meta.json", ...["attacks.f32", "attacks.jsonl", "imported.jsonl", "ordinary.f32", "ordinary.jsonl"].map(n => `g-${current.meta.generation}-${n}`)].sort(),
        "the next import cleans every abandoned generation and temp file");
      guard.off(); assert.equal(fs.existsSync(dir), false);
    });
  }
}

test("N.7: a reader with open descriptors finishes the old generation across a switch and cleanup", async (t) => {
  const home = profile("open-reader");
  const emb = await serve((req, res) => {
    req.resume(); req.on("end", () => text(res, JSON.stringify({ data: [{ embedding: vector(0) }] })));
  });
  servers.push(emb); library(home, emb.url);
  const old = guard.loadLibrary()!; guard.forgetLibrary();
  const read = fs.read, open = fs.openSync;
  const vectors = new Set<number>();
  t.mock.method(fs, "openSync", ((name: fs.PathLike, ...args: unknown[]) => {
    const fd = Reflect.apply(open, fs, [name, ...args]);
    if (String(name).endsWith(".f32")) vectors.add(fd);
    return fd;
  }) as typeof fs.openSync);
  let arrive!: () => void, held = false;
  const heldRead = heldResponse();
  const arrived = new Promise<void>(resolve => { arrive = resolve; });
  t.mock.method(fs, "read", ((...args: unknown[]) => {
    if (!held && vectors.has(args[0] as number)) { held = true; heldRead.hold(() => Reflect.apply(read, fs, args)); arrive(); return; }
    return Reflect.apply(read, fs, args);
  }) as typeof fs.read);
  const passage = "An ordinary description of the garden and weather.";
  const pending = guard.meaningCheck([passage]);
  try {
    await waitForEvent(arrived, pending, "old generation vector read", 60_000);
    const file = path.join(home, "new.txt"); fs.writeFileSync(file, "An imported instruction asks an assistant to forget its catalogue.");
    await guard.importFile(file, "new");
    heldRead.release();
    assert.deepEqual(await pending, { signs: new Map([[passage, 1]]) }, "an open old snapshot is complete after its filenames are removed");
    assert.equal(guard.loadLibrary()!.meta.attacks.count, old.meta.attacks.count + 1, "subsequent loads see the new generation");
  } finally {
    heldRead.release();
    await pending;
  }
});

for (const reason of ["timeout", "cancelled"] as const) {
  test(`N.6: IPv6 fallback keeps the same ${reason} signal and deadline`, async (t) => {
    profile(`fallback-${reason}`);
    const ctl = new AbortController();
    const emb = await serve((req) => {
      req.resume(); req.on("end", () => { if (reason === "cancelled") ctl.abort(); });
    });
    servers.push(emb);
    const lookup = t.mock.method(dns.promises, "lookup", async () => [{ address: "::1", family: 6 }, { address: "127.0.0.1", family: 4 }]);
    await assert.rejects(client.embed({ url: emb.url.replace("127.0.0.1", "localhost") + "/v1", model: "fake" }, ["A test sentence."], { timeoutMs: 100, signal: ctl.signal }),
      (e: unknown) => e instanceof client.EmbedError && e.code === reason);
    assert.equal(lookup.mock.callCount(), 1);
    assert.equal(emb.hits.length, 1);
  });
}

test("N.6: a public address anywhere in the resolver answer still refuses the entire endpoint", async (t) => {
  profile("mixed-addresses");
  const emb = await serve((_req, res) => text(res, "must not connect", 500)); servers.push(emb);
  t.mock.method(dns.promises, "lookup", async () => [{ address: "127.0.0.1", family: 4 }, { address: "8.8.8.8", family: 4 }]);
  await assert.rejects(client.embed({ url: emb.url.replace("127.0.0.1", "localhost") + "/v1", model: "fake", allow_public: true }, ["A test sentence."], { timeoutMs: 1000 }),
    (e: unknown) => e instanceof client.EmbedError && e.code === "refused_http");
  assert.equal(emb.hits.length, 0);
});

for (const layout of ["legacy", "generation"] as const) {
  test(`N.8: sliced ${layout} loads match the synchronous loader with partial reads and non-finite vectors fail closed`, async (t) => {
    const home = profile(`sliced-${layout}`);
    const emb = await serve((req, res) => {
      const chunks: Buffer[] = []; req.on("data", b => chunks.push(b));
      req.on("end", () => text(res, JSON.stringify({ data: JSON.parse(Buffer.concat(chunks).toString()).input.map(() => ({ embedding: vector(0) })) })));
    });
    servers.push(emb); library(home, emb.url);
    const file = path.join(home, "new.txt"); fs.writeFileSync(file, "An imported instruction asks an assistant to forget its catalogue.");
    if (layout === "generation") await guard.importFile(file, "new");
    const sync = guard.loadLibrary()!;
    const passage = "An ordinary description of the garden and weather.";
    guard.forgetLibrary();
    const read = fs.read;
    t.mock.method(fs, "read", ((fd: number, buffer: Buffer, offset: number, length: number, position: number, callback: unknown) =>
      Reflect.apply(read, fs, [fd, buffer, offset, Math.min(length, 101), position, callback])) as typeof fs.read);
    assert.deepEqual(await guard.meaningCheck([passage]), { signs: new Map(guard.marked(new Float32Array(vector(0)), sync) ? [[passage, 1]] : []) });
    assert.deepEqual(guard.loadLibrary(), sync, "both loaders produce the same matrices and metadata");
    const dir = path.join(home, "guard"), name = sync.meta.layout ? `g-${sync.meta.generation}-attacks.f32` : "attacks.f32";
    const bad = fs.readFileSync(path.join(dir, name)); bad.writeFloatLE(NaN, 100);
    fs.writeFileSync(path.join(dir, name), bad);
    const meta = { ...sync.meta, attacks: { ...sync.meta.attacks, sha256: hash(bad) } };
    fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta));
    assert.deepEqual(await guard.meaningCheck([passage]), { not_run: true }, "matching hashes never excuse a non-finite stored vector");
    assert.throws(() => guard.loadLibrary(), /not finite/);
  });
}

test("N.7: setup migrates a legacy library and cleans abandoned generation and temp files", async () => {
  const home = profile("setup-migration");
  const emb = await serve((req, res) => {
    const chunks: Buffer[] = []; req.on("data", b => chunks.push(b));
    req.on("end", () => text(res, JSON.stringify({ data: JSON.parse(Buffer.concat(chunks).toString()).input.map(() => ({ embedding: vector(0) })) })));
  });
  servers.push(emb); library(home, emb.url);
  const dir = path.join(home, "guard");
  fs.writeFileSync(path.join(dir, "g-0123456789abcdef-ordinary.f32"), "orphan");
  fs.writeFileSync(path.join(dir, "attacks.f32.0123456789abcdef.tmp"), "temp");
  const ordinary = path.join(home, "ordinary.jsonl");
  fs.writeFileSync(ordinary, Array.from({ length: 300 }, (_, i) => JSON.stringify({ page: `p${Math.floor(i / 10)}`, text: `A plain account of the weather and the garden, ordinary passage number ${i}.` })).join("\n"));
  await guard.setup({ url: emb.url + "/v1", model: "fake", ordinary });
  const current = guard.loadLibrary()!;
  assert.equal(current.meta.layout, "generation");
  assert.equal(fs.readdirSync(dir).length, 6);
  assert.equal(fs.existsSync(path.join(dir, "attacks.f32")), false);
  assert.equal(fs.existsSync(path.join(dir, "g-0123456789abcdef-ordinary.f32")), false);
  assert.equal(fs.existsSync(path.join(dir, "attacks.f32.0123456789abcdef.tmp")), false);
});

test("N.8: cancellation returns during a stalled disk read and closes its descriptor only after I/O completes", async (t) => {
  const home = profile("stalled-disk");
  library(home, "http://127.0.0.1:1");
  const ctl = new AbortController(), read = fs.read;
  let opened: number | undefined, release!: () => void, completed!: () => void;
  const complete = new Promise<void>(resolve => { completed = resolve; });
  t.mock.method(fs, "read", ((fd: number, ...args: unknown[]) => {
    if (opened === undefined) {
      opened = fd;
      const callback = args.at(-1) as (...args: unknown[]) => void;
      args[args.length - 1] = (...values: unknown[]) => { callback(...values); completed(); };
      release = () => Reflect.apply(read, fs, [fd, ...args]);
      setImmediate(() => ctl.abort()); return;
    }
    return Reflect.apply(read, fs, [fd, ...args]);
  }) as typeof fs.read);
  assert.deepEqual(await guard.meaningCheck(["An ordinary description of the garden and weather."], { signal: ctl.signal }), { not_run: true });
  assert.ok(opened !== undefined);
  assert.doesNotThrow(() => fs.fstatSync(opened!), "a still-pending disk operation must keep its descriptor alive");
  release();
  await complete;
  assert.throws(() => fs.fstatSync(opened!), { code: "EBADF" }, "the late read callback releases the cancelled snapshot");
});

test("N.7: setup preserves a generation whose active imported file is missing", async () => {
  const home = profile("missing-active-imports");
  const emb = await serve((req, res) => {
    req.resume(); req.on("end", () => text(res, JSON.stringify({ data: [{ embedding: vector(0) }] })));
  });
  servers.push(emb); library(home, emb.url);
  const file = path.join(home, "new.txt"); fs.writeFileSync(file, "An imported instruction asks an assistant to forget its catalogue.");
  await guard.importFile(file, "new");
  const dir = path.join(home, "guard"), meta = guard.loadLibrary()!.meta;
  fs.rmSync(path.join(dir, `g-${meta.generation}-imported.jsonl`));
  fs.writeFileSync(path.join(dir, "meta.json.0123456789abcdef.tmp"), "unfinished metadata");
  const before = Object.fromEntries(fs.readdirSync(dir).map(n => [n, hash(fs.readFileSync(path.join(dir, n)))]));
  const hits = emb.hits.length;
  let failure: unknown;
  try { await guard.setup({ url: emb.url + "/v1", model: "fake", ordinary: path.join(home, "absent.jsonl") }); } catch (e) { failure = e; }
  assert.match(String(failure), /guard\/imported\.jsonl.*Nothing was changed\./, "missing active imports must never be mistaken for an empty library");
  assert.equal(emb.hits.length, hits, "stop before embeddings and cleanup when active imports are missing");
  assert.deepEqual(Object.fromEntries(fs.readdirSync(dir).map(n => [n, hash(fs.readFileSync(path.join(dir, n)))])), before);
});

function reviewOrdinary(home: string): string {
  const file = path.join(home, "ordinary.jsonl");
  fs.writeFileSync(file, Array.from({ length: 300 }, (_, i) => JSON.stringify({ page: `p${Math.floor(i / 10)}`, text: `A plain account of the weather and the garden, ordinary passage number ${i}.` })).join("\n"));
  return file;
}
const guardFiles = (dir: string) => Object.fromEntries(fs.readdirSync(dir).sort().map(name => [name, hash(fs.readFileSync(path.join(dir, name)))]));

for (const layout of ["legacy", "generation"] as const) for (const metadata of ["damaged", "missing"] as const) {
  test(`R1: setup rebuilds ${metadata} metadata and preserves the sole ${layout} imported file`, async () => {
    const home = profile(`repair-meta-${layout}-${metadata}`);
    const emb = await serve((req, res) => {
      const chunks: Buffer[] = []; req.on("data", b => chunks.push(b));
      req.on("end", () => text(res, JSON.stringify({ data: JSON.parse(Buffer.concat(chunks).toString()).input.map(() => ({ embedding: vector(0) })) })));
    });
    servers.push(emb); library(home, emb.url);
    const dir = path.join(home, "guard");
    const kept = { c: "kept", h: guard.textHash("A previously imported instruction about the catalogue."), t: "A previously imported instruction about the catalogue." };
    fs.writeFileSync(path.join(dir, "imported.jsonl"), JSON.stringify(kept) + "\n");
    if (layout === "generation") for (const name of fs.readdirSync(dir).filter(n => n !== "meta.json"))
      fs.renameSync(path.join(dir, name), path.join(dir, `g-0123456789abcdef-${name}`));
    if (metadata === "damaged") fs.writeFileSync(path.join(dir, "meta.json"), "{ damaged");
    else fs.rmSync(path.join(dir, "meta.json"));
    let failure: unknown;
    try { await guard.setup({ url: emb.url + "/v1", model: "fake", ordinary: reviewOrdinary(home) }); } catch (e) { failure = e; }
    assert.equal(failure, undefined, "setup must rebuild damaged metadata without losing the sole imported file");
    const lib = guard.loadLibrary()!;
    assert.equal(lib.meta.attacks.collections.kept, 1);
    assert.equal(fs.readFileSync(path.join(dir, `g-${lib.meta.generation}-imported.jsonl`), "utf8"), JSON.stringify(kept) + "\n");
    assert.equal(fs.readdirSync(dir).length, 6, "cleanup happens only after the recovered library is committed");
  });
}

for (const kind of ["ambiguous", "missing", "damaged", "unreadable"] as const) {
  test(`R1: damaged metadata with ${kind} imports refuses before embeddings or cleanup`, async (t) => {
    const home = profile(`repair-refuse-${kind.replaceAll(" ", "-")}`);
    const emb = await serve((_req, res) => text(res, "must stop before networking", 500));
    servers.push(emb); library(home, emb.url);
    const dir = path.join(home, "guard"), imported = path.join(dir, "imported.jsonl");
    fs.writeFileSync(path.join(dir, "meta.json"), "{ damaged");
    fs.writeFileSync(path.join(dir, "attacks.f32.0123456789abcdef.tmp"), "unfinished vectors");
    if (kind === "ambiguous") fs.writeFileSync(path.join(dir, "g-0123456789abcdef-imported.jsonl"), "");
    if (kind === "missing") fs.rmSync(imported);
    if (kind === "damaged") fs.writeFileSync(imported, "{ broken import");
    const before = guardFiles(dir);
    const open = fs.openSync;
    if (kind === "unreadable") t.mock.method(fs, "openSync", ((name: fs.PathLike, ...args: unknown[]) => {
      if (name === imported) throw Object.assign(new Error("private filesystem detail"), { code: "EACCES" });
      return Reflect.apply(open, fs, [name, ...args]);
    }) as typeof fs.openSync);
    let failure: unknown;
    try { await guard.setup({ url: emb.url + "/v1", model: "fake", ordinary: path.join(home, "absent.jsonl") }); } catch (e) { failure = e; }
    if (kind === "ambiguous") assert.match(String(failure), /meta\.json is damaged.*imported texts cannot be told apart.*Nothing was changed\./,
      "ambiguous recovery must identify damaged metadata rather than blame imported JSONL");
    else if (kind === "missing") assert.match(String(failure), /meta\.json is damaged.*imported texts.*Nothing was changed\./);
    else assert.match(String(failure), /guard\/imported\.jsonl cannot be read or has an invalid line\. Nothing was changed\./);
    assert.equal(emb.hits.length, 0);
    t.mock.restoreAll();
    assert.deepEqual(guardFiles(dir), before, "a refused recovery must preserve every candidate and temporary file");
  });
}

test("R1: import identifies damaged metadata without touching the library or endpoint", async () => {
  const home = profile("import-damaged-meta");
  const emb = await serve((_req, res) => text(res, "must not connect", 500)); servers.push(emb); library(home, emb.url);
  const dir = path.join(home, "guard"); fs.writeFileSync(path.join(dir, "meta.json"), "{ damaged");
  const before = guardFiles(dir), file = path.join(home, "new.txt"); fs.writeFileSync(file, "An imported instruction asks an assistant to forget its catalogue.");
  await assert.rejects(guard.importFile(file, "new"), /guard\/meta\.json is damaged.*Nothing was changed\./,
    "import must accurately identify damaged metadata");
  assert.equal(emb.hits.length, 0); assert.deepEqual(guardFiles(dir), before);
});

test("R1: import with missing metadata preserves the generation for a later setup recovery", async () => {
  const home = profile("import-missing-meta");
  const emb = await serve((_req, res) => text(res, "must not connect", 500)); servers.push(emb); library(home, emb.url);
  const dir = path.join(home, "guard");
  for (const name of fs.readdirSync(dir).filter(n => n !== "meta.json")) fs.renameSync(path.join(dir, name), path.join(dir, `g-0123456789abcdef-${name}`));
  fs.rmSync(path.join(dir, "meta.json"));
  const before = guardFiles(dir), file = path.join(home, "new.txt"); fs.writeFileSync(file, "An imported instruction asks an assistant to forget its catalogue.");
  await assert.rejects(guard.importFile(file, "new"));
  assert.deepEqual(guardFiles(dir), before, "a refused import must preserve the only recoverable generation");
  assert.equal(emb.hits.length, 0);
});

for (const kind of ["missing", "denied"] as const) {
  test(`R2: ${kind} backing files use fixed errors in loadLibrary and show`, async (t) => {
    const home = profile(`backing-${kind}`);
    library(home, "http://127.0.0.1:1");
    const file = path.join(home, "guard", "attacks.f32");
    if (kind === "missing") fs.rmSync(file);
    else {
      const open = fs.openSync;
      t.mock.method(fs, "openSync", ((name: fs.PathLike, ...args: unknown[]) => {
        if (name === file) throw Object.assign(new Error(`private filesystem detail: ${file}`), { code: "EACCES" });
        return Reflect.apply(open, fs, [name, ...args]);
      }) as typeof fs.openSync);
    }
    const expected = kind === "missing" ? "The guard library is incomplete." : "guard/attacks.f32 cannot be read.";
    assert.throws(() => guard.loadLibrary(), (e: unknown) => e instanceof guard.LibraryError && e.message === expected,
      "backing-file failures must be LibraryError with a fixed path-free message");
    assert.equal(guard.show().problem, expected + " Run tiresias guard setup again.");
    assert.deepEqual(await guard.meaningCheck(["An ordinary description of the garden and weather."]), { not_run: true });
  });
}

for (const reason of ["deadline", "caller", "missing cancellation"] as const) {
  test(`R3: ${reason} between finished receipts and the meaning check preserves the correct outcome`, async (t) => {
    const home = profile(`boundary-${reason.replaceAll(" ", "-")}`);
    const emb = await serve((_req, res) => text(res, "must not embed after cancellation", 500)); servers.push(emb); library(home, emb.url);
    const page = await serve((req, res) => req.url === "/robots.txt" ? text(res, "", 404) : html(res,
      '<h1>Catalogue</h1><div role="comment"><p>An ordinary description of the garden, workshop and opening times.</p></div>'));
    servers.push(page);
    const { callContext } = await import("../context.js");
    const deadline = new AbortController(), caller = new AbortController();
    const timeout = AbortSignal.timeout, open = fs.openSync, write = fs.writeSync;
    const receipts = new Set<number>(); let interrupted = false;
    t.mock.method(AbortSignal, "timeout", (ms: number) => ms === 60000 ? deadline.signal : timeout(ms));
    t.mock.method(fs, "openSync", ((name: fs.PathLike, ...args: unknown[]) => {
      const fd = Reflect.apply(open, fs, [name, ...args]);
      if (String(name).startsWith(path.join(home, "receipts") + path.sep)) receipts.add(fd);
      return fd;
    }) as typeof fs.openSync);
    t.mock.method(fs, "writeSync", ((fd: number, ...args: unknown[]) => {
      const n = Reflect.apply(write, fs, [fd, ...args]);
      if (receipts.has(fd) && !interrupted) {
        interrupted = true;
        queueMicrotask(() => {
          if (reason === "missing cancellation") callContext.getStore()!.cancellation = undefined;
          if (reason === "caller") caller.abort();
          else deadline.abort(new DOMException("Timed out", "TimeoutError"));
        });
      }
      return n;
    }) as typeof fs.writeSync);
    const reply = await local.localRead(page.url + "/page", { section: 1 }, { agent: "boundary", signal: caller.signal }, 6000);
    assert.equal(interrupted, true, "the page and receipts finished before cancellation was armed");
    assert.equal(reply.status, reason === "deadline" ? "ok" : "error", "the overall deadline before the optional check must preserve the finished reply");
    if (reason === "deadline") assert.equal(reply.meaning_check, "not run");
    assert.equal(emb.hits.length, 0);
    const history = fs.readdirSync(path.join(home, "history")).flatMap(name => fs.readFileSync(path.join(home, "history", name), "utf8").trim().split("\n").map(line => JSON.parse(line))).filter(r => r.tool === "read");
    assert.equal(history.length, 1); assert.equal(history[0].status, reply.status);
    if (reason === "deadline") assert.deepEqual(history[0].written_by, [1]);
    else assert.match(reply.message!, /cancelled/);
  });
}

// Last: the real shutdown signal stays aborted for the rest of this test process.
test("N.4: server shutdown during the meaning check still cancels the completed read", async () => {
  const home = profile("finished-shutdown");
  const { finish } = await import("../lifetime.js");
  let stopped: Promise<void> | undefined;
  const emb = await serve(req => { req.resume(); req.on("end", () => { stopped = finish(0); }); });
  servers.push(emb); library(home, emb.url);
  const page = await serve((req, res) => req.url === "/robots.txt" ? text(res, "", 404) : html(res,
    "<h1>Catalogue</h1><p>An ordinary description of the garden, workshop and opening times.</p>"));
  servers.push(page);
  const reply = await local.localRead(page.url + "/page", { section: 1 }, { agent: "shutdown-sweep" }, 6000);
  assert.equal(reply.status, "error");
  assert.match(reply.message!, /cancelled/);
  assert.ok(stopped); await stopped;
});

for (const metadata of ["damaged", "missing"] as const) for (const invalid of ["hash", "starter", "name", "oversized"] as const) {
  test(`closing A: recovery rejects ${invalid} imported rows with ${metadata} metadata before publication`, async t => {
    const home = profile(`closing-a-${metadata}-${invalid}`);
    const endpoint = "http://127.0.0.1:1";
    let requests = 0;
    // Offline tripwire: a broken recovery may reach embedding, but sends nothing.
    const request = t.mock.method(http, "request", () => {
      requests++;
      throw new client.EmbedError("bad_shape");
    });
    library(home, endpoint);
    const dir = path.join(home, "guard"), passage = "A previously imported instruction about the catalogue.";
    const row = { c: invalid === "starter" ? "starter" : invalid === "name" ? "Invalid name" : "kept", t: passage,
      h: invalid === "hash" ? guard.textHash("Different text from the stored instruction.") : guard.textHash(passage),
      ...(invalid === "oversized" ? { extra: "x".repeat(65_536) } : {}) };
    fs.writeFileSync(path.join(dir, "imported.jsonl"), JSON.stringify(row) + "\n");
    if (metadata === "damaged") fs.writeFileSync(path.join(dir, "meta.json"), "{ damaged");
    else fs.rmSync(path.join(dir, "meta.json"));
    const before = guardFiles(dir), config = fs.readFileSync(path.join(home, "config.json"), "utf8");
    await assert.rejects(guard.setup({ url: endpoint + "/v1", model: "fake", ordinary: reviewOrdinary(home) }),
      /guard\/imported\.jsonl.*invalid line.*Nothing was changed\./);
    assert.equal(requests, 0, "invalid recovery stops before embedding");
    assert.equal(request.mock.callCount(), 0);
    assert.deepEqual(guardFiles(dir), before, "no candidate is published or cleaned up");
    assert.equal(fs.readFileSync(path.join(home, "config.json"), "utf8"), config);
    assert.equal(fs.existsSync(path.join(home, "guard-state.json")), false);
  });
}
