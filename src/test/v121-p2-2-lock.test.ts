// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { acquireActive, extendNext, noteCompletion, reserve, SpacingError, sweepHosts } from "../hosts.js";
import { politeFetch } from "../fetcher.js";
import { breakSpacingLock, OWNERLESS_LOCK_MS, releaseSpacingLock, SPACING_LOCK_WAIT_MS, takeSpacingLock } from "../spacinglock.js";
import { sha256 } from "../store.js";
import { freshHome, neverAsk, serve, text } from "./helper.js";

let sequence = 0;
let origin = `https://p2-lock-${sequence}.example`;
const homes: string[] = [];
const children: { child: ChildProcess; exited: Promise<void> }[] = [];
afterEach(async () => {
  // Failed waits belong to the origin even when a test replaces its store.
  origin = `https://p2-lock-${++sequence}.example`;
  for (const { child, exited } of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});
function setup(site = origin) {
  const h = freshHome(); homes.push(h); neverAsk(h);
  const file = path.join(h, "hosts", sha256(site).slice(0, 32));
  fs.mkdirSync(path.dirname(file), { mode: 0o700 });
  const bytes = JSON.stringify({ v: 1, last: 0, next: 0 });
  fs.writeFileSync(file, bytes, { mode: 0o600 });
  return { h, file, bytes };
}
function age(file: string, ms: number) {
  const old = new Date(Date.now() - ms); fs.utimesSync(file, old, old);
}
function owner(file: string, pid: number, token = "test-owner") {
  fs.writeFileSync(file + ".lock", JSON.stringify({ pid, token }), { mode: 0o600 });
}
function deadPid(): number {
  const c = spawnSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" });
  assert.equal(c.status, 0); const pid = Number(c.stdout.trim());
  assert.ok(pid > 0); assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }); return pid;
}
async function live(file: string) {
  const module = fileURLToPath(new URL("../spacinglock.js", import.meta.url));
  const script = `import {takeSpacingLock,releaseSpacingLock} from ${JSON.stringify(module)};
    const f=${JSON.stringify(file)}, token=takeSpacingLock(f); if(!token) process.exit(2);
    console.log('ready'); const timer=setInterval(()=>{},1000);
    process.on('message', m=>{if(m==='release') setTimeout(()=>{releaseSpacingLock(f,token); clearInterval(timer); process.disconnect();},100);});`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  const exited = new Promise<void>(r => child.once("exit", () => r()));
  children.push({ child, exited });
  await new Promise<void>((resolve, reject) => {
    let out = "", err = "";
    child.stderr!.on("data", d => { err += d; });
    child.stdout!.on("data", d => { out += d; if (out.includes("ready")) resolve(); });
    child.once("error", reject);
    child.once("exit", code => reject(new Error(`holder exited ${code}: ${err}`)));
  });
  return child;
}
function refused(run: () => unknown) {
  assert.throws(run, e => {
    assert.ok(e instanceof SpacingError); assert.match(e.message, /Nothing was sent/);
    assert.match(e.message, /another Tiresias process/i); assert.match(e.message, /Try again/); return true;
  });
}

test("lock: an aged living holder excludes reserve, extension and completion through the bounded wait", async t => {
  const { file, bytes } = setup(); const child = await live(file); age(file + ".lock", 10_000);
  const lockBytes = fs.readFileSync(file + ".lock", "utf8");
  let writes = 0; const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", ((from, to) => { if (String(to) === file) writes++; return rename(from, to); }) as typeof rename);
  const started = performance.now(); refused(() => reserve(origin, 1000, 0));
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= SPACING_LOCK_WAIT_MS - 25 && elapsed < SPACING_LOCK_WAIT_MS + 1500, `bounded wait: ${elapsed}`);
  extendNext(origin, Date.now() + 30_000);
  assert.deepEqual(noteCompletion(origin, Date.now(), Date.now() + 30_000), { published: false });
  assert.equal(writes, 0); assert.equal(fs.readFileSync(file, "utf8"), bytes);
  assert.equal(fs.readFileSync(file + ".lock", "utf8"), lockBytes); assert.ok(child.pid);
});

test("lock: release 100 ms into the wait lets reserve write its reservation", async () => {
  const { file } = setup(); const child = await live(file); child.send("release");
  const started = Date.now(); const slot = reserve(origin, 1000, 0);
  assert.ok(Date.now() - started >= 80); assert.ok(Date.now() - started < SPACING_LOCK_WAIT_MS);
  assert.ok(slot >= started + 80); assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).last, slot);
  assert.equal(fs.existsSync(file + ".lock"), false);
});

test("lock: a dead pid is recovered automatically and reserve proceeds", () => {
  const { file } = setup(); owner(file, deadPid());
  assert.ok(reserve(origin, 1000, 0) <= Date.now()); assert.equal(fs.existsSync(file + ".lock"), false);
});

test("lock: young owner-less locks wait; old empty and malformed locks recover", () => {
  const { file, bytes } = setup(); fs.writeFileSync(file + ".lock", "");
  refused(() => reserve(origin, 1000, 0)); assert.equal(fs.readFileSync(file, "utf8"), bytes);
  assert.equal(fs.readFileSync(file + ".lock", "utf8"), "");
  for (const content of ["", "{broken", "x".repeat(257)]) {
    fs.writeFileSync(file + ".lock", content); age(file + ".lock", OWNERLESS_LOCK_MS + 1000);
    assert.ok(reserve(origin, 0, 0) <= Date.now()); assert.equal(fs.existsSync(file + ".lock"), false);
  }
});

test("lock: own-pid leftover recovers, but a token still held here stays exclusive", () => {
  const { file } = setup(); owner(file, process.pid);
  assert.ok(reserve(origin, 0, 0) <= Date.now());
  assert.equal(fs.existsSync(file + ".lock"), false, "our leftover was recovered and released");
  const token = takeSpacingLock(file)!; assert.ok(token);
  assert.equal(takeSpacingLock(file, 0), null); releaseSpacingLock(file, token);
});

test("lock: replacement between the stale check and guarded removal survives", async t => {
  const { file, bytes } = setup(); const child = await live(file);
  const replacement = fs.readFileSync(file + ".lock", "utf8");
  // The real other process remains alive; recreate the dead lock at this test boundary.
  owner(file, deadPid()); let injected = false; const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", ((from, to) => {
    if (String(to) === file + ".lock.break" && !injected) {
      injected = true; fs.rmSync(file + ".lock"); fs.writeFileSync(file + ".lock", replacement);
    }
    return rename(from, to);
  }) as typeof rename);
  refused(() => reserve(origin, 1000, 0)); assert.equal(injected, true);
  assert.equal(fs.readFileSync(file + ".lock", "utf8"), replacement);
  assert.equal(fs.readFileSync(file, "utf8"), bytes); assert.ok(child.pid);
});

test("lock: a paused breaker cannot age a young empty snapshot into permission to remove a live owner", async t => {
  const { file } = setup(); const child = await live(file);
  owner(file, deadPid()); let now = Date.now(); t.mock.method(Date, "now", () => now);
  const rename = fs.renameSync, read = fs.readFileSync;
  let guarded = false, injected = false;
  t.mock.method(fs, "renameSync", ((from, to) => {
    if (String(to) === file + ".lock.break") {
      // A previous breaker finished and a new creator published an empty, young lock.
      fs.rmSync(file + ".lock"); fs.writeFileSync(file + ".lock", ""); guarded = true;
    }
    return rename(from, to);
  }) as typeof rename);
  t.mock.method(fs, "readFileSync", ((...args: Parameters<typeof read>) => {
    const content = read(...args);
    if (guarded && !injected && typeof args[0] === "number") {
      injected = true;
      // Pause the breaker after its empty read; the creator writes its pid meanwhile.
      owner(file, child.pid!, "new-live-owner"); now += OWNERLESS_LOCK_MS + 1000;
    }
    return content;
  }) as typeof read);
  breakSpacingLock(file); assert.ok(injected);
  assert.equal(JSON.parse(fs.readFileSync(file + ".lock", "utf8")).token, "new-live-owner");
});

test("lock: release preserves a different token", () => {
  const { file } = setup(); const token = takeSpacingLock(file)!; assert.ok(token);
  owner(file, process.pid, "replacement"); releaseSpacingLock(file, token);
  assert.equal(JSON.parse(fs.readFileSync(file + ".lock", "utf8")).token, "replacement");
});

test("lock: a creator displaced while owner-less never enters or removes its replacement", t => {
  const { file } = setup(); const write = fs.writeSync; let injected = false;
  let now = Date.now(); t.mock.method(Date, "now", () => now);
  t.mock.method(fs, "writeSync", ((...args: Parameters<typeof write>) => {
    if (!injected) {
      injected = true; now += OWNERLESS_LOCK_MS + 1;
      fs.rmSync(file + ".lock"); owner(file, process.pid, "replacement");
    }
    return write(...args);
  }) as typeof write);
  assert.equal(takeSpacingLock(file, 0), null);
  assert.equal(JSON.parse(fs.readFileSync(file + ".lock", "utf8")).token, "replacement");
});

test("lock: short owner write refuses and cleans only its own lock", t => {
  const { file, bytes } = setup(); const open = fs.openSync; let stampWrites = 0;
  t.mock.method(fs, "openSync", ((...args: Parameters<typeof open>) => {
    if (String(args[0]).startsWith(file + ".") && String(args[0]).endsWith(".tmp")) stampWrites++;
    return open(...args);
  }) as typeof open);
  t.mock.method(fs, "writeSync", (() => 1) as typeof fs.writeSync);
  refused(() => reserve(origin, 1000, 0)); assert.equal(stampWrites, 0);
  assert.equal(fs.readFileSync(file, "utf8"), bytes);
  assert.equal(fs.existsSync(file + ".lock"), false);
});

test("guard: a dead recovery guard is recovered; a living guard never ages out", async () => {
  const { file } = setup(); const child = await live(file); const pid = child.pid!;
  owner(file, deadPid()); const guard = file + ".lock.break";
  fs.mkdirSync(guard); fs.mkdirSync(path.join(guard, `${pid}.${"a".repeat(24)}`)); age(guard, 2 * 86_400_000);
  breakSpacingLock(file); assert.equal(fs.existsSync(file + ".lock"), true);
  fs.rmdirSync(path.join(guard, `${pid}.${"a".repeat(24)}`)); fs.rmdirSync(guard);
  fs.mkdirSync(guard); fs.mkdirSync(path.join(guard, `${deadPid()}.${"b".repeat(24)}`));
  assert.ok(reserve(origin, 0, 0) <= Date.now()); assert.equal(fs.existsSync(guard), false);
});

test("guard: cleanup cannot remove a newly published guard", t => {
  const { file } = setup(); owner(file, deadPid()); const guard = file + ".lock.break";
  const marker = `${process.pid}.${"c".repeat(24)}`;
  const rmdir = fs.rmdirSync; let injected = false;
  t.mock.method(fs, "rmdirSync", ((p, ...args) => {
    if (String(p) === guard && !injected) {
      injected = true; rmdir(guard); fs.mkdirSync(guard); fs.mkdirSync(path.join(guard, marker));
    }
    return rmdir(p, ...args);
  }) as typeof rmdir);
  breakSpacingLock(file); assert.ok(injected); assert.deepEqual(fs.readdirSync(guard), [marker]);
});

test("sweep: preserves long waits, damage and unreadable records; removes expired valid records", t => {
  const { file } = setup(); const dir = path.dirname(file); const now = Date.now();
  const records: Record<string, string> = {
    long: JSON.stringify({ last: now - 2 * 86_400_000, next: now + 7 * 86_400_000 }),
    damaged: "not JSON", expired: JSON.stringify({ last: 0, next: 0 }), unreadable: JSON.stringify({ last: 0, next: 0 }),
  };
  for (const [n, bytes] of Object.entries(records)) { fs.writeFileSync(path.join(dir, n), bytes); age(path.join(dir, n), 2 * 86_400_000); }
  const open = fs.openSync;
  t.mock.method(fs, "openSync", ((...args: Parameters<typeof open>) => {
    if (String(args[0]) === path.join(dir, "unreadable")) throw Object.assign(new Error("disk read failed"), { code: "EIO" });
    return open(...args);
  }) as typeof open);
  sweepHosts(now);
  for (const n of ["long", "damaged", "unreadable"]) assert.equal(fs.readFileSync(path.join(dir, n), "utf8"), records[n]);
  assert.equal(fs.existsSync(path.join(dir, "expired")), false);
});

test("sweep: skips a living holder's old record and never removes its aged lock", async () => {
  const { file, bytes } = setup(); await live(file); age(file, 2 * 86_400_000); age(file + ".lock", 2 * 86_400_000);
  const lockBytes = fs.readFileSync(file + ".lock", "utf8"); const started = performance.now(); sweepHosts();
  assert.ok(performance.now() - started < 1000, "sweep skips contention without the request wait");
  assert.equal(fs.readFileSync(file, "utf8"), bytes); assert.equal(fs.readFileSync(file + ".lock", "utf8"), lockBytes);
});

test("sweep: uses dead-owner recovery even for a young lock", () => {
  const { file } = setup(); owner(file, deadPid()); sweepHosts(); assert.equal(fs.existsSync(file + ".lock"), false);
});

test("sweep: re-reads a concurrent refresh under the spacing lock", t => {
  const { file } = setup(); age(file, 2 * 86_400_000); const open = fs.openSync; let injected = false;
  const refreshed = JSON.stringify({ v: 1, last: Date.now(), next: Date.now() + 30_000 });
  t.mock.method(fs, "openSync", ((...args: Parameters<typeof open>) => {
    if (String(args[0]) === file + ".lock" && !injected) { injected = true; fs.writeFileSync(file, refreshed); }
    return open(...args);
  }) as typeof open);
  sweepHosts(); assert.ok(injected); assert.equal(fs.readFileSync(file, "utf8"), refreshed);
});

test("ordinary: measures the complete uncontended held request's hosts operations", async t => {
  const { file } = setup();
  const counts = { reads: 0, writes: 0, opens: 0, renames: 0, removals: 0, stats: 0 };
  const fds = new Set<number>(); const open = fs.openSync, close = fs.closeSync;
  t.mock.method(fs, "openSync", ((...args: Parameters<typeof open>) => {
    const fd = open(...args); if (String(args[0]).startsWith(path.dirname(file) + path.sep)) { counts.opens++; fds.add(fd); } return fd;
  }) as typeof open);
  t.mock.method(fs, "closeSync", (fd: number) => { fds.delete(fd); close(fd); });
  for (const [name, key] of [["readFileSync", "reads"], ["writeSync", "writes"], ["fstatSync", "stats"], ["lstatSync", "stats"], ["renameSync", "renames"], ["rmSync", "removals"]] as const) {
    const original = fs[name] as (...args: any[]) => any;
    t.mock.method(fs, name, ((...args: any[]) => {
      if (typeof args[0] === "number" ? fds.has(args[0]) : String(args[0]).startsWith(path.dirname(file) + path.sep)) counts[key]++;
      return original(...args);
    }) as any);
  }
  const release = await acquireActive(origin, new AbortController().signal);
  reserve(origin, 0, 0, true); noteCompletion(origin, Date.now(), Date.now()); release();
  t.mock.restoreAll();
  t.diagnostic(JSON.stringify(counts));
  assert.deepEqual(counts, { reads: 5, writes: 5, opens: 10, renames: 2, removals: 3, stats: 13 });
});

test("network: an aged living spacing holder causes zero arrivals when the bounded wait refuses", async () => {
  process.env.TIRESIAS_ALLOW_PRIVATE = "1";
  const s = await serve((_req, res) => text(res, "page"));
  try {
    const { file, bytes } = setup(s.url); await live(file); age(file + ".lock", 10_000);
    await assert.rejects(politeFetch(s.url + "/page"), SpacingError);
    assert.equal(s.hits.length, 0); assert.equal(fs.readFileSync(file, "utf8"), bytes);
  } finally { await s.close(); }
});

// A pauses after exclusive creation; B holds the breaker guard past A's admission
// and cleanup. Simulated time and injected I/O faults keep this interleaving deterministic.
function refusedSpacing(t: import("node:test").TestContext) {
  const { file } = setup(), lock = file + ".lock", guard = lock + ".break";
  const marker = `${2147483647}.${"d".repeat(24)}`;
  let now = 1_800_000_000_000, fd: number | undefined, paused = false, attempts = 0;
  t.mock.method(Date, "now", () => now);
  const kill = process.kill;
  t.mock.method(process, "kill", ((pid, signal) => pid === 2147483647 ? true : kill(pid, signal)) as typeof kill);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const timeout = globalThis.setTimeout;
  const timers: { delay: number | undefined; timer: NodeJS.Timeout; unrefs: number }[] = [];
  t.mock.method(globalThis, "setTimeout", ((...args: Parameters<typeof setTimeout>) => {
    const timer = timeout(...args), record = { delay: args[1], timer, unrefs: 0 };
    timers.push(record);
    t.mock.method(timer, "unref", () => { record.unrefs++; return timer; });
    return timer;
  }) as typeof setTimeout);
  const open = fs.openSync, write = fs.writeSync, rename = fs.renameSync;
  t.mock.method(fs, "openSync", ((...args: Parameters<typeof open>) => {
    const result = open(...args);
    if (String(args[0]) === lock && Number(args[1]) & fs.constants.O_EXCL) fd = result;
    return result;
  }) as typeof open);
  t.mock.method(fs, "writeSync", ((...args: Parameters<typeof write>) => {
    if (args[0] === fd && !paused) {
      paused = true; now += OWNERLESS_LOCK_MS + 1;
      fs.mkdirSync(guard); fs.mkdirSync(path.join(guard, marker));
    }
    return write(...args);
  }) as typeof write);
  t.mock.method(fs, "renameSync", ((from, to) => {
    if (String(to) === guard) attempts++;
    return rename(from, to);
  }) as typeof rename);
  const releaseGuard = () => { fs.rmdirSync(path.join(guard, marker)); fs.rmdirSync(guard); };
  t.after(() => {
    // Settle retained descriptors even if an assertion fails.
    if (fs.existsSync(guard)) releaseGuard();
    t.mock.timers.tick(10_000);
  });
  assert.equal(takeSpacingLock(file, 0), null);
  assert.ok(paused);
  assert.equal(JSON.parse(fs.readFileSync(lock, "utf8")).pid, process.pid, "B's recheck sees A's living PID");
  return { file, lock, guard, fd: fd!, timers, releaseGuard, attempts: () => attempts };
}

for (const closed of [false, true]) test(`closing B: a success-path close failure never reuses the descriptor (closed=${closed})`, t => {
  const { file } = setup(), lock = file + ".lock";
  t.mock.method(Date, "now", () => 1_800_000_000_000);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const open = fs.openSync, close = fs.closeSync, stat = fs.fstatSync;
  let fd: number | undefined, replacement: number | undefined, attempted = false;
  const touches: string[] = [];
  t.mock.method(fs, "openSync", ((...args: Parameters<typeof open>) => {
    const result = open(...args);
    if (String(args[0]) === lock && Number(args[1]) & fs.constants.O_EXCL) fd = result;
    return result;
  }) as typeof open);
  t.mock.method(fs, "fstatSync", ((n, ...args) => {
    if (attempted && n === fd) touches.push("stat");
    return stat(n, ...args);
  }) as typeof stat);
  t.mock.method(fs, "closeSync", (n: number) => {
    if (n !== fd) return close(n);
    if (attempted) { touches.push("close"); return; }
    attempted = true;
    if (closed) {
      close(n);
      replacement = open(file, "r");
      assert.equal(replacement, n, "force immediate descriptor reuse by an unrelated file");
    }
    throw Object.assign(new Error("injected close failure"), { code: "EIO" });
  });
  t.after(() => close(replacement ?? fd!));
  assert.equal(takeSpacingLock(file, 0), null);
  assert.ok(attempted);
  t.mock.timers.tick(10_000);
  breakSpacingLock(file);
  assert.deepEqual(touches, [], "a close attempt permanently ends descriptor ownership");
  assert.equal(fs.existsSync(lock), false, "the refused published token is cleaned up");
  assert.doesNotThrow(() => stat(replacement ?? fd!), "no retry closes the unrelated/uncertain descriptor");
});

test("closing B: a deferred cleanup close failure is final even if the descriptor is reused", t => {
  const s = refusedSpacing(t), close = fs.closeSync, stat = fs.fstatSync;
  let replacement: number | undefined, attempts = 0;
  t.mock.method(fs, "closeSync", (n: number) => {
    if (n !== s.fd) return close(n);
    attempts++;
    if (attempts > 1) return;
    close(n);
    replacement = fs.openSync(s.file, "r");
    assert.equal(replacement, n);
    throw Object.assign(new Error("injected cleanup close failure"), { code: "EIO" });
  });
  t.after(() => { if (replacement !== undefined) close(replacement); });
  s.releaseGuard(); t.mock.timers.tick(50);
  breakSpacingLock(s.file); t.mock.timers.tick(10_000);
  assert.equal(attempts, 1);
  assert.equal(fs.existsSync(s.lock), false);
  assert.doesNotThrow(() => stat(replacement!));
});

for (const revisit of ["timer", "take", "break", "sweep", "replacement"] as const) {
  test(`closing B: token cleanup after a close failure settles through ${revisit}`, t => {
    const { file } = setup(), lock = file + ".lock", guard = lock + ".break";
    const now = 1_800_000_000_000, pid = 2147483647, marker = `${pid}.${"e".repeat(24)}`;
    t.mock.method(Date, "now", () => now);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    fs.utimesSync(file, new Date(now), new Date(now));
    const kill = process.kill, open = fs.openSync, close = fs.closeSync, stat = fs.fstatSync;
    t.mock.method(process, "kill", ((p, signal) => p === pid ? true : kill(p, signal)) as typeof kill);
    let fd: number | undefined, replacement: number | undefined, injected = false;
    t.mock.method(fs, "openSync", ((...args: Parameters<typeof open>) => {
      const result = open(...args);
      if (String(args[0]) === lock && Number(args[1]) & fs.constants.O_EXCL) fd = result;
      return result;
    }) as typeof open);
    t.mock.method(fs, "closeSync", (n: number) => {
      if (n !== fd || injected) return close(n);
      injected = true; close(n);
      replacement = open(file, "r"); assert.equal(replacement, n);
      fs.mkdirSync(guard); fs.mkdirSync(path.join(guard, marker));
      throw Object.assign(new Error("close completed but reported failure"), { code: "EIO" });
    });
    t.after(() => { if (replacement !== undefined) close(replacement); });
    assert.equal(takeSpacingLock(file, 0), null);
    assert.ok(injected); assert.ok(fs.existsSync(lock));
    const oldToken = JSON.parse(fs.readFileSync(lock, "utf8")).token;
    assert.equal(takeSpacingLock(file, 0), null, "a busy cleanup cannot admit a writer");
    fs.rmdirSync(path.join(guard, marker)); fs.rmdirSync(guard);
    if (revisit === "replacement") { fs.rmSync(lock); owner(file, pid, "another-process"); }
    if (revisit === "take") {
      const token = takeSpacingLock(file, 0); assert.ok(token);
      releaseSpacingLock(file, oldToken);
      assert.equal(JSON.parse(fs.readFileSync(lock, "utf8")).token, token, "old release preserves the new holder");
      releaseSpacingLock(file, token);
    } else if (revisit === "break") breakSpacingLock(file);
    else if (revisit === "sweep") sweepHosts(now);
    else t.mock.timers.tick(50);
    t.mock.timers.tick(10_000);
    assert.doesNotThrow(() => stat(replacement!), "all revisits preserve the reused descriptor");
    if (revisit === "replacement") assert.equal(JSON.parse(fs.readFileSync(lock, "utf8")).token, "another-process");
    else assert.equal(fs.existsSync(lock), false);
    assert.equal(fs.existsSync(guard), false);
  });
}

test("closing B: pending refused cleanup permits process exit and another process recovers the lock", () => {
  const { file } = setup();
  const module = fileURLToPath(new URL("../spacinglock.js", import.meta.url));
  const script = `import fs from 'node:fs'; import {takeSpacingLock,OWNERLESS_LOCK_MS} from ${JSON.stringify(module)};
    const file=${JSON.stringify(file)}, guard=file+'.lock.break';
    const write=fs.writeSync; let paused=false, now=1800000000000; Date.now=()=>now;
    fs.writeSync=(...args)=>{if(!paused){paused=true; now+=OWNERLESS_LOCK_MS+1;
      fs.mkdirSync(guard); fs.mkdirSync(guard+'/${process.pid}.${"f".repeat(24)}');} return write(...args);};
    if(takeSpacingLock(file,0)!==null) process.exitCode=2;
    if(!paused || !fs.existsSync(file+'.lock')) process.exitCode=3;`;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 10_000 });
  assert.equal(child.error, undefined, "the unref'ed retry must not keep the child alive");
  assert.equal(child.status, 0, child.stderr);
  let token: string | null = null;
  // One attempt reaps the abandoned guard, one removes the dead lock, one creates ours. No sleeps.
  for (let i = 0; i < 3 && !token; i++) token = takeSpacingLock(file, 0);
  assert.ok(token); releaseSpacingLock(file, token);
  assert.equal(fs.existsSync(file + ".lock"), false);
  assert.equal(fs.existsSync(file + ".lock.break"), false);
});

test("closing B: a refused creator automatically removes its inode after B releases the guard", t => {
  const s = refusedSpacing(t);
  assert.doesNotThrow(() => fs.fstatSync(s.fd), "retain the descriptor to pin the refused inode");
  s.releaseGuard();
  t.mock.timers.tick(50);
  assert.equal(fs.existsSync(s.lock), false, "automatic cleanup needs no subsequent acquisition");
  assert.throws(() => fs.fstatSync(s.fd), { code: "EBADF" });
  const settled = s.attempts(); t.mock.timers.tick(10_000);
  assert.equal(s.attempts(), settled);
  const token = takeSpacingLock(s.file, 0); assert.ok(token); releaseSpacingLock(s.file, token);
});

test("closing B: one unref'ed retry backs off and settlement cancels the outstanding timer", t => {
  const s = refusedSpacing(t);
  for (const delay of [50, 100, 200, 400, 800, 1000, 1000]) t.mock.timers.tick(delay);
  assert.equal(s.attempts(), 9, "one admission, one cleanup, seven background attempts");
  assert.deepEqual(s.timers.map(r => r.delay), [50, 100, 200, 400, 800, 1000, 1000, 1000]);
  assert.ok(s.timers.every(r => r.unrefs === 1));
  // An explicit revisit must reuse the timer while the guard is still busy.
  assert.equal(takeSpacingLock(s.file, 0), null);
  assert.equal(s.timers.length, 8);
  const clear = t.mock.method(globalThis, "clearTimeout");
  s.releaseGuard();
  const token = takeSpacingLock(s.file, 0); assert.ok(token);
  assert.ok(clear.mock.calls.some(c => c.arguments[0] === s.timers.at(-1)!.timer));
  releaseSpacingLock(s.file, token);
  const settled = s.attempts(); t.mock.timers.tick(10_000);
  assert.equal(s.attempts(), settled);
});

for (const fault of ["replacement", "absent", "stat", "remove", "release"] as const) {
  test(`closing B: deferred cleanup handles ${fault} without touching another inode`, t => {
    const s = refusedSpacing(t);
    const ours = fs.fstatSync(s.fd);
    if (fault === "replacement" || fault === "absent") fs.rmSync(s.lock);
    if (fault === "replacement") {
      owner(s.file, process.pid, "replacement");
      assert.notEqual(fs.statSync(s.lock).ino, ours.ino, "the open descriptor prevents inode reuse");
    }
    s.releaseGuard();
    const stat = fs.lstatSync, rm = fs.rmSync, rmdir = fs.rmdirSync;
    let injected = false;
    const fail = () => { injected = true; throw Object.assign(new Error("injected cleanup fault"), { code: "EIO" }); };
    if (fault === "stat") t.mock.method(fs, "lstatSync", ((p, ...args) => {
      if (String(p) === s.lock && !injected) fail();
      return Reflect.apply(stat, fs, [p, ...args]);
    }) as typeof stat);
    if (fault === "remove") t.mock.method(fs, "rmSync", ((p, ...args) => {
      if (String(p) === s.lock && !injected) fail();
      return rm(p, ...args);
    }) as typeof rm);
    if (fault === "release") t.mock.method(fs, "rmdirSync", ((p, ...args) => {
      if (String(p).startsWith(s.guard + "/") && !injected) fail();
      return rmdir(p, ...args);
    }) as typeof rmdir);
    t.mock.timers.tick(50);
    if (["stat", "remove", "release"].includes(fault)) {
      assert.ok(injected); assert.doesNotThrow(() => fs.fstatSync(s.fd));
      t.mock.timers.tick(100);
    }
    assert.throws(() => fs.fstatSync(s.fd), { code: "EBADF" });
    if (fault === "replacement") assert.equal(JSON.parse(fs.readFileSync(s.lock, "utf8")).token, "replacement");
    else assert.equal(fs.existsSync(s.lock), false);
    const settled = s.attempts(); t.mock.timers.tick(10_000);
    assert.equal(s.attempts(), settled, "settlement stops every retry");
  });
}
