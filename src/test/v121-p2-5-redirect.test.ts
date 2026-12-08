// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { callContext } from "../context.js";
import { cooldownLeft, CUR, onCooldown, setCooldown } from "../cooldown.js";
import { politeFetch } from "../fetcher.js";
import { acquireActive, reserve } from "../hosts.js";
import { throttle } from "../queue.js";
import { getRobots } from "../rules.js";
import { sha256 } from "../store.js";
import { freshHome, neverAsk, serve, text, type TestServer } from "./helper.js";
import { deadline, heldResponse, waitForEvent } from "./rendezvous.js";

const homes: string[] = [], servers: TestServer[] = [];
const env = { ...process.env };
let sequence = 0;
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
  for (const key of ["TIRESIAS_HOST_SPACING_MS", "TIRESIAS_ALLOW_PRIVATE"]) {
    if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key];
  }
});
function setup() {
  const home = freshHome(); homes.push(home); neverAsk(home);
  process.env.TIRESIAS_ALLOW_PRIVATE = "1";
  process.env.TIRESIAS_HOST_SPACING_MS = "0";
  const file = path.join(home, CUR);
  fs.writeFileSync(file, "\n", { mode: 0o600 });
  return { home, file, origin: `https://p2-retry-${++sequence}.example` };
}
function warnings(t: TestContext) {
  const lines: string[] = [];
  t.mock.method(process.stderr, "write", ((line: string) => { lines.push(String(line)); return true; }) as typeof process.stderr.write);
  return lines;
}
const signal = () => new AbortController().signal;
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const rows = (file: string) => fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));

// Inject only at real log reads/writes. Descriptor tracking leaves leases and spacing
// records untouched. TestContext restores every fs mock even after a failed assertion.
function logFault(t: TestContext, file: string, kind: "read" | "append", beforeFailure?: () => void) {
  const open = fs.openSync, read = fs.readSync, write = fs.writeSync, close = fs.closeSync;
  const reading = new Set<number>(), appending = new Set<number>();
  let enabled = true, hits = 0, attempts = 0;
  const observe = () => {
    // An independent check during the fault can see local memory, without
    // recursively injecting into its own log read.
    enabled = false;
    try { beforeFailure?.(); } finally { enabled = true; }
  };
  t.mock.method(fs, "openSync", ((...args: Parameters<typeof open>) => {
    const fd = open(...args);
    if (String(args[0]) === file) {
      if (typeof args[1] === "number" && (args[1] & fs.constants.O_APPEND)) appending.add(fd);
      else reading.add(fd);
    }
    return fd;
  }) as typeof open);
  t.mock.method(fs, "readSync", ((...args: Parameters<typeof read>) => {
    if (enabled && kind === "read" && reading.has(args[0])) {
      hits++; observe(); throw Object.assign(new Error("injected log read failure"), { code: "EIO" });
    }
    return read(...args);
  }) as typeof read);
  t.mock.method(fs, "writeSync", ((...args: Parameters<typeof write>) => {
    if (appending.has(args[0])) {
      attempts++;
      if (enabled && kind === "append") { hits++; observe(); throw Object.assign(new Error("injected full disk"), { code: "ENOSPC" }); }
    }
    return write(...args);
  }) as typeof write);
  t.mock.method(fs, "closeSync", (fd: number) => { reading.delete(fd); appending.delete(fd); close(fd); });
  return {
    get attempts() { return attempts; },
    restore() { enabled = false; assert.ok(hits > 0, `${kind} fault was reached`); },
  };
}
function listen(t: TestContext, fn: (origin: string) => void) {
  onCooldown.push(fn);
  t.after(() => { onCooldown.splice(onCooldown.indexOf(fn), 1); });
}

for (const kind of ["read", "append"] as const) {
  test(`Retry-After: ${kind} failure keeps the local wait, notifies and cancels a held queue`, async t => {
    const { file, origin } = setup(); warnings(t);
    const release = await throttle(origin, 0, signal(), origin, true);
    const controller = new AbortController();
    const queued = throttle(origin, 0, controller.signal, origin, true);
    const rejected = assert.rejects(queued, /Retry-After/);
    let notices = 0; listen(t, o => { if (o === origin) notices++; });
    // Invalidate the cached log stamp so the next load really reads bytes.
    fs.appendFileSync(file, "\n");
    let rememberedAtFault = false;
    const fault = logFault(t, file, kind, () => { rememberedAtFault = cooldownLeft(origin) === 2; });
    try {
      assert.equal(setCooldown(origin, 429, "2"), 2, "the answered request still reports its known wait");
      fault.restore();
      assert.equal(rememberedAtFault, true, "the local wait exists before the fallible filesystem call");
      assert.equal(notices, 1);
      assert.equal(fault.attempts, 1, "even a failed read attempts the append");
      await deadline(rejected, "queued request cancelled before the holder releases");
      fs.rmSync(file); // no persisted deadline can mask missing local memory
      assert.equal(cooldownLeft(origin), 2);
      release();
      await assert.rejects(throttle(origin, 0, signal(), origin), /Retry-After/);
    } finally {
      controller.abort(); release(); await rejected.catch(() => {});
    }
  });
}

test("Retry-After: an identical saved deadline appends once and still notifies twice", t => {
  const { file, origin } = setup();
  const now = Date.now(); t.mock.method(Date, "now", () => now);
  let notices = 0; listen(t, o => { if (o === origin) notices++; });
  setCooldown(origin, 429, "2"); setCooldown(origin, 429, "2");
  assert.deepEqual(rows(file), [{ v: 1, origin, until: now + 2000 }]);
  assert.equal(notices, 2);
});

test("Retry-After: an identical deadline retries publication after a failed append", t => {
  const { file, origin } = setup(); warnings(t);
  const now = Date.now(); t.mock.method(Date, "now", () => now);
  const fault = logFault(t, file, "append");
  assert.equal(setCooldown(origin, 429, "2"), 2); fault.restore();
  setCooldown(origin, 429, "2");
  assert.equal(fault.attempts, 2, "a local deadline is not proof that the wait was saved");
  assert.deepEqual(rows(file), [{ v: 1, origin, until: now + 2000 }]);
});

test("Retry-After: a failed load cannot deduplicate against an identical local deadline", t => {
  const { file, origin } = setup();
  const now = Date.now(); t.mock.method(Date, "now", () => now);
  setCooldown(origin, 429, "2");
  fs.appendFileSync(file, "\n");
  const fault = logFault(t, file, "read");
  assert.equal(setCooldown(origin, 429, "2"), 2); fault.restore();
  assert.equal(fault.attempts, 1, "an unreadable log allows a harmless duplicate");
  assert.equal(rows(file).length, 2);
});

test("Retry-After: failed publication warns in plain words before returning the wait", t => {
  const { file, origin } = setup(); const lines = warnings(t);
  const now = Date.now(); t.mock.method(Date, "now", () => now);
  const fault = logFault(t, file, "append");
  assert.equal(setCooldown(origin, 429, "2"), 2); fault.restore();
  assert.equal(lines.length, 1);
  for (const value of [origin, file, new Date(now + 2000).toISOString()]) assert.ok(lines[0].includes(value));
  assert.match(lines[0], /Tiresias itself will keep waiting until/);
  assert.match(lines[0], /Other Tiresias processes and later runs may not know about this wait and could contact the site early/);
  assert.match(lines[0], /Pause other requests to/);
});

test("Retry-After: a warning failure still notifies queued callers", t => {
  const { file, origin } = setup();
  let notices = 0; listen(t, o => { if (o === origin) notices++; });
  const fault = logFault(t, file, "append");
  t.mock.method(process.stderr, "write", () => { throw new Error("warning failed"); });
  assert.throws(() => setCooldown(origin, 429, "2"), /warning failed/);
  fault.restore(); fs.rmSync(file);
  assert.equal(notices, 1); assert.equal(cooldownLeft(origin), 2);
});

test("Retry-After: private calls still publish only the shared cooldown log", t => {
  const { home, file, origin } = setup();
  const now = Date.now(); t.mock.method(Date, "now", () => now);
  callContext.run({ private: true }, () => setCooldown(origin, 429, "2"));
  assert.deepEqual(rows(file), [{ v: 1, origin, until: now + 2000 }]);
  assert.deepEqual(fs.readdirSync(home).sort(), ["confirmations.json", CUR].sort());
});

test("Retry-After: an origin above MAX_ORIGIN stays local without an oversized line", () => {
  const { file } = setup();
  const origin = `https://${Array.from({ length: 7 }, () => "a".repeat(60)).join(".")}.example`;
  setCooldown(origin, 429, "2");
  assert.deepEqual(rows(file), []); assert.equal(cooldownLeft(origin), 2);
});

// No queue clock is supplied here: only hosts.ts's step-4 local record or the
// shared stamp can protect this arrival after redirected robots releases A's lease.
async function reservedRequest(origin: string) {
  const release = await acquireActive(origin, signal());
  try {
    for (;;) {
      const wait = reserve(origin, 0, 0, true) - Date.now();
      if (wait <= 0) break;
      await pause(wait);
    }
    await (await fetch(origin + "/next")).text();
  } finally { release(); }
}
for (const publication of ["fails", "succeeds"] as const) {
  test(`redirected robots: publication ${publication} protects the ${publication === "fails" ? "same process" : "second process"} arrival`, async t => {
    const { home } = setup(); const lines = warnings(t);
    process.env.TIRESIAS_HOST_SPACING_MS = "40";
    const arrivals: { path: string; at: number }[] = [];
    let a!: TestServer;
    const b = await serve((_req, res) => {
      assert.equal(fs.existsSync(hostFile + ".active"), false, "A's lease was released before B's policy arrived");
      text(res, "User-agent: *\nAllow: /\nCrawl-delay: 1\n");
    }); servers.push(b);
    a = await serve((req, res) => {
      arrivals.push({ path: req.url!, at: Date.now() });
      if (req.url === "/robots.txt") text(res, "", 302, { location: b.url + "/robots.txt" });
      else text(res, "page");
    }); servers.push(a);
    const hostFile = path.join(home, "hosts", sha256(a.url).slice(0, 32));
    // Track only A's extension after B answered; the earlier reservation and
    // redirect completion must succeed so this really exercises the unleased case.
    let until = 0, attempts = 0, enabled = true;
    const rename = fs.renameSync;
    t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (enabled && String(to) === hostFile && b.hits.length) {
        attempts++; until = JSON.parse(fs.readFileSync(from, "utf8")).next;
        assert.equal(fs.existsSync(hostFile + ".active"), false);
        if (publication === "fails") throw Object.assign(new Error("injected full disk"), { code: "ENOSPC" });
      }
      rename(from, to);
    });
    assert.equal((await getRobots(a.url)).crawlDelay, 1);
    enabled = false;
    assert.equal(attempts, 1); assert.ok(until > Date.now());
    assert.equal(b.count("/robots.txt"), 1);
    if (publication === "fails") {
      assert.equal(lines.length, 1);
      assert.ok(JSON.parse(fs.readFileSync(hostFile, "utf8")).next < until);
      await reservedRequest(a.url); // storage has recovered, but local debt remains
    } else {
      assert.equal(lines.length, 0);
      const script = `
        import { throttle } from './dist/queue.js';
        const origin = ${JSON.stringify(a.url)};
        console.log(Date.now());
        const done = await throttle(origin, 0, new AbortController().signal, origin, true);
        try { await (await fetch(origin + '/next')).text(); } finally { done(); }
      `;
      const child = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env }, timeout: 5000 });
      assert.ok(Number(child.stdout.trim()) < until - 100, "the second process tried while the published wait was still owed");
    }
    assert.deepEqual(arrivals.map(a => a.path), ["/robots.txt", "/next"]);
    assert.ok(arrivals[1].at >= until, `arrival ${arrivals[1].at} must reach deadline ${until}`);
    assert.ok(arrivals[1].at - arrivals[0].at >= 1000, "the server sees the full Crawl-delay");
  });
}

for (const kind of ["read", "append"] as const) {
  test(`network Retry-After: ${kind} failure cancels the queue and keeps the full arrival wait`, async t => {
    const { file } = setup(); warnings(t);
    const held = heldResponse(); t.after(() => held.release());
    let arrived!: () => void;
    const arrival = new Promise<void>(resolve => { arrived = resolve; });
    const arrivals: { path: string; at: number }[] = [];
    const s = await serve((req, res) => {
      arrivals.push({ path: req.url!, at: Date.now() });
      if (req.url === "/robots.txt") return text(res, "User-agent: *\nAllow: /\n");
      if (req.url === "/limited") {
        arrived(); held.hold(() => text(res, "wait", 429, { "retry-after": "1" }));
      } else text(res, "page");
    }); servers.push(s);
    await getRobots(s.url);
    const first = politeFetch(s.url + "/limited");
    await waitForEvent(arrival, first, "429 request arrived");
    const controller = new AbortController();
    let enqueued!: () => void;
    const ready = new Promise<void>(resolve => { enqueued = resolve; });
    const set = Map.prototype.set;
    const watching = t.mock.method(Map.prototype, "set", function(this: Map<any, any>, key: any, value: any) {
      const result = set.call(this, key, value);
      if (key === s.url && value instanceof Set) enqueued(); // queue's waiting set
      return result;
    });
    const queued = politeFetch(s.url + "/queued", { signal: controller.signal });
    const rejected = assert.rejects(queued, /Retry-After/);
    t.after(async () => { controller.abort(); held.release(); await first.catch(() => {}); await rejected.catch(() => {}); });
    try { await waitForEvent(ready, queued, "second request queued behind the held answer"); }
    finally { watching.mock.restore(); }
    fs.appendFileSync(file, "\n");
    const fault = logFault(t, file, kind);
    let learnedAt = 0;
    listen(t, origin => {
      if (origin === s.url) { learnedAt = Date.now(); fault.restore(); }
    });
    try {
      held.release();
      const response = await first;
      assert.equal(response.status, 429, "publication failure does not hide the site's actual answer");
      await deadline(rejected, "429 cancels the queued call");
      assert.ok(learnedAt > 0); assert.equal(fault.attempts, 1);
      fs.rmSync(file); // prove the wait survives purely in local memory
      assert.equal(cooldownLeft(s.url), 1);
      await assert.rejects(politeFetch(s.url + "/too-soon"), /Retry-After/);
      assert.equal(s.count("/too-soon"), 0); assert.equal(s.count("/queued"), 0);
      await pause(Math.max(0, learnedAt + 1000 - Date.now()));
      await politeFetch(s.url + "/after");
      const limited = arrivals.find(a => a.path === "/limited")!;
      const after = arrivals.find(a => a.path === "/after")!;
      assert.ok(after.at >= learnedAt + 1000, "the next real arrival waits the whole Retry-After");
      assert.ok(after.at - limited.at >= 1000);
    } finally {
      controller.abort(); held.release(); await first.catch(() => {}); await rejected.catch(() => {});
    }
  });
}
