// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, test, type TestContext } from "node:test";
import { politeFetch } from "../fetcher.js";
import { acquireActive, ACTIVE_STALE_MS, SpacingError } from "../hosts.js";
import { leaseCount } from "../lifetime.js";
import { releaseLock, takeLock } from "../ownedlock.js";
import { sha256 } from "../store.js";
import { freshHome, neverAsk, serve, text } from "./helper.js";
import { deadline } from "./rendezvous.js";

const env = { ...process.env };
const homes: string[] = [];
let sequence = 0;
afterEach(() => {
  for (const key of ["TIRESIAS_HOME", "TIRESIAS_ALLOW_PRIVATE", "TIRESIAS_LEASE_WAIT_MS", "TIRESIAS_HOST_SPACING_MS"]) {
    if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key];
  }
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});
function setup(origin = `https://p2-lease-${sequence++}.example`) {
  const home = freshHome(); homes.push(home); neverAsk(home);
  const lease = path.join(home, "hosts", sha256(origin).slice(0, 32)) + ".active";
  fs.mkdirSync(path.dirname(lease), { mode: 0o700 });
  return { origin, lease };
}
const error = (code = "EIO") => Object.assign(new Error(`injected ${code}`), { code });
const faults = ["short write", "EIO write", "close failure", "EIO open"] as const;
type Fault = typeof faults[number];
const replacement = JSON.stringify({ v: 1, pid: process.pid, token: "replacement" });

// Only this file's creation descriptor is affected. Mocks restore automatically after each test;
// close faults close the real descriptor first, modelling a reported error without leaking it.
function injectCreation(t: TestContext, file: string, fault: Fault, replace = false) {
  const open = fs.openSync, write = fs.writeSync, close = fs.closeSync;
  const fds = new Set<number>();
  let hits = 0;
  const replaceFile = () => { fs.rmSync(file); fs.writeFileSync(file, replacement, { mode: 0o600 }); };
  t.mock.method(fs, "openSync", ((...args: Parameters<typeof open>) => {
    const target = String(args[0]) === file && typeof args[1] === "number" && (args[1] & fs.constants.O_EXCL) !== 0;
    if (target && fault === "EIO open") { hits++; throw error(); }
    const fd = open(...args);
    if (target) fds.add(fd);
    return fd;
  }) as typeof open);
  t.mock.method(fs, "writeSync", ((...args: Parameters<typeof write>) => {
    if (fds.has(args[0]) && (fault === "short write" || fault === "EIO write")) {
      hits++;
      const n = write(args[0], String(args[1]).slice(0, 4)); // real partial file, with no readable token
      if (replace) replaceFile();
      if (fault === "EIO write") throw error();
      return n;
    }
    return write(...args);
  }) as typeof write);
  t.mock.method(fs, "closeSync", (fd: number) => {
    const target = fds.delete(fd);
    close(fd);
    if (target && fault === "close failure") {
      hits++;
      if (replace) replaceFile();
      throw error();
    }
  });
  return () => {
    assert.ok(hits > 0, `${fault} was reached`);
    assert.equal(fds.size, 0, "every creation descriptor was closed");
    t.mock.restoreAll();
  };
}
function refusal(origin: string, lease: string) {
  return (e: unknown) => {
    assert.ok(e instanceof SpacingError);
    assert.ok(e.message.includes(origin), e.message);
    assert.ok(e.message.includes(lease), e.message);
    assert.match(e.message, /Nothing was sent/);
    assert.match(e.message, /next request|try again/);
    return true;
  };
}
for (const fault of faults) {
  test(`lease creation: ${fault} refuses without a held turn or leftover lease`, async t => {
    const { origin, lease } = setup();
    const before = leaseCount(); let admitted = 0;
    const check = injectCreation(t, lease, fault);
    let release: (() => void) | undefined;
    let failure: unknown;
    try {
      await assert.rejects(async () => { release = await acquireActive(origin, new AbortController().signal, () => admitted++); }, e => {
        failure = e;
        return e instanceof SpacingError;
      });
      check();
      assert.equal(admitted, 0);
      assert.equal(leaseCount(), before);
      assert.equal(fs.existsSync(lease), false);
      if (fault !== "EIO open") refusal(origin, lease)(failure);
      // Recovery needs no manual file deletion: the very next attempt can take and release it.
      (await acquireActive(origin, new AbortController().signal))();
      assert.equal(fs.existsSync(lease), false);
    } finally { t.mock.restoreAll(); release?.(); }
  });

  test(`network lease creation: ${fault} sends zero requests and leaves no lease`, async t => {
    process.env.TIRESIAS_ALLOW_PRIVATE = "1";
    const s = await serve((_req, res) => text(res, "User-agent: *\nAllow: /"));
    try {
      const { origin, lease } = setup(s.url);
      const check = injectCreation(t, lease, fault);
      await assert.rejects(politeFetch(s.url + "/page"), fault === "EIO open" ? SpacingError : refusal(origin, lease));
      check();
      assert.equal(s.hits.length, 0, "neither robots nor page reaches the server");
      assert.equal(fs.existsSync(lease), false);
    } finally { await s.close(); }
  });
}
for (const fault of ["short write", "EIO write", "close failure"] as const) {
  test(`lease cleanup: ${fault} preserves a replacement at the same name`, async t => {
    const { origin, lease } = setup();
    const check = injectCreation(t, lease, fault, true);
    let release: (() => void) | undefined;
    try {
      await assert.rejects(async () => { release = await acquireActive(origin, new AbortController().signal); }, SpacingError);
      check();
      assert.equal(fs.readFileSync(lease, "utf8"), replacement);
    } finally { t.mock.restoreAll(); release?.(); }
  });
}

test("lease cleanup: aged partial-file removal holds the recovery guard", async t => {
  const { origin, lease } = setup();
  const check = injectCreation(t, lease, "short write");
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const write = fs.writeSync;
  t.mock.method(fs, "writeSync", ((...args: Parameters<typeof write>) => {
    const n = write(...args);
    if (String(args[1]).startsWith('{"v":1,')) now += ACTIVE_STALE_MS + 1;
    return n;
  }) as typeof write);
  const stat = fs.lstatSync, rm = fs.rmSync;
  let checked = 0, removed = 0;
  t.mock.method(fs, "lstatSync", ((...args: Parameters<typeof stat>) => {
    if (String(args[0]) === lease) {
      checked++;
      assert.ok(fs.existsSync(lease + ".lock"));
      assert.equal(takeLock(lease, 0), null, "another recoverer cannot enter between identity check and removal");
    }
    return stat(...args);
  }) as typeof stat);
  t.mock.method(fs, "rmSync", (p: fs.PathLike, opts?: fs.RmOptions) => {
    if (String(p) === lease) { removed++; assert.ok(fs.existsSync(lease + ".lock")); }
    rm(p, opts);
  });
  await assert.rejects(acquireActive(origin, new AbortController().signal), SpacingError);
  assert.ok(checked > 0, "the file identity was checked while the guard was held");
  assert.equal(removed, 1);
  check();
  assert.equal(fs.existsSync(lease), false);
  assert.equal(fs.existsSync(lease + ".lock"), false);
});

test("lease cleanup: a young partial file stays when the disk cannot create its recovery guard", async t => {
  const { origin, lease } = setup();
  const check = injectCreation(t, lease, "short write");
  const open = fs.openSync;
  let extraCreations = 0;
  t.mock.method(fs, "openSync", ((...args: Parameters<typeof open>) => {
    if (String(args[0]) !== lease && typeof args[1] === "number" && (args[1] & fs.constants.O_CREAT) !== 0) {
      extraCreations++;
      throw error("ENOSPC");
    }
    return open(...args);
  }) as typeof open);
  await assert.rejects(acquireActive(origin, new AbortController().signal), refusal(origin, lease));
  check();
  assert.equal(extraCreations, 1, "cleanup must try to take the recovery guard even for a young file");
  assert.equal(fs.readFileSync(lease, "utf8"), '{"v"', "without the guard, the partial lease is left for age-based recovery");
});

for (const fault of ["short write", "EIO write", "close failure"] as const) {
  test(`lease cleanup: ${fault} with a busy recovery guard ${fault === "close failure" ? "removes its complete lease" : "leaves the partial lease"} and refuses`, async t => {
    const { origin, lease } = setup();
    const guard = takeLock(lease, 0);
    assert.ok(guard);
    const guardBytes = fs.readFileSync(lease + ".lock", "utf8");
    const before = leaseCount(); let admitted = 0;
    const check = injectCreation(t, lease, fault);
    const open = fs.openSync, stat = fs.lstatSync, read = fs.readFileSync, rm = fs.rmSync;
    let guardAttempts = 0, identityChecks = 0, tokenChecks = 0, removals = 0;
    t.mock.method(fs, "openSync", ((...args: Parameters<typeof open>) => {
      if (String(args[0]) === lease + ".lock" && typeof args[1] === "number" && (args[1] & fs.constants.O_CREAT)) guardAttempts++;
      if (String(args[0]) === lease && typeof args[1] === "number" && !(args[1] & fs.constants.O_CREAT)) tokenChecks++;
      return open(...args);
    }) as typeof open);
    t.mock.method(fs, "lstatSync", ((...args: Parameters<typeof stat>) => {
      if (String(args[0]) === lease && removals === 0) identityChecks++; // exclude rmSync's own internal stat
      return stat(...args);
    }) as typeof stat);
    t.mock.method(fs, "rmSync", (p: fs.PathLike, opts?: fs.RmOptions) => {
      if (String(p) === lease) removals++;
      rm(p, opts);
    });
    try {
      await assert.rejects(acquireActive(origin, new AbortController().signal, () => admitted++), refusal(origin, lease));
      check();
      assert.equal(admitted, 0);
      assert.equal(leaseCount(), before);
      assert.equal(guardAttempts, fault === "close failure" ? 0 : 1);
      assert.equal(identityChecks, 0, "no identity check outside the guard");
      assert.equal(tokenChecks, fault === "close failure" ? 1 : 0);
      assert.equal(removals, fault === "close failure" ? 1 : 0);
      if (fault === "close failure") assert.equal(fs.existsSync(lease), false);
      else assert.equal(read(lease, "utf8"), '{"v"');
      assert.equal(read(lease + ".lock", "utf8"), guardBytes);
    } finally { t.mock.restoreAll(); releaseLock(lease, guard); }
  });
}

test("lease cleanup race: a young partial file paused after its identity check cannot delete B's recovered lease", async t => {
  const { origin, lease } = setup();
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const open = fs.openSync, write = fs.writeSync, rm = fs.rmSync;
  let aFd: number | undefined, shorted = false, paused = false, guardAtPause = false;
  let bHeld = 0, bHeldDuringPause = -1, cHeld = 0;
  const bController = new AbortController(), cController = new AbortController();
  let b: Promise<() => void> | undefined, releaseB: (() => void) | undefined, releaseC: (() => void) | undefined;
  t.mock.method(fs, "openSync", ((...args: Parameters<typeof open>) => {
    const fd = open(...args);
    if (!shorted && String(args[0]) === lease && typeof args[1] === "number" && (args[1] & fs.constants.O_CREAT)) aFd = fd;
    return fd;
  }) as typeof open);
  t.mock.method(fs, "writeSync", ((...args: Parameters<typeof write>) => {
    if (args[0] === aFd && !shorted) {
      shorted = true;
      return write(args[0], String(args[1]).slice(0, 4));
    }
    return write(...args);
  }) as typeof write);
  t.mock.method(fs, "rmSync", (p: fs.PathLike, opts?: fs.RmOptions) => {
    if (String(p) === lease && !paused) {
      // rm is reached after A's matching inode check. Pause here past the age threshold,
      // and run B's real recovery/acquisition before allowing A's removal to resume.
      paused = true;
      guardAtPause = fs.existsSync(lease + ".lock");
      now = Math.max(now, fs.lstatSync(lease).mtimeMs) + ACTIVE_STALE_MS + 1;
      b = acquireActive(origin, bController.signal, () => bHeld++);
      void b.catch(() => {});
      bHeldDuringPause = bHeld;
    }
    rm(p, opts);
  });
  try {
    await assert.rejects(acquireActive(origin, new AbortController().signal), refusal(origin, lease));
    assert.ok(shorted && paused, "A reached removal after a real partial write and identity check");
    releaseB = await deadline(b!, "B acquires after A releases the recovery guard");
    const bytes = fs.readFileSync(lease, "utf8");
    assert.equal(JSON.parse(bytes).pid, process.pid, "B's live lease survives A's resumed cleanup");
    assert.equal(guardAtPause, true);
    assert.equal(bHeldDuringPause, 0, "B cannot recover between A's identity check and removal");
    assert.equal(bHeld, 1);
    const c = acquireActive(origin, cController.signal, () => cHeld++);
    cController.abort(new Error("C stopped while waiting behind B"));
    await assert.rejects(async () => { releaseC = await c; }, /C stopped while waiting behind B/);
    assert.equal(cHeld, 0, "C cannot acquire while B holds its turn");
    assert.equal(fs.readFileSync(lease, "utf8"), bytes, "B keeps its exact lease and token");
  } finally {
    bController.abort(new Error("test cleanup"));
    cController.abort(new Error("test cleanup"));
    if (!releaseB) releaseB = await b?.catch(() => undefined);
    t.mock.restoreAll();
    releaseC?.(); releaseB?.();
  }
});

test("lease cleanup: a close error checks its token and removes without the recovery guard", async t => {
  const { origin, lease } = setup();
  const check = injectCreation(t, lease, "close failure");
  const open = fs.openSync, rm = fs.rmSync;
  let tokenChecks = 0, removals = 0, guardAttempts = 0;
  t.mock.method(fs, "openSync", ((...args: Parameters<typeof open>) => {
    if (String(args[0]) === lease + ".lock" && typeof args[1] === "number" && (args[1] & fs.constants.O_CREAT)) guardAttempts++;
    if (String(args[0]) === lease && typeof args[1] === "number" && !(args[1] & fs.constants.O_CREAT)) {
      tokenChecks++;
      assert.equal(fs.existsSync(lease + ".lock"), false);
    }
    return open(...args);
  }) as typeof open);
  t.mock.method(fs, "rmSync", (p: fs.PathLike, opts?: fs.RmOptions) => {
    if (String(p) === lease) {
      removals++;
      assert.equal(fs.existsSync(lease + ".lock"), false);
    }
    rm(p, opts);
  });
  await assert.rejects(acquireActive(origin, new AbortController().signal), refusal(origin, lease));
  check();
  assert.equal(tokenChecks, 1);
  assert.equal(removals, 1);
  assert.equal(guardAttempts, 0);
  assert.equal(fs.existsSync(lease), false);
  assert.equal(fs.existsSync(lease + ".lock"), false);
});

test("lease cleanup: a complete write with close EIO and recovery-guard ENOSPC allows the next acquisition", async t => {
  const { origin, lease } = setup();
  const before = leaseCount(); let admitted = 0;
  const check = injectCreation(t, lease, "close failure");
  const open = fs.openSync;
  let guardAttempts = 0;
  t.mock.method(fs, "openSync", ((...args: Parameters<typeof open>) => {
    if (String(args[0]) === lease + ".lock" && typeof args[1] === "number" && (args[1] & fs.constants.O_CREAT)) {
      guardAttempts++;
      throw error("ENOSPC");
    }
    return open(...args);
  }) as typeof open);
  await assert.rejects(acquireActive(origin, new AbortController().signal, () => admitted++), refusal(origin, lease));
  check(); // restore the filesystem before the next acquisition in this same process
  assert.equal(admitted, 0);
  assert.equal(leaseCount(), before);
  assert.equal(fs.existsSync(lease), false, "the complete lease must not strand this living process's turn");
  assert.equal(guardAttempts, 0, "complete-lease cleanup needs no new disk space for a guard");
  const release = await acquireActive(origin, new AbortController().signal, () => admitted++);
  try {
    assert.equal(admitted, 1);
    assert.equal(leaseCount(), before + 1);
  } finally { release(); }
  assert.equal(fs.existsSync(lease), false);
  assert.equal(leaseCount(), before);
});

test("recovery guard: a short write returns no guard and removes its partial file", t => {
  const { lease } = setup();
  const check = injectCreation(t, lease + ".lock", "short write");
  let token: string | null = null;
  try {
    token = takeLock(lease, 0);
    assert.equal(token, null);
    check();
    assert.equal(fs.existsSync(lease + ".lock"), false);
    const next = takeLock(lease, 0);
    assert.ok(next, "the next attempt needs no manual cleanup");
    releaseLock(lease, next);
  } finally { t.mock.restoreAll(); if (token) releaseLock(lease, token); }
});
test("recovery guard: short-write cleanup preserves a replacement guard", t => {
  const { lease } = setup();
  const check = injectCreation(t, lease + ".lock", "short write", true);
  assert.equal(takeLock(lease, 0), null);
  check();
  assert.equal(fs.readFileSync(lease + ".lock", "utf8"), replacement);
});

// Give the abandoned fixture a deterministically dead pid, without guessing an unused OS pid.
function deadOwner(t: TestContext) {
  const pid = 424242, kill = process.kill;
  t.mock.method(process, "kill", ((p: number, signal?: NodeJS.Signals | number) => {
    if (p === pid && signal === 0) throw error("ESRCH");
    return kill(p, signal);
  }) as typeof kill);
  return JSON.stringify({ v: 1, pid, token: "A" });
}
test("lease recovery: a short-written guard leaves the abandoned lease untouched", async t => {
  const { origin, lease } = setup(), bytes = deadOwner(t);
  fs.writeFileSync(lease, bytes);
  process.env.TIRESIAS_LEASE_WAIT_MS = "0";
  const check = injectCreation(t, lease + ".lock", "short write");
  let release: (() => void) | undefined;
  try {
    await assert.rejects(async () => { release = await acquireActive(origin, new AbortController().signal); });
    check();
    assert.equal(fs.readFileSync(lease, "utf8"), bytes);
    assert.equal(fs.existsSync(lease + ".lock"), false);
  } finally { t.mock.restoreAll(); release?.(); }
});

// Interleave at actual opens, not timers: B gets EEXIST from A; A releases; B observes
// ENOENT and C creates before B handles it. Exercise both the first check and the guarded re-check.
async function replacementRace(t: TestContext, underGuard: boolean, network: boolean) {
  process.env.TIRESIAS_ALLOW_PRIVATE = "1";
  const s = network ? await serve((req, res) => text(res, req.url === "/robots.txt" ? "User-agent: *\nAllow: /" : "page")) : undefined;
  const { origin, lease } = setup(s?.url);
  const controller = new AbortController();
  let releaseA: (() => void) | undefined, releaseB: (() => void) | undefined;
  let c: Promise<() => void> | undefined;
  let b: Promise<unknown> | undefined;
  try {
    if (underGuard) fs.writeFileSync(lease, deadOwner(t));
    else releaseA = await acquireActive(origin, new AbortController().signal);
    const open = fs.openSync;
    let phase = "A", guardSeen = false, missingSeen = false, bFinished = false, cBytes = "";
    let waited!: () => void;
    const waiting = new Promise<void>(resolve => { waited = resolve; });
    t.mock.method(fs, "openSync", ((...args: Parameters<typeof open>) => {
      const file = String(args[0]), flags = args[1];
      const creating = typeof flags === "number" && (flags & fs.constants.O_EXCL) !== 0;
      if (file === lease + ".lock" && creating) {
        guardSeen = true;
        if (phase === "B" && underGuard) { fs.rmSync(lease); phase = "missing"; }
      }
      if (file === lease && !creating && phase === "missing") {
        assert.equal(fs.existsSync(lease), false, "A has actually released before the missing-file observation");
        phase = "C-creating";
        c = acquireActive(origin, new AbortController().signal);
        cBytes = fs.readFileSync(lease, "utf8");
        phase = "C";
        missingSeen = true;
        throw error("ENOENT");
      }
      try { return open(...args); }
      catch (e) {
        if (file === lease && creating && (e as NodeJS.ErrnoException).code === "EEXIST") {
          if (phase === "A") {
            phase = "B";
            if (!underGuard) { releaseA!(); releaseA = undefined; phase = "missing"; }
          } else if (phase === "C") waited(); // B has retried and is still excluded by C
        }
        throw e;
      }
    }) as typeof open);
    b = network ? politeFetch(origin + "/page") : acquireActive(origin, controller.signal).then(release => { releaseB = release; });
    b.then(() => { bFinished = true; }, () => { bFinished = true; });
    await deadline(waiting, "B waiting behind C");
    await Promise.resolve();
    assert.ok(missingSeen);
    assert.equal(guardSeen, underGuard);
    assert.equal(bFinished, false, "B is still waiting while C holds the lease");
    const bytes = fs.readFileSync(lease, "utf8");
    assert.equal(bytes, cBytes, "C's exact lease survives, with its original token");
    assert.equal(JSON.parse(bytes).pid, process.pid, "C's living lease survives B's stale checks");
    assert.notEqual(JSON.parse(bytes).token, "A");
    assert.equal(s?.hits.length ?? 0, 0, "B sends nothing while C holds the lease");
    (await c!)(); c = undefined;
    await deadline(b, "B proceeds after C releases");
    if (s) assert.deepEqual(s.hits.map(hit => hit.path), ["/robots.txt", "/page"]);
    else assert.ok(releaseB);
  } finally {
    controller.abort(new Error("test cleanup"));
    if (c) (await c)();
    await b?.catch(() => {});
    releaseA?.(); releaseB?.();
    t.mock.restoreAll();
    await s?.close();
  }
}
for (const underGuard of [false, true]) {
  const where = underGuard ? "under the recovery guard" : "before recovery";
  test(`lease race: A releases, B sees ENOENT ${where}, C survives and B keeps waiting`, t => replacementRace(t, underGuard, false));
  test(`network lease race: ENOENT ${where} sends nothing while C holds its lease`, t => replacementRace(t, underGuard, true));
}

test("lease wait: EIO reading an old lease never removes it or admits a request", async t => {
  const { origin, lease } = setup(), bytes = "damaged but unreadable";
  fs.writeFileSync(lease, bytes);
  const old = new Date(Date.now() - 600_000); fs.utimesSync(lease, old, old);
  process.env.TIRESIAS_LEASE_WAIT_MS = "0";
  const open = fs.openSync, read = fs.readFileSync, close = fs.closeSync;
  const fds = new Set<number>(); let hits = 0, admitted = 0;
  t.mock.method(fs, "openSync", ((...args: Parameters<typeof open>) => {
    const fd = open(...args);
    if (String(args[0]) === lease) fds.add(fd);
    return fd;
  }) as typeof open);
  t.mock.method(fs, "readFileSync", ((...args: Parameters<typeof read>) => {
    if (typeof args[0] === "number" && fds.has(args[0])) { hits++; throw error(); }
    return read(...args);
  }) as typeof read);
  t.mock.method(fs, "closeSync", (fd: number) => { fds.delete(fd); close(fd); });
  await assert.rejects(acquireActive(origin, new AbortController().signal, () => admitted++));
  assert.ok(hits > 0);
  assert.equal(admitted, 0);
  assert.equal(fds.size, 0);
  t.mock.restoreAll();
  assert.equal(fs.readFileSync(lease, "utf8"), bytes);
});
