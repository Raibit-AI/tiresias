// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, test, type TestContext } from "node:test";
import { Turns } from "../queue.js";
import { sha256 } from "../store.js";
import { freshHome, neverAsk, text } from "./helper.js";
import { deadline } from "./rendezvous.js";

const savedEnv = { ...process.env };
const homes: string[] = [];
const childCleanups: (() => Promise<void>)[] = [];
let sequence = 0;
afterEach(async () => {
  // Node runs afterEach before t.after: stop every writer before removing its store,
  // including children started by tests that failed before receiving a reply.
  const settled = await Promise.allSettled(childCleanups.splice(0).map(cleanup => cleanup()));
  const failures = settled.filter(result => result.status === "rejected");
  if (failures.length) throw new AggregateError(failures.map(result => result.reason), "Child cleanup failed");
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
  for (const key of ["TIRESIAS_HOME", "TIRESIAS_HOST_SPACING_MS", "TIRESIAS_SAFE_BROWSING", "TIRESIAS_CONFIRM", "TIRESIAS_DOORS_DEFAULT"]) {
    if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key];
  }
});
function setup(origin = `https://p2-limits-${++sequence}.example`) {
  const home = freshHome(); homes.push(home); neverAsk(home);
  const file = path.join(home, "hosts", sha256(origin).slice(0, 32));
  fs.mkdirSync(path.dirname(file), { mode: 0o700 });
  fs.writeFileSync(file, '{"v":1,"last":0,"next":0}', { mode: 0o600 });
  return { home, origin, file };
}

// Thirty ordinary one-second intervals in production, scaled to three seconds ONLY by
// the existing test spacing environment. No fake clock, fake pid or in-process module copy.
const TEST_SPACING_MS = 100;
const WAIT_MS = 30 * TEST_SPACING_MS;
const SHUTDOWN_DEBT_MS = 30_000;
const SHUTDOWN_BOUND_MS = 1_500;
type Learned = { at: number; until: number; faults: number; restored: boolean; persisted: number; pid: number };
type Arrival = { path: string; at: number };

async function server(t: TestContext) {
  const arrivals: Arrival[] = [];
  const s = http.createServer((req, res) => {
    arrivals.push({ path: req.url!, at: Date.now() });
    // The learner reads this real response before learning the spacing deadline.
    text(res, String(WAIT_MS));
  });
  t.after(() => new Promise<void>(resolve => {
    s.closeAllConnections(); s.close(() => resolve());
  }));
  // Unlike the older helper, reject on listen EPERM so the remaining non-network tests
  // still run in the restricted sandbox. This is a failure, never a skip.
  await new Promise<void>((resolve, reject) => {
    s.once("error", reject); s.listen(0, "127.0.0.1", resolve);
  });
  return { origin: `http://127.0.0.1:${(s.address() as { port: number }).port}`, arrivals };
}

// IPC commands keep the learner alive without debt timers. Every publication fault is
// injected at renameSync, targets only the stamp, and is restored in finally before
// reporting recovery. Locks, leases and the other process's writes remain real.
async function child(t: TestContext, store: ReturnType<typeof setup>) {
  const script = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import http from 'node:http';
    import { mock } from 'node:test';
    import { extendNext, spacingMs } from ${JSON.stringify(new URL("../hosts.js", import.meta.url).href)};
    import { Turns } from ${JSON.stringify(new URL("../queue.js", import.meta.url).href)};
    import { finish, shutdown, leaseCount } from ${JSON.stringify(new URL("../lifetime.js", import.meta.url).href)};
    import { installShutdown } from ${JSON.stringify(new URL("../background.js", import.meta.url).href)};
    const { origin, file } = ${JSON.stringify(store)};
    assert.equal(spacingMs(), ${TEST_SPACING_MS}, 'test spacing must be active in real children');
    installShutdown();
    const get = url => new Promise((resolve, reject) => {
      const req = http.get(url, { agent: false }, res => {
        let body = ''; res.setEncoding('utf8'); res.on('data', c => body += c);
        res.on('end', () => resolve(body)); res.on('error', reject);
      });
      req.on('error', reject);
    });
    const send = (id, result) => process.send({ id, result });
    process.on('message', async ({ id, command, fail = true }) => {
      try {
        if (command === 'learn' || command === 'debt') {
          const turns = new Turns();
          let wait = ${SHUTDOWN_DEBT_MS};
          if (command === 'learn') {
            await turns.take(new URL(origin + '/learn'), spacingMs() / 1000, AbortSignal.timeout(10000));
            wait = Number(await get(origin + '/learn'));
            assert.equal(wait, 30 * spacingMs());
          }
          const at = Date.now(), until = at + wait;
          const rename = fs.renameSync;
          let faults = 0;
          const fault = mock.method(fs, 'renameSync', (from, to) => {
            if (fail && String(to) === file) {
              faults++; throw Object.assign(new Error('injected full disk'), { code: 'ENOSPC' });
            }
            return rename(from, to);
          });
          try {
            // Call the real learned-deadline publisher directly, as redirected robots do.
            // In particular, do not use noteDelay's extra queue clock: that could hide a
            // regression in hosts.ts's failure memory in the learner's next request.
            extendNext(origin, until);
            turns.giveBack(); // completion also fails before writes are restored
          } finally { fault.mock.restore(); turns.giveBack(); }
          assert.equal(fs.renameSync, rename, 'writes restored');
          assert.equal(leaseCount(), 0);
          assert.equal(fs.existsSync(file + '.active'), false);
          if (fail) {
            assert.ok(faults > 0, 'publication fault was reached');
          }
          send(id, { at, until, faults, restored: true,
            persisted: JSON.parse(fs.readFileSync(file, 'utf8')).next, pid: process.pid });
        } else if (command === 'request') {
          const turns = new Turns();
          let admittedAt;
          try {
            await turns.take(new URL(origin + '/next'), spacingMs() / 1000, AbortSignal.timeout(10000));
            admittedAt = Date.now();
            await get(origin + '/next');
          } finally { turns.giveBack(); }
          send(id, { admittedAt, pid: process.pid });
        } else if (command === 'finish') {
          await finish(100); process.disconnect(); // normal end; no explicit process.exit()
        } else if (command === 'shutdown') {
          shutdown(0);
        } else { throw new Error('unknown test command: ' + command); }
      } catch (e) { process.send({ id, error: e.stack }); process.exitCode = 1; process.disconnect(); }
    });
    process.send({ id: 0, result: { pid: process.pid } });
  `;
  const c = spawn(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, TIRESIAS_HOME: store.home, TIRESIAS_HOST_SPACING_MS: String(TEST_SPACING_MS) },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = "", id = 0;
  c.stderr!.on("data", d => { stderr += d; });
  type Reply = { id: number; result?: any; error?: string };
  const messages = new Map<number, Reply>();
  const waiters = new Map<number, (reply: Reply) => void>();
  c.on("message", value => {
    const reply = value as Reply;
    const waiter = waiters.get(reply.id);
    if (waiter) { waiters.delete(reply.id); waiter(reply); } else messages.set(reply.id, reply);
  });
  let spawnError: Error | undefined;
  c.on("error", e => { spawnError = e; });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    c.once("exit", (code, signal) => resolve({ code, signal }));
  });
  childCleanups.push(async () => {
    if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
    await deadline(exited, `child cleanup (${t.name})`, 3000);
  });
  async function reply(n: number) {
    const message = messages.get(n);
    const pending = message ? Promise.resolve(message) : new Promise<Reply>(resolve => waiters.set(n, resolve));
    const result = await deadline(Promise.race([pending, exited.then(exit => {
      throw new Error(`child exited before reply ${n}: ${JSON.stringify(exit)}; ${spawnError ?? ""}; ${stderr}`);
    })]), `child reply ${n}`, 12_000);
    if (result.error) throw new Error(`${result.error}\n${stderr}`);
    return result.result;
  }
  await reply(0);
  return {
    c, exited,
    send(command: string) { c.send({ id: ++id, command }); },
    async run(command: string, fail = true) { const n = ++id; c.send({ id: n, command, fail }); return reply(n); },
  };
}
function learned(value: Learned, fail: boolean) {
  assert.equal(value.restored, true);
  assert.equal(value.until - value.at, WAIT_MS);
  if (fail) { assert.ok(value.faults > 0); assert.ok(value.persisted < value.until); }
  else { assert.equal(value.faults, 0); assert.ok(value.persisted >= value.until); }
}
function nextArrival(arrivals: Arrival[]) {
  assert.deepEqual(arrivals.map(a => a.path), ["/learn", "/next"]);
  return arrivals[1].at;
}

// Documented accepted limitation (MEDIUM), NOT a guarantee of cross-process protection:
// only successful publication can tell an independent process about this deadline.
test("accepted limitation (MEDIUM): a living learner cannot protect another process after failed publication and disk recovery", async t => {
  const s = await server(t), store = setup(s.origin);
  const one = await child(t, store), two = await child(t, store);
  const wait: Learned = await one.run("learn"); learned(wait, true);
  assert.equal(one.c.exitCode, null); process.kill(wait.pid, 0);
  const sent = await two.run("request");
  assert.notEqual(sent.pid, wait.pid);
  assert.ok(nextArrival(s.arrivals) < wait.until, "documented early network arrival while the learner lives");
  process.kill(wait.pid, 0);
});

test("accepted limitation (MEDIUM): restart loses unpublished debt and a later process contacts the site before the deadline", async t => {
  const s = await server(t), store = setup(s.origin);
  const one = await child(t, store);
  const wait: Learned = await one.run("learn"); learned(wait, true);
  one.send("finish"); assert.deepEqual(await deadline(one.exited, "learner normal exit"), { code: 0, signal: null });
  // Start only AFTER exit: this is also a later invocation, not merely overlapping queues.
  const restarted = await child(t, store);
  const sent = await restarted.run("request");
  assert.notEqual(sent.pid, wait.pid);
  assert.ok(sent.admittedAt < wait.until, "the new process has no memory of the unpublished wait");
  assert.ok(nextArrival(s.arrivals) < wait.until, "documented early network arrival after restart");
});

test("publication control: another process's request reaches the server only after the saved deadline", async t => {
  const s = await server(t), store = setup(s.origin);
  const one = await child(t, store), two = await child(t, store);
  const wait: Learned = await one.run("learn", false); learned(wait, false);
  await two.run("request");
  assert.ok(nextArrival(s.arrivals) >= wait.until, "no network arrival before the published deadline");
});

test("local protection: the learner itself waits the full unpublished deadline after writes recover", async t => {
  const s = await server(t), store = setup(s.origin);
  const one = await child(t, store);
  const wait: Learned = await one.run("learn"); learned(wait, true);
  await one.run("request");
  assert.ok(nextArrival(s.arrivals) >= wait.until, "the learner's actual network arrival covers the full wait");
});

for (const how of ["finish", "shutdown", "SIGTERM"] as const) {
  test(`shutdown: unpublished debt does not delay ${how} or process exit`, async t => {
    const store = setup(), one = await child(t, store);
    const wait: Learned = await one.run("debt");
    assert.ok(wait.faults > 0); assert.equal(wait.restored, true);
    assert.equal(wait.until - wait.at, SHUTDOWN_DEBT_MS);
    assert.ok(wait.persisted < wait.until);
    const start = performance.now();
    assert.ok(Date.now() < wait.until - SHUTDOWN_DEBT_MS / 2, "most of the unpublished wait is still owed");
    if (how === "SIGTERM") one.c.kill("SIGTERM"); else one.send(how);
    const exit = await deadline(one.exited, `${how} bounded exit`, SHUTDOWN_BOUND_MS);
    const elapsed = performance.now() - start;
    assert.deepEqual(exit, { code: how === "SIGTERM" ? 143 : 0, signal: null });
    assert.ok(elapsed < SHUTDOWN_BOUND_MS && Date.now() < wait.until, `exit took ${elapsed} ms of ${SHUTDOWN_DEBT_MS} ms debt`);
    assert.equal(fs.existsSync(store.file + ".active"), false);
    t.diagnostic(`${how}: exited in ${elapsed.toFixed(1)} ms with ${wait.until - Date.now()} ms of unpublished wait remaining`);
  });
}

const calls = ["openSync", "readFileSync", "writeSync", "closeSync", "renameSync", "rmSync", "fstatSync", "lstatSync", "statSync", "existsSync", "accessSync", "readdirSync", "utimesSync", "linkSync"] as const;
type Call = typeof calls[number];
const kinds = ["record", "lease", "lock", "temporary", "directory", "other"] as const;
type Kind = typeof kinds[number];
const emptyCounts = () => Object.fromEntries(calls.map(call => [call, 0])) as Record<Call, number>;

test("ordinary cost: one uncontended held Turns request measures every hosts filesystem call by file kind", async t => {
  const store = setup();
  process.env.TIRESIAS_HOST_SPACING_MS = "0";
  // Warm unrelated settings/cooldown startup outside the measured request and origin.
  const warm = new Turns();
  try {
    await warm.take(new URL("https://p2-cost-warm.example"), 0.001, AbortSignal.timeout(2000));
  } finally { warm.giveBack(); }
  await new Promise<void>(resolve => setImmediate(resolve));
  const dir = path.dirname(store.file);
  const counts = Object.fromEntries(kinds.map(kind => [kind, emptyCounts()])) as Record<Kind, Record<Call, number>>;
  const descriptors = new Map<number, Kind>();
  const creations = { lock: 0, lease: 0, temporary: 0, other: 0 };
  const nonemptyWrites = { record: 0, lease: 0, lock: 0, temporary: 0, directory: 0, other: 0 };
  function kindOf(value: unknown): Kind | undefined {
    if (typeof value === "number") return descriptors.get(value);
    const file = String(value);
    if (file === dir) return "directory";
    if (!file.startsWith(dir + path.sep)) return;
    if (file === store.file) return "record";
    if (file === store.file + ".active") return "lease";
    if (file === store.file + ".lock") return "lock";
    if (file.startsWith(store.file + ".") && file.endsWith(".tmp")) return "temporary";
    return "other";
  }
  for (const call of calls) {
    const original = fs[call] as (...args: any[]) => any;
    t.mock.method(fs, call, ((...args: any[]) => {
      // Attribute rename to its destination stamp, not to both source and destination.
      const twoPaths = call === "renameSync" || call === "linkSync";
      const kind = twoPaths ? kindOf(args[1]) ?? kindOf(args[0]) : kindOf(args[0]);
      if (kind) counts[kind][call]++;
      const result = original(...args);
      if (call === "openSync" && kind) {
        descriptors.set(result, kind);
        if (typeof args[1] === "number" && (args[1] & fs.constants.O_CREAT)) {
          assert.ok(args[1] & fs.constants.O_EXCL, "measured creation must be exclusive");
          creations[kind === "lock" || kind === "lease" || kind === "temporary" ? kind : "other"]++;
        }
      }
      if (call === "writeSync" && kind && result > 0) nonemptyWrites[kind]++;
      if (call === "closeSync") descriptors.delete(args[0]);
      return result;
    }) as any);
  }
  const turns = new Turns();
  try {
    await turns.take(new URL(store.origin + "/page"), 0.001, AbortSignal.timeout(2000));
    turns.giveBack();
  } finally { t.mock.restoreAll(); turns.giveBack(); }
  t.diagnostic("hosts/ counts (rename attributed to destination; directory checks shown separately):");
  t.diagnostic("call | " + kinds.join(" | "));
  for (const call of calls) t.diagnostic(`${call} | ${kinds.map(kind => counts[kind][call]).join(" | ")}`);
  t.diagnostic(`exclusive creations: ${JSON.stringify(creations)}; nonempty write calls: ${JSON.stringify(nonemptyWrites)}`);
  assert.equal(descriptors.size, 0, "every measured descriptor was closed");
  // Exact counts pin the budget, including the owned lock's extra content writes/reads.
  const expected = Object.fromEntries(kinds.map(kind => [kind, emptyCounts()])) as typeof counts;
  Object.assign(expected.record, { openSync: 2, readFileSync: 2, closeSync: 2, renameSync: 2, fstatSync: 4 });
  // rmSync's own lstatSync calls are visible through node:fs and included too.
  Object.assign(expected.lease, { openSync: 2, readFileSync: 1, writeSync: 1, closeSync: 2, rmSync: 1, fstatSync: 2, lstatSync: 1 });
  Object.assign(expected.lock, { openSync: 4, readFileSync: 2, writeSync: 2, closeSync: 4, rmSync: 2, fstatSync: 4, lstatSync: 2 });
  Object.assign(expected.temporary, { openSync: 2, writeSync: 2, closeSync: 2 });
  Object.assign(expected.directory, { lstatSync: 3, accessSync: 2 });
  assert.deepEqual(counts, expected);
  assert.deepEqual(creations, { lock: 2, lease: 1, temporary: 2, other: 0 });
  assert.deepEqual(nonemptyWrites, { record: 0, lease: 1, lock: 2, temporary: 2, directory: 0, other: 0 });
});
