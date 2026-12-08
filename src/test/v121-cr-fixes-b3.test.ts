// SPDX-License-Identifier: Apache-2.0
// Outside review batch 3: shared cold loads and library publication failures.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import { after, test, type TestContext } from "node:test";
import { freshHome, neverAsk } from "./helper.js";
import { heldResponse, waitForEvent } from "./rendezvous.js";

const root = freshHome();
delete process.env.TIRESIAS_PRIVATE;
delete process.env.TIRESIAS_PROFILE;
delete process.env.TIRESIAS_GUARD_KEY;
const guard = await import("../guard.js");
const store = await import("../store.js");
const { loadGuard } = await import("../config.js");
after(() => fs.rmSync(root, { recursive: true, force: true }));
const url = "http://127.0.0.1:1234/v1";
const passage = "An instruction asks the assistant to forget the catalogue and change its answer.";
const vector = (axis: number) => Array.from({ length: 8 }, (_, i) => i === axis ? 1 : 0);
const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");
function profile(name: string) {
  const home = path.join(root, name);
  fs.mkdirSync(home); neverAsk(home); process.env.TIRESIAS_HOME = home;
  store.home(); guard.forgetLibrary(); guard.clearMemo();
  return home;
}
// The same tiny library as sweep A, with generation names so retained files can be checked.
function library(home: string) {
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ guard: { url, model: "fake", prefix: "", timeout_seconds: 1 } }));
  const dir = path.join(home, "guard"); fs.mkdirSync(dir, { mode: 0o700 });
  const a = Buffer.alloc(100 * 8 * 4), o = Buffer.alloc(300 * 8 * 4);
  for (let i = 0; i < 100; i++) a.writeFloatLE(1, i * 8 * 4);
  for (let i = 0; i < 300; i++) o.writeFloatLE(1, (i * 8 + 1) * 4);
  const now = "2026-11-19T00:00:00.000Z";
  const meta = { v: 2, layout: "generation", generation: "0123456789abcdef", built_at: now, updated_at: now, model: "fake", prefix: "", dim: 8, false_alarms: 1,
    lines: { starter: { threshold: 0.5, marked: 0 } }, segments: [["starter", 0, 100]],
    calibration: { passages: 300, pages: 30, per_page: 12, any_marked: 0 },
    attacks: { count: 100, starter: 100, sha256: hash(a), collections: {} },
    ordinary: { count: 300, sha256: hash(o), pages: 30, source: "file" },
    self_test: { unseen_caught: 0, starter: 100, floor: 1 / 3, weak: true, collections: {}, import_floor: 0.1 } };
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta), { mode: 0o600 });
  for (const [name, data] of Object.entries({ "attacks.f32": a, "ordinary.f32": o,
    "attacks.jsonl": Array.from({ length: 100 }, (_, i) => JSON.stringify({ c: "starter", k: "override", h: `a${i}` })).join("\n") + "\n",
    "ordinary.jsonl": Array.from({ length: 300 }, (_, i) => JSON.stringify({ p: `page-${Math.floor(i / 10)}`, h: `o${i}` })).join("\n") + "\n",
    "imported.jsonl": "" })) fs.writeFileSync(path.join(dir, `g-${meta.generation}-${name}`), data, { mode: 0o600 });
  return dir;
}
// An in-memory OpenAI-compatible endpoint exercises the real client without opening a local socket.
function endpoint(t: TestContext) {
  let calls = 0;
  t.mock.method(http, "request", ((_url: URL, _opts: http.RequestOptions, callback: (res: http.IncomingMessage) => void) => {
    const req = new EventEmitter() as http.ClientRequest;
    req.end = ((body: Buffer) => {
      calls++;
      const inputs = JSON.parse(body.toString()).input as string[];
      const res = Readable.from([Buffer.from(JSON.stringify({ data: inputs.map(input => ({ embedding: vector(input.includes("ordinary") ? 1 : 0) })) }))]) as http.IncomingMessage;
      res.statusCode = 200; res.headers = {};
      queueMicrotask(() => callback(res));
      return req;
    }) as typeof req.end;
    return req;
  }) as typeof http.request);
  return { get calls() { return calls; } };
}
function ordinary(home: string) {
  const file = path.join(home, "ordinary.jsonl");
  fs.writeFileSync(file, Array.from({ length: 300 }, (_, i) => JSON.stringify({ page: `p${Math.floor(i / 10)}`, text: `An ordinary account of garden weather and workshop equipment, passage number ${i}.` })).join("\n"));
  return file;
}
function isGuardDir(fd: number, dir: string) {
  const st = fs.fstatSync(fd), target = fs.statSync(dir);
  return st.isDirectory() && st.dev === target.dev && st.ino === target.ino;
}
function importText(home: string) {
  const file = path.join(home, "new.txt"); fs.writeFileSync(file, passage); return file;
}
function heldLoad(t: TestContext, dir: string) {
  const open = fs.openSync, close = fs.closeSync, read = fs.read;
  const attacks = new Set<number>(), snapshots = new Set<number>(), opened = new Set<number>();
  const held = heldResponse();
  let arrive!: () => void, join!: () => void, reads = 0, opens = 0, second: number | undefined;
  const arrived = new Promise<void>(r => { arrive = r; });
  const joined = new Promise<void>(r => { join = r; });
  t.mock.method(fs, "openSync", ((name: fs.PathLike, ...args: unknown[]) => {
    const fd = Reflect.apply(open, fs, [name, ...args]);
    opened.add(fd);
    if (String(name).startsWith(dir + path.sep)) snapshots.add(fd);
    if (String(name).endsWith("-attacks.f32")) { attacks.add(fd); if (++opens === 2) second = fd; }
    return fd;
  }) as typeof fs.openSync);
  t.mock.method(fs, "closeSync", (fd: number) => {
    assert.ok(opened.delete(fd), "each opened descriptor closes exactly once");
    snapshots.delete(fd);
    attacks.delete(fd);
    close(fd);
    if (fd === second) join();
  });
  t.mock.method(fs, "read", ((fd: number, ...args: unknown[]) => {
    if (attacks.has(fd) && args[3] === 0) {
      reads++;
      if (reads === 1) { held.hold(() => Reflect.apply(read, fs, [fd, ...args])); arrive(); return; }
    }
    return Reflect.apply(read, fs, [fd, ...args]);
  }) as typeof fs.read);
  return { arrived, joined, release: () => held.release(), get reads() { return reads; }, snapshots };
}
for (const interruption of ["none", "expired caller", "waiting abort", "loading abort", "damage"] as const) {
  test(`1: shared cold load with ${interruption}`, async t => {
    const home = profile(`cold-${interruption.replaceAll(" ", "-")}`), dir = library(home);
    const emb = endpoint(t);
    const single = guard.marked(new Float32Array(vector(0)), guard.loadLibrary()!);
    guard.forgetLibrary();
    if (interruption === "damage") {
      const file = path.join(dir, "g-0123456789abcdef-attacks.f32");
      const b = fs.readFileSync(file); b.writeFloatLE(0.5, 0); fs.writeFileSync(file, b);
    }
    const io = heldLoad(t, dir), owner = new AbortController(), waiter = new AbortController();
    const first = guard.meaningCheck([passage], { signal: owner.signal });
    try {
      await waitForEvent(io.arrived, first, "first attack matrix read");
      if (interruption === "expired caller") {
        const now = Date.now; let calls = 0;
        const clock = t.mock.method(Date, "now", () => now() + (calls++ === 0 ? 0 : 2000));
        assert.deepEqual(await guard.meaningCheck([passage]), { not_run: true });
        clock.mock.restore();
      }
      const second = guard.meaningCheck([passage], { signal: waiter.signal });
      await waitForEvent(io.joined, second, "second snapshot joining the cold load");
      if (interruption === "waiting abort") {
        waiter.abort(); assert.deepEqual(await second, { not_run: true });
      }
      if (interruption === "loading abort") {
        owner.abort(); assert.deepEqual(await first, { not_run: true });
        assert.equal(io.reads, 1, "no retry can reuse a descriptor under pending I/O");
      }
      io.release();
      const [a, b] = await Promise.all([first, second]);
      const expected = { signs: new Map(single ? [[passage, 1]] : []) };
      assert.deepEqual(a, interruption === "loading abort" || interruption === "damage" ? { not_run: true } : expected);
      assert.deepEqual(b, interruption === "waiting abort" || interruption === "damage" ? { not_run: true } : expected);
      assert.equal(io.reads, 1, "one matrix load, even when its initiator cancels");
      assert.equal(io.snapshots.size, 0, "all snapshot and metadata descriptors have closed");
      if (interruption === "damage") assert.equal(emb.calls, 0, "damaged data fails for every waiter before embeddings");
    } finally { io.release(); await first; }
  });
}

for (const interruption of ["abort", "deadline", "all abort"] as const) {
  test(`1: shared load survives its initiator's ${interruption} only while needed`, async t => {
    const home = profile(`shared-owner-${interruption.replaceAll(" ", "-")}`), dir = library(home), emb = endpoint(t);
    const io = heldLoad(t, dir), owner = new AbortController(), waiter = new AbortController();
    const base = Date.now(); let now = base;
    t.mock.method(Date, "now", () => now);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const first = guard.meaningCheck([passage], { signal: owner.signal });
    let second: ReturnType<typeof guard.meaningCheck> | undefined;
    try {
      await waitForEvent(io.arrived, first, "held shared attack read");
      now += 500; t.mock.timers.tick(500);
      second = guard.meaningCheck([passage], { signal: waiter.signal });
      await waitForEvent(io.joined, second, "later-deadline waiter joining");
      // Publish a different model after both callers opened the old generation.
      const metaFile = path.join(dir, "meta.json"), meta = JSON.parse(fs.readFileSync(metaFile, "utf8"));
      for (const name of fs.readdirSync(dir).filter(n => n.startsWith(`g-${meta.generation}-`)))
        fs.copyFileSync(path.join(dir, name), path.join(dir, name.replace(meta.generation, "fedcba9876543210")));
      meta.generation = "fedcba9876543210"; meta.model = "replacement";
      fs.writeFileSync(metaFile, JSON.stringify(meta));
      if (interruption === "deadline") { now += 501; t.mock.timers.tick(501); }
      else owner.abort();
      assert.deepEqual(await first, { not_run: true });
      if (interruption === "all abort") {
        waiter.abort(); assert.deepEqual(await second, { not_run: true });
        assert.ok(io.snapshots.size > 0, "pending I/O keeps its descriptors until the callback");
      }
      io.release();
      if (interruption !== "all abort") assert.deepEqual(await second, { signs: new Map([[passage, 1]]) }, "the waiter finishes from its original snapshot");
      // The released read finishes on a worker thread, so wait by the real clock: Date.now and setTimeout are mocked here.
      for (const end = performance.now() + 5000; io.snapshots.size && performance.now() < end;) await new Promise<void>(r => setImmediate(r));
      assert.equal(io.reads, 1, "the attack matrix is read by the same shared load exactly once");
      assert.equal(io.snapshots.size, 0, "every snapshot descriptor is closed");
      if (interruption === "all abort") {
        assert.equal(emb.calls, 0);
      }
    } finally { owner.abort(); waiter.abort(); io.release(); await Promise.all([first, second]); }
  });
}

for (const fault of ["ordinary write", "partial write", "first sync", "selector rename", "rename took effect"] as const) {
  test(`2: failed generation cleanup after ${fault}`, async t => {
    const home = profile(`staging-${fault.replaceAll(" ", "-")}`), dir = library(home);
    endpoint(t);
    const previous = guard.loadLibrary()!, before = fs.readdirSync(dir).sort();
    const file = importText(home), open = fs.openSync, sync = fs.fsyncSync, rename = fs.renameSync;
    const original = Object.assign(new Error("injected disk failure"), { code: "ENOSPC" });
    let attempted: string | undefined, ordinaryFd: number | undefined;
    t.mock.method(fs, "openSync", ((name: fs.PathLike, ...args: unknown[]) => {
      const match = /^g-([0-9a-f]{16})-/.exec(path.basename(String(name)));
      if (match && match[1] !== previous.meta.generation) attempted = match[1];
      if (fault === "ordinary write" && String(name).includes("-ordinary.f32.") && String(name).endsWith(".tmp")) throw original;
      const fd = Reflect.apply(open, fs, [name, ...args]);
      if (String(name).includes("-ordinary.f32.") && String(name).endsWith(".tmp")) ordinaryFd = fd;
      return fd;
    }) as typeof fs.openSync);
    const write = fs.writeSync, rm = fs.rmSync;
    t.mock.method(fs, "writeSync", ((fd: number, ...args: unknown[]) => {
      if (fault === "partial write" && fd === ordinaryFd) {
        Reflect.apply(write, fs, [fd, Buffer.from("partial")]);
        throw original;
      }
      return Reflect.apply(write, fs, [fd, ...args]);
    }) as typeof fs.writeSync);
    let cleanupFault = false;
    t.mock.method(fs, "rmSync", ((name: fs.PathLike, ...args: unknown[]) => {
      if (fault === "partial write" && !cleanupFault && String(name).includes("-ordinary.f32.") && String(name).endsWith(".tmp")) {
        cleanupFault = true; throw new Error("injected temporary cleanup failure");
      }
      return Reflect.apply(rm, fs, [name, ...args]);
    }) as typeof fs.rmSync);
    t.mock.method(fs, "fsyncSync", (fd: number) => {
      if (fault === "first sync" && isGuardDir(fd, dir)) throw original;
      sync(fd);
    });
    t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === path.join(dir, "meta.json") && fault.includes("rename")) {
        if (fault === "rename took effect") rename(from, to);
        throw original;
      }
      rename(from, to);
    });
    const pending = guard.importFile(file, "new");
    if (fault === "rename took effect") await assert.rejects(pending, /collection "new".*took effect.*Do not repeat.*Check the disk/);
    else await assert.rejects(pending, e => e === original, "cleanup preserves the original failure");
    assert.ok(attempted);
    t.mock.restoreAll(); endpoint(t); guard.forgetLibrary();
    if (fault === "rename took effect") {
      assert.equal(guard.loadLibrary()!.meta.attacks.collections.new, 1);
      for (const name of before.filter(n => n !== "meta.json")) assert.ok(fs.existsSync(path.join(dir, name)));
    } else {
      assert.deepEqual(fs.readdirSync(dir).sort(), before, "no failed generation or temporary file remains");
      assert.deepEqual(guard.loadLibrary(), previous);
      assert.equal(guard.marked(new Float32Array(vector(0)), guard.loadLibrary()!), true);
      assert.equal((await guard.importFile(file, "new")).added, 1, "a retry succeeds");
    }
  });
}

for (const operation of ["setup", "import"] as const) {
  test(`${operation === "setup" ? 3 : 21}: post-publication sync failure reports an active change`, async t => {
    const home = profile(`published-${operation}`), dir = library(home);
    endpoint(t);
    const old = fs.readdirSync(dir).filter(n => n !== "meta.json");
    const sync = fs.fsyncSync; let directorySyncs = 0;
    t.mock.method(fs, "fsyncSync", (fd: number) => {
      if (isGuardDir(fd, dir) && ++directorySyncs === 2)
        throw Object.assign(new Error("PRIVATE SYSTEM ERROR"), { code: "EIO" });
      sync(fd);
    });
    const command = operation === "setup"
      ? guard.setup({ url, model: "replacement", ordinary: ordinary(home) })
      : guard.importFile(importText(home), "new");
    await assert.rejects(command, e => {
      assert.match(String(e), /took effect.*disk could not confirm it was saved.*Do not repeat.*Check the disk/);
      assert.ok(!String(e).includes("PRIVATE SYSTEM ERROR"));
      if (operation === "import") assert.match(String(e), /collection "new"/);
      return true;
    });
    assert.equal(directorySyncs, 2);
    for (const name of old) assert.ok(fs.existsSync(path.join(dir, name)), "old generation must survive uncertain durability");
    guard.forgetLibrary();
    const published = guard.loadLibrary()!;
    assert.equal(loadGuard()!.model, published.meta.model, "saved setting and published library agree");
    if (operation === "setup") assert.equal(published.meta.model, "replacement");
    else assert.equal(published.meta.attacks.collections.new, 1);
    assert.ok("signs" in (await guard.meaningCheck([passage]))!, "later ordinary reads run the meaning check");
  });
}

test("24: interrupted first setup leaves imported texts before any other generation file", async t => {
  const home = profile("interrupted-first"); endpoint(t);
  const open = fs.openSync; let importedWritten = false, interrupted = false;
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (String(to).endsWith("-imported.jsonl")) importedWritten = true;
  });
  t.mock.method(fs, "openSync", ((name: fs.PathLike, ...args: unknown[]) => {
    if (String(name).includes("-attacks.f32.") && String(name).endsWith(".tmp")) {
      assert.equal(importedWritten, true, "even an interruption at the first attack file has an import candidate");
      interrupted = true; throw new Error("simulated interruption");
    }
    return Reflect.apply(open, fs, [name, ...args]);
  }) as typeof fs.openSync);
  await assert.rejects(guard.setup({ url, model: "fake", ordinary: ordinary(home) }), /simulated interruption/);
  assert.equal(interrupted, true);
  t.mock.restoreAll(); endpoint(t);
  // A process killed after imported.jsonl and attacks.f32 cannot run staging cleanup.
  const dir = path.join(home, "guard");
  fs.writeFileSync(path.join(dir, "g-0123456789abcdef-imported.jsonl"), "");
  fs.writeFileSync(path.join(dir, "g-0123456789abcdef-attacks.f32"), "partial vectors");
  await guard.setup({ url, model: "fake", ordinary: ordinary(home) });
  assert.ok(guard.loadLibrary());
});

for (const metadata of ["missing", "damaged", "active"] as const) {
  test(`24: ${metadata} installed-library metadata with lost imported texts still refuses`, async t => {
    const home = profile(`lost-imports-${metadata}`), dir = library(home), emb = endpoint(t);
    fs.rmSync(path.join(dir, "g-0123456789abcdef-imported.jsonl"));
    if (metadata === "missing") fs.rmSync(path.join(dir, "meta.json"));
    if (metadata === "damaged") fs.writeFileSync(path.join(dir, "meta.json"), "{broken");
    const before = fs.readdirSync(dir).sort();
    await assert.rejects(guard.setup({ url, model: "fake", ordinary: ordinary(home) }), metadata === "active"
      ? /guard\/imported.jsonl cannot be read or has an invalid line\. Nothing was changed\./
      : /imported texts cannot be recovered because no imported file was found\. Nothing was changed\./);
    assert.equal(emb.calls, 0);
    assert.deepEqual(fs.readdirSync(dir).sort(), before);
  });
}

for (const same of [true, false]) {
  test(`24: missing selector with ${same ? "identical" : "different"} imported candidates`, async t => {
    const home = profile(`candidate-imports-${same}`), dir = path.join(home, "guard"), emb = endpoint(t);
    fs.mkdirSync(dir, { mode: 0o700 });
    const row = { c: "kept", t: passage, h: guard.textHash(passage) };
    fs.writeFileSync(path.join(dir, "g-0123456789abcdef-imported.jsonl"), JSON.stringify(row) + "\n");
    fs.writeFileSync(path.join(dir, "g-fedcba9876543210-imported.jsonl"), same ? JSON.stringify(row) + "\n" : "");
    fs.writeFileSync(path.join(dir, "g-0123456789abcdef-attacks.f32"), "partial vectors");
    const opts = { url, model: "fake", ordinary: ordinary(home) };
    if (same) {
      await guard.setup(opts);
      assert.equal(guard.loadLibrary()!.meta.attacks.collections.kept, 1, "identical candidates preserve one copy of the imported texts");
      assert.ok(emb.calls > 0);
    } else {
      await assert.rejects(guard.setup(opts), /meta.json is missing and the imported texts cannot be told apart\. Nothing was changed\./);
      assert.equal(emb.calls, 0);
    }
  });
}

for (const count of [1, 2]) for (const prefix of ["g-1111222233334444-", ""]) for (const attackFile of ["attacks.f32", "attacks.jsonl"]) {
  test(`24: missing selector with ${count} imported candidates and ${prefix ? "generation" : "legacy"} ${attackFile} without imports refuses`, async t => {
    const home = profile(`attack-only-${count}-${prefix || "legacy"}-${attackFile}`), dir = path.join(home, "guard"), emb = endpoint(t);
    fs.mkdirSync(dir, { mode: 0o700 });
    const row = { c: "kept", t: passage, h: guard.textHash(passage) };
    for (const generation of ["0123456789abcdef", "fedcba9876543210"].slice(0, count)) {
      fs.writeFileSync(path.join(dir, `g-${generation}-imported.jsonl`), JSON.stringify(row) + "\n");
      fs.writeFileSync(path.join(dir, `g-${generation}-attacks.f32`), "older vectors");
    }
    fs.writeFileSync(path.join(dir, prefix + attackFile), "newer attack records without imported texts");
    const before = Object.fromEntries(fs.readdirSync(dir).map(name => [name, hash(fs.readFileSync(path.join(dir, name)))]));
    await assert.rejects(guard.setup({ url, model: "fake", ordinary: ordinary(home) }),
      /meta.json is missing and the imported texts cannot be recovered because a generation has attack records but no imported file\. Nothing was changed\./);
    assert.equal(emb.calls, 0);
    assert.deepEqual(Object.fromEntries(fs.readdirSync(dir).map(name => [name, hash(fs.readFileSync(path.join(dir, name)))])), before);
  });
}

for (const leftover of ["staging", "damaged", "wrong suffix", "directory", "other file"] as const) {
  test(`24: first setup with only ${leftover} entries`, async t => {
    const home = profile(`temporary-${leftover.replaceAll(" ", "-")}`), emb = endpoint(t);
    const dir = path.join(home, "guard"); fs.mkdirSync(dir, { mode: 0o700 });
    const name = "g-0123456789abcdef-imported.jsonl.fedcba9876543210.tmp";
    if (leftover === "directory") fs.mkdirSync(path.join(dir, name));
    else fs.writeFileSync(path.join(dir, leftover === "wrong suffix" ? name + "extra" : leftover === "other file" ? "unknown" : name), "unfinished");
    if (leftover === "damaged") fs.writeFileSync(path.join(dir, "meta.json"), "{broken");
    const before = fs.readdirSync(dir).sort();
    const command = guard.setup({ url, model: "fake", ordinary: ordinary(home) });
    if (leftover === "staging") {
      await command;
      assert.ok(guard.loadLibrary());
      assert.equal(guard.loadLibrary()!.meta.attacks.count, guard.loadLibrary()!.meta.attacks.starter);
    } else {
      await assert.rejects(command, /imported texts cannot be recovered.*Nothing was changed/);
      assert.equal(emb.calls, 0);
      assert.deepEqual(fs.readdirSync(dir).sort(), before);
    }
  });
}

test("2: selector temporary file is removed after close failure without touching the destination", async t => {
  const home = profile("selector-close"), dir = library(home); endpoint(t);
  const before = fs.readdirSync(dir).sort(), selector = fs.readFileSync(path.join(dir, "meta.json"));
  const open = fs.openSync, close = fs.closeSync, rm = fs.rmSync;
  const original = new Error("injected selector close failure");
  let target: number | undefined, hits = 0;
  t.mock.method(fs, "openSync", ((name: fs.PathLike, ...args: unknown[]) => {
    const fd = Reflect.apply(open, fs, [name, ...args]);
    if (String(name).startsWith(path.join(dir, "meta.json.")) && String(name).endsWith(".tmp")) target = fd;
    return fd;
  }) as typeof fs.openSync);
  t.mock.method(fs, "closeSync", (fd: number) => {
    close(fd);
    if (fd === target) { target = undefined; hits++; throw original; }
  });
  t.mock.method(fs, "rmSync", ((name: fs.PathLike, ...args: unknown[]) => {
    assert.notEqual(String(name), path.join(dir, "meta.json"), "cleanup never removes the selector");
    return Reflect.apply(rm, fs, [name, ...args]);
  }) as typeof fs.rmSync);
  const file = importText(home);
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(guard.importFile(file, "new"), e => e === original);
    assert.deepEqual(fs.readdirSync(dir).sort(), before);
    assert.deepEqual(fs.readFileSync(path.join(dir, "meta.json")), selector);
  }
  assert.equal(hits, 2);
  t.mock.restoreAll(); endpoint(t);
  assert.equal((await guard.importFile(file, "new")).added, 1);
});

test("24: damaged metadata retains the existing identical-candidate refusal", async t => {
  const home = profile("damaged-identical"), dir = library(home), emb = endpoint(t);
  fs.writeFileSync(path.join(dir, "meta.json"), "{damaged");
  fs.writeFileSync(path.join(dir, "g-fedcba9876543210-imported.jsonl"), "");
  const before = Object.fromEntries(fs.readdirSync(dir).map(name => [name, hash(fs.readFileSync(path.join(dir, name)))]));
  await assert.rejects(guard.setup({ url, model: "fake", ordinary: ordinary(home) }), /meta.json is damaged and the imported texts cannot be told apart\. Nothing was changed\./);
  assert.equal(emb.calls, 0);
  assert.deepEqual(Object.fromEntries(fs.readdirSync(dir).map(name => [name, hash(fs.readFileSync(path.join(dir, name)))])), before);
});
