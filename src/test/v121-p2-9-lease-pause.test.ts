// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { Refused } from "../errors.js";
import { acquireActive, ACTIVE_STALE_MS, SpacingError } from "../hosts.js";
import { leaseCount } from "../lifetime.js";
import { releaseLock, takeLock } from "../ownedlock.js";
import { sha256 } from "../store.js";
import { freshHome, neverAsk } from "./helper.js";

const env = { ...process.env };
const homes: string[] = [];
const pendingCleanups: (() => Promise<void>)[] = [];
let sequence = 0;
afterEach(async () => {
  for (const cleanup of pendingCleanups.splice(0)) await cleanup();
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
  for (const key of ["TIRESIAS_HOME", "TIRESIAS_HOST_SPACING_MS", "TIRESIAS_SAFE_BROWSING", "TIRESIAS_CONFIRM", "TIRESIAS_DOORS_DEFAULT"]) {
    if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key];
  }
});
function setup(t: TestContext) {
  const origin = `https://p2-lease-pause-${++sequence}.example`;
  const home = freshHome(); homes.push(home); neverAsk(home);
  const lease = path.join(home, "hosts", sha256(origin).slice(0, 32)) + ".active";
  fs.mkdirSync(path.dirname(lease), { mode: 0o700 });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  return { origin, lease, advance(ms = ACTIVE_STALE_MS + 1000) { now += ms; } };
}
const error = () => Object.assign(new Error("injected EIO"), { code: "EIO" });
const creating = (flags: unknown) => typeof flags === "number" && (flags & fs.constants.O_EXCL) !== 0;
const snapshot = (file: string) => {
  const st = fs.lstatSync(file);
  return { bytes: fs.readFileSync(file, "utf8"), dev: st.dev, ino: st.ino };
};
async function waitsBehind(origin: string) {
  const controller = new AbortController();
  let held = 0, release: (() => void) | undefined;
  const c = acquireActive(origin, controller.signal, () => held++);
  controller.abort(new Error("C stopped while waiting behind B"));
  try {
    await assert.rejects(async () => { release = await c; }, /C stopped while waiting behind B/);
    assert.equal(held, 0);
  } finally { release?.(); }
}

test("paused creator: A refuses after B recovers, B's exact lease survives and C waits", async t => {
  const s = setup(t), before = leaseCount();
  const open = fs.openSync, write = fs.writeSync;
  let aFd: number | undefined, paused = false, aHeld = 0, bHeld = 0;
  let b: Promise<() => void> | undefined, expected: ReturnType<typeof snapshot> | undefined;
  let releaseA: (() => void) | undefined, releaseB: (() => void) | undefined;
  t.mock.method(fs, "openSync", ((...args: Parameters<typeof open>) => {
    const fd = open(...args);
    if (String(args[0]) === s.lease && creating(args[1]) && !paused && aFd === undefined) aFd = fd;
    return fd;
  }) as typeof open);
  t.mock.method(fs, "writeSync", ((...args: Parameters<typeof write>) => {
    if (args[0] === aFd && !paused) {
      paused = true;
      assert.equal(fs.readFileSync(s.lease, "utf8"), "");
      s.advance();
      // B's real recovery and acquisition finish synchronously before A's write resumes.
      b = acquireActive(s.origin, new AbortController().signal, () => bHeld++);
      void b.catch(() => {});
      expected = snapshot(s.lease);
    }
    return write(...args);
  }) as typeof write);
  try {
    let failure: unknown;
    try { releaseA = await acquireActive(s.origin, new AbortController().signal, () => aHeld++); }
    catch (e) { failure = e; }
    releaseB = await b;
    assert.ok(paused);
    assert.equal(bHeld, 1);
    assert.deepEqual(snapshot(s.lease), expected);
    await waitsBehind(s.origin);
    assert.deepEqual(snapshot(s.lease), expected);
    assert.ok(failure instanceof SpacingError);
    assert.equal(aHeld, 0);
    assert.equal(leaseCount(), before + 1);
  } finally {
    t.mock.restoreAll();
    releaseA?.(); releaseB?.();
  }
  assert.equal(leaseCount(), before);
});

test("paused close error: B's previously authorized recovery survives A's token cleanup", async t => {
  const s = setup(t), before = leaseCount();
  const open = fs.openSync, write = fs.writeSync, close = fs.closeSync, rm = fs.rmSync;
  const bController = new AbortController();
  let aFd: number | undefined, paused = false, bRemoving = false, deferredRemove = false, deferredRelease = false;
  let aHeld = 0, bHeld = 0, closeErrors = 0;
  let pausedB: Promise<unknown> | undefined, b: Promise<() => void> | undefined;
  let expected: ReturnType<typeof snapshot> | undefined, releaseB: (() => void) | undefined;
  const resumeB = () => {
    assert.ok(deferredRemove && deferredRelease, "B checked the old empty lease under its guard");
    rm(s.lease, { force: true });
    rm(s.lease + ".lock", { force: true });
    b = acquireActive(s.origin, new AbortController().signal, () => bHeld++);
    void b.catch(() => {});
    expected = snapshot(s.lease);
  };
  t.mock.method(fs, "openSync", ((...args: Parameters<typeof open>) => {
    const fd = open(...args);
    if (String(args[0]) === s.lease && creating(args[1]) && !paused && aFd === undefined) aFd = fd;
    return fd;
  }) as typeof open);
  t.mock.method(fs, "writeSync", ((...args: Parameters<typeof write>) => {
    if (args[0] === aFd && !paused) {
      paused = true; s.advance(); bRemoving = true;
      // Step B's real guarded stale check up to unlink. Defer that unlink and guard
      // release, then abort its poll so no real wait is needed. resumeB finishes it.
      pausedB = acquireActive(s.origin, bController.signal).catch(e => e);
      bRemoving = false;
    }
    return write(...args);
  }) as typeof write);
  t.mock.method(fs, "rmSync", (file: fs.PathLike, opts?: fs.RmOptions) => {
    if (bRemoving && String(file) === s.lease) {
      deferredRemove = true;
      bController.abort(new Error("B paused before its authorized removal"));
      return;
    }
    if (bRemoving && String(file) === s.lease + ".lock") { deferredRelease = true; return; }
    if (String(file) === s.lease && !b) {
      // On the old code A gets here after reading its own token without a guard.
      // B resumes and acquires before A's pending unlink is allowed to finish.
      resumeB();
    }
    rm(file, opts);
  });
  t.mock.method(fs, "closeSync", (fd: number) => {
    close(fd);
    if (fd === aFd) { aFd = undefined; closeErrors++; throw error(); }
  });
  try {
    await assert.rejects(acquireActive(s.origin, new AbortController().signal, () => aHeld++), SpacingError);
    assert.match(String(await pausedB), /B paused before its authorized removal/);
    if (!b) resumeB(); // fixed A refused while B still held the recovery guard
    releaseB = await b;
    assert.equal(closeErrors, 1);
    assert.equal(aHeld, 0);
    assert.equal(bHeld, 1);
    assert.deepEqual(snapshot(s.lease), expected, "A cannot unlink B after its token check");
    await waitsBehind(s.origin);
    assert.deepEqual(snapshot(s.lease), expected);
    assert.equal(leaseCount(), before + 1);
  } finally { t.mock.restoreAll(); releaseB?.(); }
  assert.equal(leaseCount(), before);
});

for (const content of ["", "{unfinished"]) {
  test(`paused reader: a young ${content ? "unparseable" : "empty"} snapshot cannot age into stale permission`, async t => {
    const s = setup(t);
    const open = fs.openSync, read = fs.readFileSync;
    const controller = new AbortController();
    fs.writeFileSync(s.lease, "");
    const old = new Date(Date.now() - ACTIVE_STALE_MS - 1000);
    fs.utimesSync(s.lease, old, old);
    let guarded = false, paused = false, held = 0;
    const replacement = JSON.stringify({ v: 1, pid: process.pid, token: "young-writer" });
    t.mock.method(fs, "openSync", ((...args: Parameters<typeof open>) => {
      const fd = open(...args);
      if (String(args[0]) === s.lease + ".lock" && creating(args[1])) {
        // The initial stale check saw an old file. A new empty writer appears before
        // the guarded recheck, whose snapshot is young when its read begins.
        fs.writeFileSync(s.lease, content);
        const young = new Date(Date.now()); fs.utimesSync(s.lease, young, young);
        guarded = true;
      }
      return fd;
    }) as typeof open);
    t.mock.method(fs, "readFileSync", ((...args: Parameters<typeof read>) => {
      const bytes = read(...args);
      if (guarded && !paused && typeof args[0] === "number" && bytes === content) {
        paused = true;
        s.advance();
        fs.writeFileSync(s.lease, replacement);
        controller.abort(new Error("reader stopped after its paused read"));
      }
      return bytes;
    }) as typeof read);
    let release: (() => void) | undefined;
    try {
      await assert.rejects(async () => { release = await acquireActive(s.origin, controller.signal, () => held++); }, Refused);
      assert.ok(paused);
      assert.equal(held, 0);
      assert.equal(fs.readFileSync(s.lease, "utf8"), replacement);
    } finally { t.mock.restoreAll(); release?.(); }
  });
}

for (const fault of ["guard busy", "fstat failure", "lstat failure", "guard release failure"] as const) {
  test(`paused admission: ${fault} refuses before onHeld and avoids unguarded token cleanup`, async t => {
    const s = setup(t), before = leaseCount();
    const open = fs.openSync, write = fs.writeSync, fstat = fs.fstatSync, lstat = fs.lstatSync, rm = fs.rmSync;
    let aFd: number | undefined, paused = false, hits = 0, held = 0, tokenReads = 0;
    if (fault === "guard busy") fs.writeFileSync(s.lease + ".lock", JSON.stringify({ pid: process.pid, token: "busy" }));
    t.mock.method(fs, "openSync", ((...args: Parameters<typeof open>) => {
      if (String(args[0]) === s.lease && !creating(args[1])) tokenReads++;
      if (String(args[0]) === s.lease + ".lock" && creating(args[1]) && fault === "guard busy") {
        hits++;
        // The holder releases after cleanup's first busy attempt, during its async retry.
        if (hits === 2) setTimeout(() => rm(s.lease + ".lock"), 0);
      }
      const fd = open(...args);
      if (String(args[0]) === s.lease && creating(args[1])) aFd = fd;
      return fd;
    }) as typeof open);
    t.mock.method(fs, "writeSync", ((...args: Parameters<typeof write>) => {
      if (args[0] === aFd && !paused) { paused = true; s.advance(); }
      return write(...args);
    }) as typeof write);
    t.mock.method(fs, "fstatSync", ((...args: Parameters<typeof fstat>) => {
      if (args[0] === aFd && fault === "fstat failure") { hits++; throw error(); }
      return fstat(...args);
    }) as typeof fstat);
    t.mock.method(fs, "lstatSync", ((...args: Parameters<typeof lstat>) => {
      if (String(args[0]) === s.lease && fault === "lstat failure") { hits++; throw error(); }
      return lstat(...args);
    }) as typeof lstat);
    t.mock.method(fs, "rmSync", (file: fs.PathLike, opts?: fs.RmOptions) => {
      if (String(file) === s.lease + ".lock" && fault === "guard release failure") { hits++; throw error(); }
      rm(file, opts);
    });
    let release: (() => void) | undefined;
    try {
      await assert.rejects(async () => { release = await acquireActive(s.origin, new AbortController().signal, () => held++); }, SpacingError);
      assert.ok(paused && hits > 0, "the delayed admission reached the injected failure");
      assert.equal(held, 0);
      assert.equal(tokenReads, 0, "complete stayed false, so cleanup cannot read then unlink without the guard");
      if (fault === "guard busy") {
        assert.equal(fs.existsSync(s.lease), false, "the bounded retry cleans our stranded lease after guard release");
        assert.equal(leaseCount(), before);
        t.mock.restoreAll();
        release = await acquireActive(s.origin, new AbortController().signal);
        release(); release = undefined;
        assert.equal(fs.existsSync(s.lease), false, "next acquisition cleans the stranded lease and succeeds");
      } else {
        t.mock.restoreAll();
        // Transient disk faults have ended. Retry any cleanup before taking a new turn.
        release = await acquireActive(s.origin, new AbortController().signal);
        release(); release = undefined;
      }
      assert.equal(leaseCount(), before);
    } finally { t.mock.restoreAll(); release?.(); }
  });
}

for (const replace of [false, true]) {
  test(`paused refusal: guard outlasts bounded retry, later cleanup ${replace ? "preserves replacement and forgets ours" : "removes ours and admits the next request"}`, async t => {
    const s = setup(t), before = leaseCount();
    const write = fs.writeSync, open = fs.openSync;
    let fd: number | undefined, paused = false, held = 0, guardAttempts = 0;
    fs.writeFileSync(s.lease + ".lock", JSON.stringify({ pid: process.pid, token: "busy" }));
    t.mock.method(fs, "openSync", ((...args: Parameters<typeof open>) => {
      if (String(args[0]) === s.lease + ".lock" && creating(args[1])) guardAttempts++;
      const result = open(...args);
      if (String(args[0]) === s.lease && creating(args[1])) fd = result;
      return result;
    }) as typeof open);
    t.mock.method(fs, "writeSync", ((...args: Parameters<typeof write>) => {
      if (args[0] === fd && !paused) { paused = true; s.advance(); }
      return write(...args);
    }) as typeof write);
    const start = performance.now();
    await assert.rejects(acquireActive(s.origin, new AbortController().signal, () => held++), SpacingError);
    assert.ok(performance.now() - start < 1000, "busy cleanup returns promptly even with a frozen wall clock");
    assert.ok(guardAttempts >= 3 && guardAttempts <= 5, "cleanup makes only a fixed short retry");
    assert.equal(held, 0);
    assert.equal(leaseCount(), before + 1, "exit cleanup remains registered after the retry expires");
    const ours = snapshot(s.lease);
    // A further acquisition while the guard stays busy must keep responsibility too.
    await assert.rejects(acquireActive(s.origin, new AbortController().signal), SpacingError);
    assert.deepEqual(snapshot(s.lease), ours);
    assert.equal(leaseCount(), before + 1);
    t.mock.restoreAll();
    let expected: ReturnType<typeof snapshot> | undefined;
    if (replace) {
      // The guard holder replaces the file while A still owns its original descriptor.
      fs.rmSync(s.lease);
      fs.writeFileSync(s.lease, JSON.stringify({ v: 1, pid: process.pid, token: "B" }));
      expected = snapshot(s.lease);
      assert.notEqual(expected.ino, ours.ino);
    }
    fs.rmSync(s.lease + ".lock");
    if (replace) {
      await waitsBehind(s.origin);
      assert.deepEqual(snapshot(s.lease), expected, "the replacement survives cleanup byte for byte and inode for inode");
    } else {
      const release = await acquireActive(s.origin, new AbortController().signal);
      release();
      assert.equal(fs.existsSync(s.lease), false);
    }
    assert.equal(leaseCount(), before, "no refused lease remains registered");
  });
}

// Freeze only timers; the two initial 10 ms waits and every background retry are
// stepped separately so B certainly outlasts all three initial cleanup attempts.
async function pendingRefusal(t: TestContext) {
  const s = setup(t), before = leaseCount();
  const guard = takeLock(s.lease, 0)!;
  assert.ok(guard);
  const open = fs.openSync, write = fs.writeSync;
  let fd: number | undefined, paused = false, attempts = 0;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const timeout = globalThis.setTimeout;
  const timers: { delay: number | undefined; timer: NodeJS.Timeout; unrefs: number }[] = [];
  t.mock.method(globalThis, "setTimeout", ((...args: Parameters<typeof setTimeout>) => {
    const timer = timeout(...args), record = { delay: args[1], timer, unrefs: 0 };
    timers.push(record);
    t.mock.method(timer, "unref", () => { record.unrefs++; return timer; });
    return timer;
  }) as typeof setTimeout);
  t.mock.method(fs, "openSync", ((...args: Parameters<typeof open>) => {
    if (String(args[0]) === s.lease + ".lock" && creating(args[1])) attempts++;
    const result = open(...args);
    if (String(args[0]) === s.lease && creating(args[1])) fd = result;
    return result;
  }) as typeof open);
  t.mock.method(fs, "writeSync", ((...args: Parameters<typeof write>) => {
    if (args[0] === fd && !paused) { paused = true; s.advance(); }
    return write(...args);
  }) as typeof write);
  // Even a failing assertion must settle the descriptor and registration.
  pendingCleanups.push(async () => {
    t.mock.timers.reset(); t.mock.restoreAll();
    releaseLock(s.lease, guard);
    fs.rmSync(s.lease, { force: true });
    (await acquireActive(s.origin, new AbortController().signal))();
  });
  const refused = assert.rejects(acquireActive(s.origin, new AbortController().signal), SpacingError);
  t.mock.timers.tick(10); await Promise.resolve();
  t.mock.timers.tick(10); await refused;
  assert.equal(attempts, 4, "one admission and three cleanup guard attempts failed");
  assert.equal(leaseCount(), before + 1);
  return { ...s, before, fd: fd!, timers, attempts: () => attempts,
    releaseGuard() {
      assert.equal(JSON.parse(fs.readFileSync(s.lease, "utf8")).pid, process.pid, "B sees A's live PID and preserves it");
      releaseLock(s.lease, guard);
    } };
}

test("automatic retry: after B releases, C in another process acquires without another request by A", async t => {
  const s = await pendingRefusal(t);
  s.releaseGuard();
  t.mock.timers.tick(30); // first retry at 50 ms, after the initial 20 ms
  assert.equal(leaseCount(), s.before, "the automatic attempt settles A without another acquisition");
  assert.equal(fs.existsSync(s.lease), false);
  assert.throws(() => fs.fstatSync(s.fd), { code: "EBADF" });
  const script = `
    import { acquireActive } from ${JSON.stringify(new URL("../hosts.js", import.meta.url).href)};
    (await acquireActive(${JSON.stringify(s.origin)}, new AbortController().signal))();
  `;
  await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], { timeout: 3000 });
  assert.equal(fs.existsSync(s.lease), false, "C acquired and released its own lease");
});

test("automatic retry: capped unref timers are cancelled when another cleanup attempt settles", async t => {
  const s = await pendingRefusal(t);
  // Keep B busy through the entire exponential ramp and two capped attempts.
  for (const delay of [30, 100, 200, 400, 800, 1000, 1000]) t.mock.timers.tick(delay);
  assert.equal(s.attempts(), 11, "seven automatic attempts ran without another site request");
  const retries = s.timers.filter(record => record.delay !== 10);
  assert.deepEqual(retries.map(record => record.delay), [50, 100, 200, 400, 800, 1000, 1000, 1000]);
  assert.ok(retries.every(record => record.unrefs === 1), "every background timer is unref'ed");
  const clear = t.mock.method(globalThis, "clearTimeout");
  s.releaseGuard();
  (await acquireActive(s.origin, new AbortController().signal))();
  assert.ok(clear.mock.calls.some(call => call.arguments[0] === retries.at(-1)!.timer), "settling cancels the outstanding timer");
  assert.equal(leaseCount(), s.before);
  const settled = s.attempts();
  t.mock.timers.tick(10_000);
  assert.equal(s.attempts(), settled, "no guard attempts after cleanup is done");
});

test("automatic retry: a replacement survives and the refused inode is forgotten", async t => {
  const s = await pendingRefusal(t), ours = snapshot(s.lease);
  // B replaces the name while A's original descriptor pins its inode.
  fs.rmSync(s.lease);
  fs.writeFileSync(s.lease, JSON.stringify({ v: 1, pid: process.pid, token: "B" }));
  const replacement = snapshot(s.lease);
  assert.notEqual(replacement.ino, ours.ino);
  s.releaseGuard();
  t.mock.timers.tick(30);
  assert.equal(leaseCount(), s.before, "automatic cleanup settles even though the name was replaced");
  assert.deepEqual(snapshot(s.lease), replacement);
  assert.throws(() => fs.fstatSync(s.fd), { code: "EBADF" });
  const settled = s.attempts();
  t.mock.timers.tick(10_000);
  assert.equal(s.attempts(), settled);
  assert.deepEqual(snapshot(s.lease), replacement, "no later retry touches B");
});

test("automatic retry: lifetime shutdown with a free guard returns before its bound", async t => {
  const s = setup(t);
  const script = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { mock } from 'node:test';
    import { acquireActive, ACTIVE_STALE_MS, SpacingError } from ${JSON.stringify(new URL("../hosts.js", import.meta.url).href)};
    import { finish, leaseCount } from ${JSON.stringify(new URL("../lifetime.js", import.meta.url).href)};
    import { releaseLock, takeLock } from ${JSON.stringify(new URL("../ownedlock.js", import.meta.url).href)};
    const { origin, lease } = ${JSON.stringify(s)};
    let now = Date.now(), fd, held = 0;
    mock.method(Date, 'now', () => now);
    const guard = takeLock(lease, 0);
    assert.ok(guard);
    const open = fs.openSync, write = fs.writeSync;
    mock.method(fs, 'openSync', (...args) => {
      const result = open(...args);
      if (String(args[0]) === lease && (args[1] & fs.constants.O_EXCL)) fd = result;
      return result;
    });
    mock.method(fs, 'writeSync', (...args) => {
      if (args[0] === fd) now += ACTIVE_STALE_MS;
      return write(...args);
    });
    await assert.rejects(acquireActive(origin, new AbortController().signal, () => held++), SpacingError);
    assert.equal(held, 0);
    assert.equal(leaseCount(), 1);
    releaseLock(lease, guard);
    // Use real time for shutdown: the automatic retry must settle during idle(),
    // without waiting the 2-second bound or the 10-second cancellation grace.
    mock.restoreAll();
    const start = performance.now();
    await finish(2000);
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 500, 'shutdown took ' + elapsed + ' ms');
    console.log('free-guard finish(2000): ' + elapsed.toFixed(1) + ' ms');
    assert.equal(fs.existsSync(lease), false);
    assert.equal(leaseCount(), 0);
    assert.throws(() => fs.fstatSync(fd), { code: 'EBADF' });
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], { timeout: 3000 });
  t.diagnostic(stdout.trim());
});

const calls = ["openSync", "readFileSync", "writeSync", "closeSync", "renameSync", "rmSync", "fstatSync", "lstatSync", "statSync", "existsSync", "accessSync", "readdirSync", "utimesSync", "linkSync"] as const;
test("ordinary cost: unchanged lease calls, with guarded validation only at the stale threshold", async t => {
  const s = setup(t);
  const timers = t.mock.method(globalThis, "setTimeout");
  const counts = Object.fromEntries(calls.map(call => [call, 0]));
  const fds = new Set<number>();
  let elapsed = 0, paused = false;
  for (const call of calls) {
    const original = fs[call] as (...args: any[]) => any;
    t.mock.method(fs, call, ((...args: any[]) => {
      const target = typeof args[0] === "number" ? fds.has(args[0]) : String(args[0]).startsWith(s.lease);
      if (target) counts[call]++;
      if (call === "writeSync" && target && !paused) { paused = true; s.advance(elapsed); }
      const result = original(...args);
      if (call === "openSync" && target) fds.add(result);
      if (call === "closeSync") fds.delete(args[0]);
      return result;
    }) as any);
  }
  const measure = async () => {
    for (const call of calls) counts[call] = 0;
    paused = false;
    const release = await acquireActive(s.origin, new AbortController().signal);
    try { return { ...counts }; }
    finally { release(); assert.equal(fds.size, 0); }
  };
  // Count the entire creation path, including zeroes for every exceptional file call.
  const ordinary = { ...counts, openSync: 1, writeSync: 1, closeSync: 1 };
  assert.deepEqual(await measure(), ordinary);
  elapsed = ACTIVE_STALE_MS - 1;
  assert.deepEqual(await measure(), ordinary);
  elapsed = ACTIVE_STALE_MS;
  // At equality the creator must take and release its recovery guard and check identity.
  assert.deepEqual(await measure(), { ...ordinary, openSync: 3, readFileSync: 1, writeSync: 2, closeSync: 3, rmSync: 1, fstatSync: 2, lstatSync: 2 });
  assert.equal(timers.mock.callCount(), 0, "ordinary and successful delayed admissions create no timers");
  t.diagnostic(`ordinary lease creation: ${JSON.stringify(ordinary)}`);
});
