// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, test, type TestContext } from "node:test";
import { callContext } from "../context.js";
import { acquireActive, extendNext, noteCompletion, readLeaseMeta, reserve, SpacingError } from "../hosts.js";
import { sha256 } from "../store.js";
import { freshHome, neverAsk } from "./helper.js";

let sequence = 0;
let origin = `https://p2-read-${sequence}.example`;
const RECOVERY_MS = 300_000;
const homes: string[] = [];
afterEach(() => {
  // Failed waits belong to the origin even when a test replaces its store.
  origin = `https://p2-read-${++sequence}.example`;
  delete process.env.TIRESIAS_LEASE_WAIT_MS;
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});
function setup(bytes = JSON.stringify({ v: 1, last: Date.now(), next: Date.now() + 30_000 })) {
  const h = freshHome();
  homes.push(h);
  neverAsk(h);
  const file = path.join(h, "hosts", sha256(origin).slice(0, 32));
  fs.mkdirSync(path.dirname(file), { mode: 0o700 });
  fs.writeFileSync(file, bytes, { mode: 0o600 });
  return { h, file, bytes };
}
function refusal(file: string, run = () => reserve(origin, 1000, 0, true)): string {
  let message = "";
  assert.throws(run, (e: unknown) => {
    assert.ok(e instanceof SpacingError);
    assert.ok(e.message.includes(file), e.message);
    assert.ok(e.message.includes(origin), e.message);
    message = e.message;
    return true;
  });
  return message;
}
// Inject at the actual fs boundary, only for this record/its descriptor. TestContext restores
// all patches after each test, including a test that throws before its explicit restoreAll().
function inject(t: TestContext, file: string, at: "open" | "fstat" | "read", code: string) {
  const open = fs.openSync, stat = fs.fstatSync, read = fs.readFileSync, close = fs.closeSync;
  const fds = new Set<number>();
  let hits = 0;
  const fail = () => { hits++; throw Object.assign(new Error(`injected ${code}`), { code }); };
  t.mock.method(fs, "openSync", ((...args: Parameters<typeof fs.openSync>) => {
    const reading = typeof args[1] === "number" && (args[1] & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) === 0;
    if (String(args[0]) === file && reading && at === "open") return fail();
    const fd = open(...args);
    if (String(args[0]) === file) fds.add(fd);
    return fd;
  }) as typeof fs.openSync);
  t.mock.method(fs, "closeSync", (fd: number) => {
    fds.delete(fd); // a later unrelated open may reuse this descriptor number
    close(fd);
  });
  t.mock.method(fs, "fstatSync", ((...args: Parameters<typeof fs.fstatSync>) => {
    if (fds.has(args[0]) && at === "fstat") return fail();
    return stat(...args);
  }) as typeof fs.fstatSync);
  t.mock.method(fs, "readFileSync", ((...args: Parameters<typeof fs.readFileSync>) => {
    if (typeof args[0] === "number" && fds.has(args[0]) && at === "read") return fail();
    return read(...args);
  }) as typeof fs.readFileSync);
  return () => assert.ok(hits > 0, `fault at ${at} was reached`);
}

for (const at of ["open", "fstat", "read"] as const) {
  for (const code of ["ENOENT", "EIO"]) {
    test(`read: ${code} at ${at} ${at === "open" && code === "ENOENT" ? "alone means absent" : "refuses and preserves bytes"}`, t => {
      const { file, bytes } = setup();
      const reached = inject(t, file, at, code);
      if (at === "open" && code === "ENOENT") {
        // Even if an earlier observation saw a file, only the open result decides absence.
        assert.ok(reserve(origin, 1000, 0, true) <= Date.now());
      } else {
        assert.match(refusal(file), /disk could not read/);
      }
      reached();
      t.mock.restoreAll();
      if (at === "open" && code === "ENOENT") assert.notEqual(fs.readFileSync(file, "utf8"), bytes);
      else assert.equal(fs.readFileSync(file, "utf8"), bytes);
    });
  }
}

for (const [name, bytes] of [
  ["malformed JSON", "{broken"],
  ["string last", '{"last":"123","next":123}'],
  ["string next", '{"last":123,"next":"123"}'],
  ["missing last", '{"next":123}'],
  ["missing next", '{"last":123}'],
  ["null fields", '{"last":null,"next":null}'],
  ["NaN content", '{"last":NaN,"next":0}'],
  ["Infinity-producing last", '{"last":1e999,"next":0}'],
  ["Infinity-producing next", '{"last":0,"next":1e999}'],
  ["oversized content", " ".repeat(257)],
  ["future last", JSON.stringify({ last: Date.now() + 60_000, next: Date.now() + 61_000 })],
  ["absurd far-future next", '{"last":0,"next":1e100}'],
] as const) {
  test(`read: ${name} is damaged and names the record and automatic recovery`, () => {
    const { file } = setup(bytes);
    const at = new Date(fs.statSync(file).mtimeMs + RECOVERY_MS).toISOString();
    const message = refusal(file);
    assert.match(message, /damaged/);
    assert.ok(message.includes(at));
    assert.match(message, /replace it by itself/);
    assert.match(message, /You do not need to do anything/);
    assert.equal(fs.readFileSync(file, "utf8"), bytes);
  });
}

test("read: a legitimate long deadline is returned without changing the record", () => {
  const next = Date.now() + 365 * 86_400_000;
  const { file, bytes } = setup(JSON.stringify({ last: Date.now(), next }));
  assert.equal(reserve(origin, 1000, 0, true), next);
  assert.equal(fs.readFileSync(file, "utf8"), bytes);
});

test("read: non-regular record refuses without overwriting", () => {
  const { file } = setup();
  fs.rmSync(file);
  fs.mkdirSync(file);
  assert.match(refusal(file), /damaged/);
  assert.ok(fs.statSync(file).isDirectory());
});

test("read: a linked record refuses without following or changing its target", () => {
  const { file, bytes } = setup();
  const target = file + ".target";
  fs.renameSync(file, target);
  fs.symlinkSync(target, file);
  assert.match(refusal(file), /damaged/);
  assert.ok(fs.lstatSync(file).isSymbolicLink());
  assert.equal(fs.readFileSync(target, "utf8"), bytes);
});

for (const method of ["extendNext", "noteCompletion"] as const) {
  for (const fault of ["EIO", "damaged"] as const) {
    test(`${method}: ${fault} leaves the record byte-identical`, t => {
      const { file, bytes } = setup(fault === "damaged" ? '{"last":"123","next":0}' : undefined);
      const reached = fault === "EIO" ? inject(t, file, "read", "EIO") : undefined;
      if (method === "extendNext") extendNext(origin, Date.now() + 60_000);
      else assert.deepEqual(noteCompletion(origin, Date.now(), Date.now() + 60_000), { published: false });
      reached?.();
      t.mock.restoreAll();
      assert.equal(fs.readFileSync(file, "utf8"), bytes);
    });
  }
}

for (const fault of ["EIO", "damaged"] as const) {
  test(`unshared: ${fault} refuses and leaves bytes unchanged`, t => {
    const { h, file, bytes } = setup(fault === "damaged" ? "broken" : undefined);
    fs.writeFileSync(path.join(h, "config.json"), JSON.stringify({ private_spacing: "none" }));
    const reached = fault === "EIO" ? inject(t, file, "open", "EIO") : undefined;
    callContext.run({ private: true }, () => refusal(file));
    reached?.();
    t.mock.restoreAll();
    assert.equal(fs.readFileSync(file, "utf8"), bytes);
  });
}

test("recovery: one second before five minutes, damage is refused and unchanged", t => {
  const now = Date.now();
  const { file, bytes } = setup("broken");
  const mtime = new Date(now - RECOVERY_MS + 1000);
  fs.utimesSync(file, mtime, mtime);
  // utimes can round by a fraction of a millisecond. Use the stored mtime for an exact boundary.
  const recoveryAt = fs.statSync(file).mtimeMs + RECOVERY_MS;
  t.mock.method(Date, "now", () => recoveryAt - 1000);
  const message = refusal(file);
  assert.ok(message.includes(new Date(recoveryAt).toISOString()));
  assert.equal(fs.readFileSync(file, "utf8"), bytes);
});

test("recovery: five-minute-old damage is replaced under the lock with a logged fresh record", t => {
  const { file } = setup("broken");
  const now = Date.now(), old = new Date(now - RECOVERY_MS - 1);
  fs.utimesSync(file, old, old);
  t.mock.method(Date, "now", () => now);
  const warnings: string[] = [];
  t.mock.method(process.stderr, "write", ((line: string) => { warnings.push(String(line)); return true; }) as typeof process.stderr.write);
  const rename = fs.renameSync;
  let publishes = 0;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to) === file) {
      publishes++;
      assert.ok(fs.existsSync(file + ".lock"), "replacement is locked");
      assert.equal(fs.readFileSync(file, "utf8"), "broken", "original survives until publication");
    }
    rename(from, to);
  });
  assert.equal(reserve(origin, 1000, 0, true), now);
  assert.equal(publishes, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { v: 1, last: now, next: now + 1000 });
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes(origin));
  assert.ok(warnings[0].includes(file));
  assert.match(warnings[0], /Warning:.*replaced.*damaged.*five minutes.*fresh spacing record/);
});

test("recovery: old unreadable records are never replaced", t => {
  const { file, bytes } = setup();
  const old = new Date(Date.now() - RECOVERY_MS - 1000);
  fs.utimesSync(file, old, old);
  const reached = inject(t, file, "open", "EIO");
  assert.match(refusal(file), /disk could not read/);
  reached();
  t.mock.restoreAll();
  assert.equal(fs.readFileSync(file, "utf8"), bytes);
});

test("recovery: unshared readers keep refusing old damage without replacing it", () => {
  const { h, file, bytes } = setup("broken");
  fs.writeFileSync(path.join(h, "config.json"), JSON.stringify({ private_spacing: "none" }));
  const old = new Date(Date.now() - RECOVERY_MS - 1000);
  fs.utimesSync(file, old, old);
  callContext.run({ private: true }, () => refusal(file));
  assert.equal(fs.readFileSync(file, "utf8"), bytes);
});

for (const at of ["open", "fstat", "read"] as const) {
  test(`lease: EIO at ${at} never removes an old lease`, async t => {
    const { file } = setup();
    const lease = file + ".active", bytes = "broken";
    fs.writeFileSync(lease, bytes);
    const old = new Date(Date.now() - RECOVERY_MS - 1000);
    fs.utimesSync(lease, old, old);
    process.env.TIRESIAS_LEASE_WAIT_MS = "0";
    const reached = inject(t, lease, at, "EIO");
    assert.equal(readLeaseMeta(lease), undefined, "unknown metadata supplies no removal token");
    await assert.rejects(acquireActive(origin, new AbortController().signal));
    reached();
    t.mock.restoreAll();
    assert.equal(fs.readFileSync(lease, "utf8"), bytes);
  });
}

test("lease: ENOENT during stale check retries creation without removing a replacement", async t => {
  const { file } = setup();
  const lease = file + ".active", bytes = JSON.stringify({ pid: process.pid, token: "replacement" });
  fs.writeFileSync(lease, "old");
  const open = fs.openSync, rm = fs.rmSync;
  let missing = false;
  t.mock.method(fs, "openSync", ((...args: Parameters<typeof fs.openSync>) => {
    if (String(args[0]) === lease && args[1] === (fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK) && !missing) {
      missing = true;
      // A vanishes, then C creates. B's ENOENT observation must not authorize deleting C.
      fs.writeFileSync(lease, bytes);
      throw Object.assign(new Error("gone"), { code: "ENOENT" });
    }
    return open(...args);
  }) as typeof fs.openSync);
  t.mock.method(fs, "rmSync", (p: fs.PathLike, opts?: fs.RmOptions) => {
    assert.notEqual(String(p), lease, "ENOENT does not authorize lease deletion");
    rm(p, opts);
  });
  process.env.TIRESIAS_LEASE_WAIT_MS = "0";
  await assert.rejects(acquireActive(origin, new AbortController().signal));
  assert.ok(missing);
  assert.equal(fs.readFileSync(lease, "utf8"), bytes);
});

for (const shape of ["directory", "link"] as const) {
  test(`recovery: an old ${shape} is replaced automatically and its contents or target are preserved`, t => {
    const { file, bytes } = setup();
    const target = file + ".target";
    fs.renameSync(file, target);
    if (shape === "directory") {
      fs.mkdirSync(file);
      fs.writeFileSync(path.join(file, "owner-data"), bytes);
    } else fs.symlinkSync(target, file);
    const old = new Date(Date.now() - RECOVERY_MS - 1000);
    if (shape === "directory") fs.utimesSync(file, old, old);
    else fs.lutimesSync(file, old, old);
    const warnings: string[] = [];
    t.mock.method(process.stderr, "write", ((line: string) => { warnings.push(String(line)); return true; }) as typeof process.stderr.write);
    assert.ok(reserve(origin, 1000, 0, true) <= Date.now());
    assert.ok(fs.lstatSync(file).isFile());
    assert.equal(fs.readFileSync(target, "utf8"), bytes);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes(file));
    if (shape === "directory") {
      const saved = fs.readdirSync(path.dirname(file)).find(n => n.endsWith(".damaged"));
      assert.ok(saved, "the old folder is kept");
      assert.equal(fs.readFileSync(path.join(path.dirname(file), saved, "owner-data"), "utf8"), bytes);
      assert.ok(warnings[0].includes(saved));
    }
  });
}

test("read: wrong ownership is unavailable and is never automatically replaced", t => {
  const { file, bytes } = setup();
  const old = new Date(Date.now() - RECOVERY_MS - 1000);
  fs.utimesSync(file, old, old);
  const open = fs.openSync, stat = fs.fstatSync;
  let stampFd: number | undefined;
  t.mock.method(fs, "openSync", ((...args: Parameters<typeof fs.openSync>) => {
    const fd = open(...args);
    if (String(args[0]) === file) stampFd = fd;
    return fd;
  }) as typeof fs.openSync);
  t.mock.method(fs, "fstatSync", ((...args: Parameters<typeof fs.fstatSync>) => {
    const st = stat(...args);
    if (args[0] === stampFd) st.uid = (process.getuid?.() ?? 0) + 1;
    return st;
  }) as typeof fs.fstatSync);
  assert.match(refusal(file), /disk could not read/);
  t.mock.restoreAll();
  assert.equal(fs.readFileSync(file, "utf8"), bytes);
});

test("lease: an unshared reader waits on unreadable lease state", async t => {
  const { h, file } = setup();
  fs.writeFileSync(path.join(h, "config.json"), JSON.stringify({ private_spacing: "none" }));
  const lease = file + ".active", bytes = "broken";
  fs.writeFileSync(lease, bytes);
  process.env.TIRESIAS_LEASE_WAIT_MS = "0";
  const reached = inject(t, lease, "open", "EIO");
  await callContext.run({ private: true }, () => assert.rejects(acquireActive(origin, new AbortController().signal)));
  reached();
  t.mock.restoreAll();
  assert.equal(fs.readFileSync(lease, "utf8"), bytes);
});
