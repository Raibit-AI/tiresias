// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { callContext } from "../context.js";
import { acquireActive, extendNext, noteCompletion, reserve, SpacingError, type SpacingStamp } from "../hosts.js";
import { leaseCount } from "../lifetime.js";
import { mapSizes, noteDelay, throttle } from "../queue.js";
import { sha256 } from "../store.js";
import { freshHome, neverAsk, serve, text, type TestServer } from "./helper.js";

const homes: string[] = [];
const servers: TestServer[] = [];
let sequence = 0;
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});
function setup(origin = `https://p2-local-${++sequence}.example`) {
  const home = freshHome(); homes.push(home); neverAsk(home);
  const file = path.join(home, "hosts", sha256(origin).slice(0, 32));
  fs.mkdirSync(path.dirname(file), { mode: 0o700 });
  fs.writeFileSync(file, '{"v":1,"last":0,"next":0}', { mode: 0o600 });
  return { home, file, origin };
}
function warnings(t: TestContext) {
  const lines: string[] = [];
  t.mock.method(process.stderr, "write", ((line: string) => { lines.push(String(line)); return true; }) as typeof process.stderr.write);
  return lines;
}
// Fail at the actual stamp rename, leaving locks, leases and unrelated writes alone.
// Each TestContext also restores these mocks if a test exits before restore() is called.
function failPublication(t: TestContext, file: string) {
  const rename = fs.renameSync;
  let enabled = true, hits = 0;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (enabled && String(to) === file) { hits++; throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); }
    rename(from, to);
  });
  return {
    restore() { assert.ok(hits > 0, "publication fault was reached"); enabled = false; },
    fail() { enabled = true; },
  };
}
const signal = () => new AbortController().signal;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
function clock(t: TestContext) {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  return { get now() { return now; }, advance(ms: number) { now += ms; } };
}

test("local: failed completion keeps its deadline and completion time before any filesystem check", t => {
  const { origin, file } = setup(); warnings(t); const time = clock(t);
  const fault = failPublication(t, file);
  assert.deepEqual(noteCompletion(origin, time.now, time.now + 200), { published: false });
  fault.restore(); time.advance(250);
  // Larger subsequent spacing must still measure from the unpublished completion.
  t.mock.method(fs, "openSync", () => { throw new Error("local check touched disk"); });
  assert.equal(reserve(origin, 700, 0, true), time.now + 450);
});

test("local: a robots pass and a private unshared call cannot waive a failed extension", t => {
  const { origin, file, home } = setup(); warnings(t); const time = clock(t);
  const pass = { last: time.now, next: time.now + 100 };
  fs.writeFileSync(file, JSON.stringify(pass));
  const fault = failPublication(t, file); assert.equal(extendNext(origin, time.now + 800), false); fault.restore();
  assert.equal(reserve(origin, 100, 0, true, pass), time.now + 800);
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ private_spacing: "none" }));
  callContext.run({ private: true }, () => assert.equal(reserve(origin, 100, 0, true, pass), time.now + 800));
});

test("local: both later publishers merge the maximum failed deadline and completion", t => {
  warnings(t); const time = clock(t);
  for (const publisher of ["extendNext", "noteCompletion"] as const) {
    const { origin, file } = setup();
    const fault = failPublication(t, file);
    assert.equal(noteCompletion(origin, time.now, time.now + 900).published, false);
    assert.equal(noteCompletion(origin, time.now - 10, time.now + 300).published, false);
    fault.restore();
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { v: 1, last: 0, next: 0 });
    // Each publisher must be the first successful write for its own failed record.
    if (publisher === "extendNext") assert.equal(extendNext(origin, time.now + 100), true);
    else assert.equal(noteCompletion(origin, time.now - 20, time.now + 200).published, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { v: 1, last: time.now, next: time.now + 900 }, publisher);
    // A later successful publication is not enough to clear the failure record.
    assert.equal(reserve(origin, 1200, 0, true), time.now + 1200);
    if (publisher === "extendNext") {
      assert.equal(noteCompletion(origin, time.now - 20, time.now + 200).published, true);
      assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { v: 1, last: time.now, next: time.now + 900 });
    }
  }
});

test("local: expiry needs a successful shared reservation before the record is dropped", t => {
  const { origin, file, home } = setup(); warnings(t); const time = clock(t);
  // Observe the failure map without adding a production test hook or changing its contents.
  let records: Map<string, SpacingStamp> | undefined;
  const set = Map.prototype.set;
  t.mock.method(Map.prototype, "set", function(this: Map<any, any>, key: any, value: any) {
    if (key === origin && typeof value?.last === "number" && typeof value?.next === "number") records = this;
    return set.call(this, key, value);
  });
  const until = time.now + 200; const fault = failPublication(t, file);
  extendNext(origin, until); fault.restore();
  assert.ok(records); assert.ok(records.has(origin));
  extendNext(origin, until); // successful extension before expiry cannot clear it
  assert.ok(records.has(origin));
  assert.equal(reserve(origin, 0, 0, true), until); assert.ok(records.has(origin));
  time.advance(250);
  assert.ok(records.has(origin), "expiry alone cannot clear it");
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ private_spacing: "none" }));
  callContext.run({ private: true }, () => reserve(origin, 0, 0, true));
  assert.ok(records.has(origin), "unshared admission cannot clear it");
  fault.fail(); assert.throws(() => reserve(origin, 0, 0, true), SpacingError);
  assert.ok(records.has(origin), "failed shared reservation cannot clear it");
  fault.restore(); reserve(origin, 0, 0, true);
  assert.equal(records.has(origin), false, "only a successful shared reservation after expiry clears it");
});

test("local: cancellation and removal of the site's queue entry leave the record unchanged", async t => {
  const { origin, file } = setup(); warnings(t); const time = clock(t);
  const fault = failPublication(t, file); const until = time.now + 1000;
  extendNext(origin, until); fault.restore();
  const controller = new AbortController();
  const queued = throttle(origin, 0, controller.signal, origin, true);
  await tick(); controller.abort(); await assert.rejects(queued.then(done => { done(); }));
  await tick();
  assert.equal(mapSizes().chains, 0, "the cancelled site's queue entry was removed");
  assert.equal(mapSizes().waiting, 0);
  assert.equal(fs.existsSync(file + ".active"), false, "cancellation releases the lease");
  assert.equal(reserve(origin, 0, 0, true), until, "neither cancellation nor queue cleanup moved the record");
});

test("local: successful queue cleanup does not lose a failed completion", async t => {
  const { origin, file } = setup(); warnings(t); const time = clock(t);
  const done = await throttle(origin, 0.1, signal(), origin, true);
  time.advance(150); // completion must differ from the successfully saved start time
  const fault = failPublication(t, file); done(); fault.restore(); await tick();
  assert.equal(mapSizes().chains, 0);
  assert.equal(fs.existsSync(file + ".active"), false);
  assert.equal(reserve(origin, 500, 0, true), time.now + 500);
});

test("warning: one plain line per origin and distinct deadline names the site, time, path and next action", t => {
  const { origin, file } = setup(); const lines = warnings(t); const time = clock(t);
  const fault = failPublication(t, file);
  extendNext(origin, time.now + 700);
  noteCompletion(origin, time.now, time.now + 700);
  extendNext(origin, time.now + 600);
  assert.equal(lines.length, 1);
  extendNext(origin, time.now + 900); assert.equal(lines.length, 2);
  fault.restore(); time.advance(1000); reserve(origin, 0, 0, true);
  fault.fail(); noteCompletion(origin, time.now, time.now - 100);
  assert.equal(lines.length, 3, "a fresh failure warns again after record cleanup");
  time.advance(-1000);
  for (const [i, line] of lines.entries()) {
    const at = new Date(time.now + (i ? 900 : 700)).toISOString();
    assert.ok(line.includes(origin)); assert.ok(line.includes(file)); assert.ok(line.includes(at));
    assert.match(line, /Tiresias itself will keep waiting until/);
    assert.match(line, /Other Tiresias processes and later runs may not know about this wait and could contact the site early/);
    assert.match(line, /Pause other requests to/);
    assert.equal(line.split("\n").length, 2, "exactly one warning line");
  }
});

test("warning: private unshared completion and learned delay print no publication warning", async t => {
  const { origin, home, file } = setup(); const lines = warnings(t);
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ private_spacing: "none" }));
  const bytes = fs.readFileSync(file, "utf8");
  await callContext.run({ private: true }, async () => {
    const done = await throttle(origin, 0.01, signal(), origin, true);
    noteDelay(origin, 0.05); done();
    assert.equal(extendNext(origin, Date.now() + 50), false);
    assert.deepEqual(noteCompletion(origin, Date.now(), Date.now() + 50), { published: false });
  });
  assert.deepEqual(lines, []); assert.equal(fs.readFileSync(file, "utf8"), bytes);
});

test("cleanup: a warning throw still releases the lease and the queue turn", async t => {
  const { origin, file } = setup();
  const done = await throttle(origin, 0.01, signal(), origin, true);
  const fault = failPublication(t, file);
  const warning = t.mock.method(process.stderr, "write", () => { throw new Error("warning failed"); });
  assert.throws(done, /warning failed/);
  warning.mock.restore();
  const lines = warnings(t);
  noteCompletion(origin, 0, 0); // the same failed deadline still needs its first printed warning
  assert.equal(lines.length, 1, "a failed warning attempt does not silence the warning forever");
  fault.restore();
  assert.equal(fs.existsSync(file + ".active"), false); assert.equal(leaseCount(), 0);
  const next = await throttle(origin, 0.01, AbortSignal.timeout(1500), origin, true); next();
  await tick(); assert.equal(mapSizes().chains, 0);
});

// Native ESM bindings cannot be replaced in this process. Isolated children enable Node's
// module mock only for the two contract throws; all lease/storage work is still real.
for (const at of ["noteCompletion", "lease release"] as const) {
  test(`cleanup: a ${at} throw still releases the lease and the queue turn`, async () => {
    const { origin, file } = setup();
    const script = `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import { mock } from 'node:test';
      import * as hosts from './dist/hosts.js';
      import { leaseCount } from './dist/lifetime.js';
      let fail = true;
      mock.module('./dist/hosts.js', { namedExports: { ...hosts,
        noteCompletion: (...args) => {
          if (${JSON.stringify(at)} === 'noteCompletion' && fail) { fail = false; throw new Error('completion failed'); }
          return hosts.noteCompletion(...args);
        },
        acquireActive: async (...args) => {
          const release = await hosts.acquireActive(...args);
          return () => { release(); if (${JSON.stringify(at)} === 'lease release' && fail) { fail = false; throw new Error('release failed'); } };
        }
      }});
      const { throttle, mapSizes } = await import('./dist/queue.js?cleanup');
      const origin = ${JSON.stringify(origin)};
      const done = await throttle(origin, .01, new AbortController().signal, origin, true);
      assert.throws(done, /${at === "noteCompletion" ? "completion" : "release"} failed/);
      assert.equal(fs.existsSync(${JSON.stringify(file + ".active")}), false);
      assert.equal(leaseCount(), 0);
      const next = await throttle(origin, .01, AbortSignal.timeout(1000), origin, true); next();
      await new Promise(r => setImmediate(r)); assert.equal(mapSizes().chains, 0);
    `;
    await promisify(execFile)(process.execPath, ["--experimental-test-module-mocks", "--input-type=module", "-e", script], { timeout: 5000 });
  });
}

test("ordinary: an uncontended held request keeps exactly the steps 1–3 filesystem counts", async t => {
  const { origin, file } = setup();
  // Finish startup work before measuring a request with an existing valid stamp.
  const warm = await acquireActive(origin, signal());
  reserve(origin, 0, 0, true); noteCompletion(origin, Date.now(), Date.now()); warm();
  await tick();
  const counts = { reads: 0, writes: 0, opens: 0, closes: 0, renames: 0, removals: 0, stats: 0 };
  const fds = new Set<number>(); const open = fs.openSync, close = fs.closeSync;
  t.mock.method(fs, "openSync", ((...args: Parameters<typeof open>) => {
    const fd = open(...args);
    if (String(args[0]).startsWith(path.dirname(file) + path.sep)) { counts.opens++; fds.add(fd); }
    return fd;
  }) as typeof open);
  t.mock.method(fs, "closeSync", (fd: number) => { if (fds.delete(fd)) counts.closes++; close(fd); });
  for (const [name, key] of [["readFileSync", "reads"], ["writeSync", "writes"], ["fstatSync", "stats"], ["lstatSync", "stats"], ["renameSync", "renames"], ["rmSync", "removals"]] as const) {
    const original = fs[name] as (...args: any[]) => any;
    t.mock.method(fs, name, ((...args: any[]) => {
      if (typeof args[0] === "number" ? fds.has(args[0]) : String(args[0]).startsWith(path.dirname(file) + path.sep)) counts[key]++;
      return original(...args);
    }) as any);
  }
  const release = await acquireActive(origin, signal());
  reserve(origin, 0, 0, true); noteCompletion(origin, Date.now(), Date.now()); release();
  t.mock.restoreAll();
  assert.deepEqual(counts, { reads: 5, writes: 5, opens: 10, closes: 10, renames: 2, removals: 3, stats: 13 });
});

// These use real local arrivals. reserveRequest deliberately supplies no queue clock:
// the failed shared write must be remembered by hosts.ts itself, not masked by nextOk.
async function network() {
  const arrivals: number[] = [];
  const s = await serve((_req, res) => { arrivals.push(Date.now()); text(res, "page"); });
  servers.push(s);
  return { ...s, arrivals, ...setup(s.url) };
}
async function reserveRequest(origin: string, spacing: number, pass?: SpacingStamp) {
  const release = await acquireActive(origin, signal());
  try {
    for (;;) {
      const slot = reserve(origin, spacing, 0, true, pass);
      const wait = slot - Date.now();
      if (wait <= 0) break;
      await pause(wait);
    }
    const response = await fetch(origin + "/next"); await response.text();
  } finally { release(); }
}
const gap = (actual: number, owed: number) => assert.ok(actual >= owed - 10, `arrival gap ${actual}ms must cover ${owed}ms`);

test("network: failed completion survives writes restored before its deadline", async t => {
  const s = await network(); warnings(t);
  await (await fetch(s.origin + "/first")).text();
  const completed = Date.now(), fault = failPublication(t, s.file);
  noteCompletion(s.origin, completed, completed + 350); fault.restore();
  await reserveRequest(s.origin, 20);
  assert.equal(s.arrivals.length, 2); gap(s.arrivals[1] - completed, 350);
  gap(s.arrivals[1] - s.arrivals[0], 350);
});

test("network: a learned Crawl-delay survives extension failure and restored writes", async t => {
  const s = await network(); warnings(t);
  await (await fetch(s.origin + "/first")).text();
  const learned = Date.now(), fault = failPublication(t, s.file);
  noteDelay(s.origin, 0.35); fault.restore();
  await reserveRequest(s.origin, 20);
  gap(s.arrivals[1] - learned, 350); gap(s.arrivals[1] - s.arrivals[0], 350);
});

test("network: larger next spacing starts at the real unpublished completion time", async t => {
  const s = await network(); warnings(t);
  await (await fetch(s.origin + "/first")).text();
  await pause(120); // processing the answer is part of the held request, before completion
  const completed = Date.now(), fault = failPublication(t, s.file);
  noteCompletion(s.origin, completed, completed + 70); fault.restore();
  await pause(90); // original deadline has passed, but the larger next spacing has not
  await reserveRequest(s.origin, 350);
  gap(s.arrivals[1] - completed, 350); gap(s.arrivals[1] - s.arrivals[0], 470);
});

test("network: an exact shared robots pass cannot bypass a local failed wait", async t => {
  const s = await network(); warnings(t);
  await (await fetch(s.origin + "/robots.txt")).text();
  const completed = Date.now(); const pass = noteCompletion(s.origin, completed, completed + 30).stamp!;
  assert.ok(pass);
  const fault = failPublication(t, s.file); extendNext(s.origin, completed + 350); fault.restore();
  await reserveRequest(s.origin, 30, pass);
  gap(s.arrivals[1] - completed, 350);
});

test("network: private unshared admission honours a failed shared wait", async t => {
  const s = await network(); warnings(t);
  await (await fetch(s.origin + "/first")).text();
  const completed = Date.now(), fault = failPublication(t, s.file);
  noteCompletion(s.origin, completed, completed + 350); fault.restore();
  fs.writeFileSync(path.join(s.home, "config.json"), JSON.stringify({ private_spacing: "none" }));
  await callContext.run({ private: true }, () => reserveRequest(s.origin, 20));
  gap(s.arrivals[1] - completed, 350);
});

test("network: cancellation and queue cleanup preserve the owed arrival gap", async t => {
  const s = await network(); warnings(t);
  await (await fetch(s.origin + "/first")).text();
  const completed = Date.now(), fault = failPublication(t, s.file);
  noteCompletion(s.origin, completed, completed + 350); fault.restore();
  const controller = new AbortController();
  const queued = throttle(s.origin, 0, controller.signal, s.origin, true);
  await tick(); controller.abort(); await assert.rejects(queued.then(done => { done(); })); await tick();
  assert.equal(mapSizes().chains, 0); assert.equal(mapSizes().waiting, 0);
  await reserveRequest(s.origin, 20);
  gap(s.arrivals[1] - completed, 350); assert.equal(s.arrivals.length, 2);
});
