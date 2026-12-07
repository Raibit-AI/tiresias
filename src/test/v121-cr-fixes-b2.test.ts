// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, test, type TestContext } from "node:test";
import { acquireActive, ACTIVE_STALE_MS, extendNext, noteCompletion, reserve, SpacingError } from "../hosts.js";
import { leaseCount } from "../lifetime.js";
import { releaseLock, takeLock } from "../ownedlock.js";
import { breakSpacingLock, releaseSpacingLock, takeSpacingLock } from "../spacinglock.js";
import { sha256 } from "../store.js";
import { freshHome, neverAsk } from "./helper.js";

const env = { ...process.env }, homes: string[] = [];
let sequence = 0;
afterEach(() => {
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
  for (const key of ["TIRESIAS_HOME", "TIRESIAS_PRIVATE", "TIRESIAS_PROFILE", "TIRESIAS_HOST_SPACING_MS", "TIRESIAS_SAFE_BROWSING", "TIRESIAS_CONFIRM", "TIRESIAS_DOORS_DEFAULT"]) {
    if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key];
  }
});
function setup() {
  delete process.env.TIRESIAS_PRIVATE; delete process.env.TIRESIAS_PROFILE;
  const home = freshHome(); homes.push(home); neverAsk(home);
  const origin = `https://cr-b2-${sequence++}.example`;
  const file = path.join(home, "hosts", sha256(origin).slice(0, 32));
  fs.mkdirSync(path.dirname(file), { mode: 0o700 });
  return { origin, file, lease: file + ".active", lock: file + ".lock" };
}
const error = () => Object.assign(new Error("injected disk fault"), { code: "EIO" });
type Fault = "close" | "open" | "read" | "remove";

// Track the path AND creation flags until close; a reused descriptor is a different file.
function faults(t: TestContext, file: string, fault: Fault, creation = false) {
  const open = fs.openSync, close = fs.closeSync, read = fs.readFileSync, rm = fs.rmSync, stat = fs.fstatSync;
  const fds = new Map<number, boolean>();
  let enabled = true, hits = 0, creationHits = 0, reusedUses = 0, reused: number | undefined;
  t.mock.method(fs, "openSync", ((...args: Parameters<typeof open>) => {
    const target = String(args[0]) === file;
    const creating = typeof args[1] === "number" && (args[1] & fs.constants.O_EXCL) !== 0;
    if (target && !creating && enabled && fault === "open") { hits++; throw error(); }
    const fd = open(...args);
    if (target) fds.set(fd, creating);
    return fd;
  }) as typeof open);
  t.mock.method(fs, "closeSync", (fd: number) => {
    if (fd === reused) reusedUses++;
    const creating = fds.get(fd); fds.delete(fd);
    close(fd);
    if (creating === true && creation && !creationHits) {
      creationHits++;
      // A reported close error must never cause a later close/stat of this reused fd.
      reused = open(path.dirname(file), "r"); assert.equal(reused, fd);
      throw error();
    }
    if (creating === false && enabled && fault === "close") { hits++; throw error(); }
  });
  t.mock.method(fs, "fstatSync", ((...args: Parameters<typeof stat>) => {
    if (args[0] === reused) reusedUses++;
    return stat(...args);
  }) as typeof stat);
  t.mock.method(fs, "readFileSync", ((...args: Parameters<typeof read>) => {
    if (typeof args[0] === "number" && fds.get(args[0]) === false && enabled && fault === "read") { hits++; throw error(); }
    return read(...args);
  }) as typeof read);
  t.mock.method(fs, "rmSync", ((...args: Parameters<typeof rm>) => {
    if (String(args[0]) === file && enabled && fault === "remove") { hits++; throw error(); }
    return rm(...args);
  }) as typeof rm);
  t.after(() => { if (reused !== undefined) close(reused); });
  return {
    get hits() { return hits; },
    clear() { enabled = false; },
    check() {
      assert.ok(hits > 0, `${fault} fault must fire for ${file}`);
      assert.equal(creationHits, creation ? 1 : 0);
      assert.equal(fds.size, 0, "every owner descriptor was closed");
      assert.equal(reusedUses, 0, "cleanup must not use a descriptor after any close attempt");
      if (reused !== undefined) assert.doesNotThrow(() => stat(reused!), "cleanup must preserve a reused descriptor");
    },
  };
}
function replace(file: string) {
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, token: "replacement" }), { mode: 0o600 });
  return fs.readFileSync(file, "utf8");
}

for (const first of ["completed lease", "paused creator"] as const) {
  test(`CR repair: both cleanups at one path survive when ${first} settles first`, async t => {
    const s = setup(), before = leaseCount();
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const open = fs.openSync, write = fs.writeSync;
    let fd: number | undefined, paused = false, guard: string | null = null;
    let replacement: Promise<() => void> | undefined, release: (() => void) | undefined;
    let fault: ReturnType<typeof faults> | undefined;
    t.mock.method(fs, "openSync", ((...args: Parameters<typeof open>) => {
      const result = open(...args);
      if (String(args[0]) === s.lease && typeof args[1] === "number" && (args[1] & fs.constants.O_EXCL) && fd === undefined) fd = result;
      return result;
    }) as typeof open);
    t.mock.method(fs, "writeSync", ((...args: Parameters<typeof write>) => {
      if (args[0] === fd && !paused) {
        paused = true;
        now = Math.max(now, fs.lstatSync(s.lease).mtimeMs) + ACTIVE_STALE_MS + 1000;
        // Recover A's empty inode and admit B before A resumes publishing its pid.
        replacement = acquireActive(s.origin, new AbortController().signal);
        void replacement.catch(() => {});
        guard = takeLock(s.lease, 0);
        assert.ok(guard);
      }
      return write(...args);
    }) as typeof write);
    const refused = async () => {
      const controller = new AbortController();
      controller.abort(new Error("unexpected wait behind a lost cleanup"));
      // Abort bounds the test if a lost registration incorrectly reaches the lease poll.
      await assert.rejects(async () => { (await acquireActive(s.origin, controller.signal))(); }, SpacingError);
    };
    try {
      const pending = assert.rejects(acquireActive(s.origin, new AbortController().signal), SpacingError);
      t.mock.timers.tick(10); await Promise.resolve();
      t.mock.timers.tick(10); await pending;
      release = await replacement;
      assert.ok(paused && release);
      assert.equal(leaseCount(), before + 2, "A's refusal and B's live lease have separate lifetime registrations");
      fault = faults(t, s.lease, "close");
      release(); fault.check();
      await refused();
      assert.equal(leaseCount(), before + 2, "both failed cleanups remain registered");
      if (first === "completed lease") {
        fault.clear();
        await refused();
        assert.equal(leaseCount(), before + 1, "pre-check retries B even while A's guard is busy");
        assert.equal(fs.existsSync(s.lease), false);
        assert.ok(fs.existsSync(s.lease + ".lock"));
        assert.doesNotThrow(() => fs.fstatSync(fd!), "A still pins its refused inode");
        releaseLock(s.lease, guard!); guard = null;
      } else {
        releaseLock(s.lease, guard!); guard = null;
        t.mock.timers.tick(30); // A's 50 ms retry precedes B's retry at 70 ms.
        assert.equal(leaseCount(), before + 1, "settling A leaves B's lifetime registration");
        assert.throws(() => fs.fstatSync(fd!), { code: "EBADF" });
        assert.ok(fs.existsSync(s.lease), "A preserves B's different inode");
        await refused();
        assert.equal(leaseCount(), before + 1, "settling A cannot remove B's pending pre-check");
        fault.clear();
      }
      (await acquireActive(s.origin, new AbortController().signal))();
      assert.equal(leaseCount(), before);
      assert.equal(fs.existsSync(s.lease), false);
      assert.equal(fs.existsSync(s.lease + ".lock"), false);
      assert.throws(() => fs.fstatSync(fd!), { code: "EBADF" });
      t.mock.timers.tick(10_000);
      assert.equal(leaseCount(), before, "settled timers cannot resurrect either registration");
      assert.equal(fs.existsSync(s.lease), false);
      fault.check();
    } finally {
      fault?.clear();
      if (guard) releaseLock(s.lease, guard);
      release ??= await replacement?.catch(() => undefined);
      release?.(); t.mock.timers.tick(10_000);
    }
  });
}

for (const finding of [4, 5] as const) {
  for (const revisit of ["timer", "acquire", "replacement", "absent"] as const) {
    test(`CR ${finding}: unreadable lease cleanup settles through ${revisit}`, async t => {
      const s = setup(), before = leaseCount();
      t.mock.timers.enable({ apis: ["setTimeout"] });
      let release: (() => void) | undefined;
      if (finding === 4) release = await acquireActive(s.origin, new AbortController().signal);
      const fault = faults(t, s.lease, "close", finding === 5);
      try {
        if (finding === 4) assert.doesNotThrow(() => release!(), "release must return the local turn even when cleanup fails");
        else await assert.rejects(acquireActive(s.origin, new AbortController().signal), SpacingError);
        fault.check();
        assert.equal(fs.existsSync(s.lease), true);
        assert.equal(leaseCount(), before + 1, "unknown ownership keeps shutdown cleanup registered");
        // Retrying while the fault persists cannot settle the obligation or unlink unknown ownership.
        t.mock.timers.tick(50);
        assert.equal(fs.existsSync(s.lease), true); assert.equal(leaseCount(), before + 1);
        fault.clear();
        let replacement: string | undefined;
        if (revisit === "replacement") replacement = replace(s.lease);
        if (revisit === "absent") fs.rmSync(s.lease);
        if (revisit === "acquire") {
          const next = await acquireActive(s.origin, new AbortController().signal);
          try { assert.equal(leaseCount(), before + 1, "new admission first settles old cleanup"); }
          finally { next(); }
        } else t.mock.timers.tick(100);
        assert.equal(leaseCount(), before);
        if (replacement !== undefined) assert.equal(fs.readFileSync(s.lease, "utf8"), replacement);
        else assert.equal(fs.existsSync(s.lease), false);
        fault.check();
        // A second call or an old scheduled retry must not delete a later replacement.
        const later = replacement ?? replace(s.lease);
        release?.(); t.mock.timers.tick(10_000);
        assert.equal(fs.readFileSync(s.lease, "utf8"), later);
      } finally {
        fault.clear(); release?.(); t.mock.timers.tick(10_000);
      }
    });
  }
  for (const kind of ["open", "read", "remove"] as const) {
    test(`CR ${finding}: lease ${kind} failure retains cleanup until retry`, async t => {
      const s = setup(), before = leaseCount();
      t.mock.timers.enable({ apis: ["setTimeout"] });
      let release: (() => void) | undefined;
      if (finding === 4) release = await acquireActive(s.origin, new AbortController().signal);
      const fault = faults(t, s.lease, kind, finding === 5);
      try {
        if (finding === 4) assert.doesNotThrow(() => release!());
        else await assert.rejects(acquireActive(s.origin, new AbortController().signal), SpacingError);
        fault.check(); assert.equal(leaseCount(), before + 1); assert.ok(fs.existsSync(s.lease));
        fault.clear(); t.mock.timers.tick(50);
        assert.equal(fs.existsSync(s.lease), false); assert.equal(leaseCount(), before);
        fault.check();
      } finally { fault.clear(); release?.(); t.mock.timers.tick(10_000); }
    });
  }
}

for (const revisit of ["timer", "take", "break", "replacement", "absent"] as const) {
  test(`CR 6: unreadable spacing-lock release settles through ${revisit}`, t => {
    const s = setup(), token = takeSpacingLock(s.file, 0); assert.ok(token);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const fault = faults(t, s.lock, "close");
    try {
      assert.throws(() => releaseSpacingLock(s.file, token)); fault.check();
      assert.ok(fs.existsSync(s.lock));
      t.mock.timers.tick(50); assert.ok(fs.existsSync(s.lock));
      fault.clear();
      let replacement: string | undefined;
      if (revisit === "replacement") replacement = replace(s.lock);
      if (revisit === "absent") fs.rmSync(s.lock);
      if (revisit === "take") {
        const next = takeSpacingLock(s.file, 0); assert.ok(next);
        releaseSpacingLock(s.file, token);
        assert.equal(JSON.parse(fs.readFileSync(s.lock, "utf8")).token, next);
        releaseSpacingLock(s.file, next);
      } else if (revisit === "break") breakSpacingLock(s.file);
      else t.mock.timers.tick(100);
      if (replacement !== undefined) assert.equal(fs.readFileSync(s.lock, "utf8"), replacement);
      else assert.equal(fs.existsSync(s.lock), false);
      const later = replacement ?? replace(s.lock);
      t.mock.timers.tick(10_000);
      assert.equal(fs.readFileSync(s.lock, "utf8"), later);
    } finally { fault.clear(); t.mock.timers.tick(10_000); }
  });
}
for (const kind of ["open", "read", "remove"] as const) {
  test(`CR 6: spacing-lock ${kind} failure retries under the breaker guard`, t => {
    const s = setup(), token = takeSpacingLock(s.file, 0); assert.ok(token);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const fault = faults(t, s.lock, kind);
    const rm = fs.rmSync;
    let guarded = false;
    t.mock.method(fs, "rmSync", ((...args: Parameters<typeof rm>) => {
      if (String(args[0]) === s.lock && fs.existsSync(s.lock + ".break")) guarded = true;
      return rm(...args);
    }) as typeof rm);
    try {
      assert.throws(() => releaseSpacingLock(s.file, token)); fault.check();
      assert.ok(fs.existsSync(s.lock));
      fault.clear(); t.mock.timers.tick(50);
      assert.equal(fs.existsSync(s.lock), false); assert.equal(guarded, true);
    } finally { fault.clear(); t.mock.timers.tick(10_000); }
  });
}

for (const finding of [4, 5, 6] as const) {
  test(`CR ${finding}: pending cleanup uses one capped unref'ed timer and blocks a new writer`, async t => {
    const s = setup(), before = leaseCount();
    let release: (() => void) | undefined, token: string | null = null;
    if (finding === 4) release = await acquireActive(s.origin, new AbortController().signal);
    if (finding === 6) { token = takeSpacingLock(s.file, 0); assert.ok(token); }
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const timeout = globalThis.setTimeout;
    const timers: { delay: number | undefined; timer: NodeJS.Timeout; unrefs: number }[] = [];
    t.mock.method(globalThis, "setTimeout", ((...args: Parameters<typeof setTimeout>) => {
      const timer = timeout(...args), record = { delay: args[1], timer, unrefs: 0 }, unref = timer.unref;
      timers.push(record);
      t.mock.method(timer, "unref", () => { record.unrefs++; return unref.call(timer); });
      return timer;
    }) as typeof setTimeout);
    const fault = faults(t, finding === 6 ? s.lock : s.lease, "close", finding === 5);
    try {
      if (finding === 4) release!();
      else if (finding === 5) await assert.rejects(acquireActive(s.origin, new AbortController().signal), SpacingError);
      else assert.throws(() => releaseSpacingLock(s.file, token!));
      fault.check();
      for (const delay of [50, 100, 200, 400, 800, 1000, 1000]) t.mock.timers.tick(delay);
      assert.deepEqual(timers.map(r => r.delay), [50, 100, 200, 400, 800, 1000, 1000, 1000]);
      assert.ok(timers.every(r => r.unrefs === 1));
      if (finding === 6) assert.equal(takeSpacingLock(s.file, 0), null);
      else {
        await assert.rejects(acquireActive(s.origin, new AbortController().signal), SpacingError);
        assert.equal(leaseCount(), before + 1);
      }
      assert.equal(timers.length, 8, "an explicit revisit reuses the outstanding timer");
      const clear = t.mock.method(globalThis, "clearTimeout");
      fault.clear();
      if (finding === 6) {
        const next = takeSpacingLock(s.file, 0); assert.ok(next); releaseSpacingLock(s.file, next);
      } else (await acquireActive(s.origin, new AbortController().signal))();
      assert.ok(clear.mock.calls.some(c => c.arguments[0] === timers.at(-1)!.timer));
      assert.equal(leaseCount(), before);
      const settled = timers.length; t.mock.timers.tick(10_000);
      assert.equal(timers.length, settled);
      fault.check();
    } finally { fault.clear(); release?.(); t.mock.timers.tick(10_000); }
  });
}

test("CR 6: reserve preserves a read refusal when lock release fails and recovers on the next request", t => {
  const s = setup(), bytes = JSON.stringify({ v: 1, last: 0, next: 0 });
  fs.writeFileSync(s.file, bytes, { mode: 0o600 });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const recordFault = faults(t, s.file, "open"), releaseFault = faults(t, s.lock, "close");
  try {
    assert.throws(() => reserve(s.origin, 0, 0, true), e => e instanceof SpacingError && /disk could not read/.test(e.message));
    recordFault.check(); releaseFault.check();
    assert.equal(recordFault.hits, 1); assert.equal(releaseFault.hits, 1);
    assert.equal(fs.readFileSync(s.file, "utf8"), bytes);
    assert.ok(fs.existsSync(s.lock), "failed release still owes cleanup");
    recordFault.clear(); releaseFault.clear();
    assert.doesNotThrow(() => reserve(s.origin, 0, 0, true));
    assert.ok(JSON.parse(fs.readFileSync(s.file, "utf8")).last > 0, "the next request publishes after recovering the lock");
    assert.equal(fs.existsSync(s.lock), false);
    t.mock.timers.tick(10_000);
    assert.equal(fs.existsSync(s.lock), false, "settled retries cannot resurrect the lock");
  } finally { recordFault.clear(); releaseFault.clear(); t.mock.timers.tick(10_000); }
});

for (const publication of ["extendNext", "noteCompletion", "reserve"] as const) {
  for (const kind of ["close", "remove"] as const) {
    test(`CR 6: ${publication} reports unfinished release after ${kind} failure`, t => {
      const s = setup(), now = Date.now();
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const fault = faults(t, s.lock, kind);
      try {
        if (publication === "extendNext") assert.equal(extendNext(s.origin, now + 30_000), false);
        else if (publication === "noteCompletion") assert.deepEqual(noteCompletion(s.origin, now, now + 30_000), { published: false });
        else assert.throws(() => reserve(s.origin, 30_000, 0), SpacingError);
        fault.check(); assert.equal(fault.hits, 1, "no immediate retry in the failed release call"); assert.ok(fs.existsSync(s.lock));
        assert.ok(JSON.parse(fs.readFileSync(s.file, "utf8")).next >= now + 30_000);
        fault.clear(); t.mock.timers.tick(50);
        assert.equal(fs.existsSync(s.lock), false);
      } finally { fault.clear(); t.mock.timers.tick(10_000); }
    });
  }
}
