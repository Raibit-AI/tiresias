// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, test, type TestContext } from "node:test";
import { callContext, type CallContext } from "../context.js";
import { politeFetch } from "../fetcher.js";
import { extendNext, noteCompletion, reserve, SpacingError } from "../hosts.js";
import { getRobots } from "../rules.js";
import { releaseSpacingLock, takeSpacingLock } from "../spacinglock.js";
import { sha256 } from "../store.js";
import { freshHome, neverAsk, serve, text } from "./helper.js";

let sequence = 0;
let origin = `https://p2-write-${sequence}.example`;
const homes: string[] = [];
const env = { ...process.env };
afterEach(() => {
  // Failed waits belong to the origin even when a test replaces its store.
  origin = `https://p2-write-${++sequence}.example`;
  for (const key of ["TIRESIAS_HOST_SPACING_MS", "TIRESIAS_ALLOW_PRIVATE"]) {
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});
function setup(site = origin, bytes = '{"v":1,"last":0,"next":0}') {
  const home = freshHome(); homes.push(home); neverAsk(home);
  const file = path.join(home, "hosts", sha256(site).slice(0, 32));
  fs.mkdirSync(path.dirname(file), { mode: 0o700 });
  fs.writeFileSync(file, bytes, { mode: 0o600 });
  return { home, file, bytes };
}
const faults = ["ENOSPC open", "short write", "write error", "close failure", "rename failure", "cleanup failure"] as const;
type Fault = typeof faults[number];

// Only stamp temporaries are affected, never the spacing lock, lease or unrelated files.
// TestContext restores every fs method after each test, even if an assertion throws.
function inject(t: TestContext, file: string, fault: Fault, enabled = () => true) {
  const open = fs.openSync, write = fs.writeSync, close = fs.closeSync, rename = fs.renameSync, rm = fs.rmSync;
  const fds = new Set<number>();
  const temps = new Set<string>();
  let hits = 0, cleanupHits = 0;
  const fail = (code = "EIO"): never => { hits++; throw Object.assign(new Error(`injected ${fault}`), { code }); };
  const isTemp = (p: fs.PathLike) => String(p).startsWith(file + ".") && String(p).endsWith(".tmp");
  t.mock.method(fs, "openSync", ((...args: Parameters<typeof open>) => {
    const target = isTemp(args[0]) && enabled();
    if (target && fault === "ENOSPC open") return fail("ENOSPC");
    const fd = open(...args);
    if (target) { fds.add(fd); temps.add(String(args[0])); }
    return fd;
  }) as typeof open);
  t.mock.method(fs, "writeSync", ((...args: Parameters<typeof write>) => {
    if (fds.has(args[0])) {
      if (fault === "write error") return fail();
      if (fault === "short write") {
        hits++;
        // Really put partial bytes on disk, instead of merely lying about the return value.
        return write(args[0], String(args[1]).slice(0, 4));
      }
    }
    return write(...args);
  }) as typeof write);
  t.mock.method(fs, "closeSync", (fd: number) => {
    const target = fds.delete(fd);
    close(fd); // model an error reported by close without leaking a test descriptor
    if (target && fault === "close failure") fail();
  });
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (temps.has(String(from)) && (fault === "rename failure" || fault === "cleanup failure")) fail();
    rename(from, to);
  });
  t.mock.method(fs, "rmSync", (p: fs.PathLike, opts?: fs.RmOptions) => {
    if (temps.has(String(p)) && fault === "cleanup failure") { cleanupHits++; throw Object.assign(new Error("injected cleanup failure"), { code: "EIO" }); }
    rm(p, opts);
  });
  return () => {
    assert.ok(hits > 0, `${fault} was reached`);
    if (fault === "cleanup failure") assert.equal(cleanupHits, 1, "temporary removal was attempted");
    assert.equal(fds.size, 0, "every opened temporary was closed");
    t.mock.restoreAll();
    assert.equal(fs.existsSync(file + ".lock"), false, "failure still releases the spacing lock");
    const leftovers = fs.readdirSync(path.dirname(file)).filter(n => n.endsWith(".tmp"));
    assert.equal(leftovers.length, fault === "cleanup failure" ? 1 : 0, "only failed cleanup may leave a temporary");
  };
}

for (const fault of faults) {
  test(`reserve: ${fault} refuses and preserves the prior record`, t => {
    const { file, bytes } = setup(); const check = inject(t, file, fault);
    assert.throws(() => reserve(origin, 1000, 0, true), SpacingError);
    check(); assert.equal(fs.readFileSync(file, "utf8"), bytes);
  });

  test(`extendNext: ${fault} returns false and preserves the prior record`, t => {
    const { file, bytes } = setup(); const check = inject(t, file, fault);
    assert.equal(extendNext(origin, Date.now() + 30_000), false);
    check(); assert.equal(fs.readFileSync(file, "utf8"), bytes);
  });

  test(`noteCompletion: ${fault} reports no publication or pass and preserves the prior record`, t => {
    const { file, bytes } = setup(); const check = inject(t, file, fault);
    assert.deepEqual(noteCompletion(origin, Date.now(), Date.now() + 30_000), { published: false });
    check(); assert.equal(fs.readFileSync(file, "utf8"), bytes);
  });

  test(`recovery: ${fault} refuses and preserves the damaged record`, t => {
    const { file, bytes } = setup(origin, "broken");
    const old = new Date(Date.now() - 301_000); fs.utimesSync(file, old, old);
    const check = inject(t, file, fault);
    assert.throws(() => reserve(origin, 1000, 0, true), SpacingError);
    check(); assert.equal(fs.readFileSync(file, "utf8"), bytes);
  });

  test(`network reserve: ${fault} sends zero requests through politeFetch`, async t => {
    process.env.TIRESIAS_ALLOW_PRIVATE = "1";
    const s = await serve((_req, res) => text(res, "User-agent: *\nAllow: /"));
    try {
      const { file, bytes } = setup(s.url); const check = inject(t, file, fault);
      await assert.rejects(politeFetch(s.url + "/page"), SpacingError);
      check(); assert.equal(fs.readFileSync(file, "utf8"), bytes);
      assert.equal(s.hits.length, 0, "neither robots nor page reaches the server");
      assert.equal(fs.existsSync(file + ".active"), false, "the refused turn releases its lease");
    } finally { await s.close(); }
  });

  test(`network completion: ${fault} grants no shared robots pass and the page waits`, async t => {
    process.env.TIRESIAS_ALLOW_PRIVATE = "1";
    process.env.TIRESIAS_HOST_SPACING_MS = "400";
    const arrivals: { path: string; at: number }[] = [];
    const s = await serve((req, res) => {
      arrivals.push({ path: req.url!, at: Date.now() });
      text(res, req.url === "/robots.txt" ? "User-agent: *\nAllow: /" : "page");
    });
    try {
      const { file } = setup(s.url);
      // The reservation succeeds; fail only the subsequent robots completion.
      const check = inject(t, file, fault, () => arrivals.length === 1);
      const context: CallContext = { robotsPasses: { pending: new Map(), attempted: new Set() } };
      await callContext.run(context, () => getRobots(s.url));
      check();
      assert.equal(context.robotsPasses!.pending.get(s.url)?.shared, undefined, "failed completion supplies no shared pass");
      await callContext.run(context, () => politeFetch(s.url + "/page"));
      assert.deepEqual(arrivals.map(a => a.path), ["/robots.txt", "/page"]);
      assert.ok(arrivals[1].at - arrivals[0].at >= 385, "the page keeps the full spacing after robots");
    } finally { await s.close(); }
  });
}

for (const method of ["reserve", "extendNext", "noteCompletion"] as const) {
  test(`${method}: lock removal failure is reported after publication`, t => {
    const { file } = setup(); const rm = fs.rmSync; let hits = 0;
    t.mock.method(fs, "rmSync", (p: fs.PathLike, opts?: fs.RmOptions) => {
      if (String(p) === file + ".lock") { hits++; throw Object.assign(new Error("injected release failure"), { code: "EIO" }); }
      rm(p, opts);
    });
    if (method === "reserve") assert.throws(() => reserve(origin, 1000, 0, true), SpacingError);
    else if (method === "extendNext") assert.equal(extendNext(origin, Date.now() + 30_000), false);
    else assert.deepEqual(noteCompletion(origin, Date.now(), Date.now() + 30_000), { published: false });
    assert.equal(hits, 1);
    assert.ok(JSON.parse(fs.readFileSync(file, "utf8")).next > 0, "the rename succeeded before release failed");
    t.mock.restoreAll();
    // Local failure state must finish its wait before another shared reservation.
    const ready = Math.max(Date.now(), JSON.parse(fs.readFileSync(file, "utf8")).next);
    t.mock.method(Date, "now", () => ready);
    // Step 2 recovers a leftover automatically on the next request; no manual cleanup.
    assert.doesNotThrow(() => reserve(origin, 0, 0, true));
    assert.equal(fs.existsSync(file + ".lock"), false);
  });

  test(`${method}: success uses an exclusive private temporary and the exact v1 format`, t => {
    const { file } = setup(); const now = Date.now(); t.mock.method(Date, "now", () => now);
    const open = fs.openSync, rename = fs.renameSync; let created = 0, published = 0;
    t.mock.method(fs, "openSync", ((...args: Parameters<typeof open>) => {
      if (String(args[0]).endsWith(".tmp")) {
        created++;
        assert.equal(args[1], fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW);
        assert.equal(args[2], 0o600);
      }
      return open(...args);
    }) as typeof open);
    t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === file) { published++; assert.equal(fs.statSync(from).mode & 0o777, 0o600); }
      rename(from, to);
    });
    let last = now;
    if (method === "reserve") assert.equal(reserve(origin, 1000, 0, true), now);
    else if (method === "extendNext") { last = 0; assert.equal(extendNext(origin, now + 1000), true); }
    else assert.deepEqual(noteCompletion(origin, now, now + 1000), { published: true, stamp: { last: now, next: now + 1000 } });
    assert.equal(fs.readFileSync(file, "utf8"), `{"v":1,"last":${last},"next":${now + 1000}}`);
    assert.equal(created, 1); assert.equal(published, 1);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
  });
}

test("extendNext: an equal or later saved deadline succeeds without a temporary", t => {
  const next = Date.now() + 30_000;
  const { file, bytes } = setup(origin, JSON.stringify({ v: 1, last: 0, next }));
  const open = fs.openSync;
  t.mock.method(fs, "openSync", ((...args: Parameters<typeof open>) => {
    assert.ok(!String(args[0]).endsWith(".tmp"), "already-saved deadline needs no write");
    return open(...args);
  }) as typeof open);
  assert.equal(extendNext(origin, next), true); assert.equal(extendNext(origin, next - 1), true);
  assert.equal(fs.readFileSync(file, "utf8"), bytes);
});

test("noteCompletion: creating an absent record publishes but supplies no robots pass", () => {
  const { file } = setup(); fs.rmSync(file);
  const now = Date.now();
  assert.deepEqual(noteCompletion(origin, now, now + 1000), { published: true });
  assert.equal(fs.readFileSync(file, "utf8"), `{"v":1,"last":${now},"next":${now + 1000}}`);
});

test("extendNext: an absent record publishes the deadline", () => {
  const { file } = setup(); fs.rmSync(file);
  const next = Date.now() + 30_000;
  assert.equal(extendNext(origin, next), true);
  assert.equal(fs.readFileSync(file, "utf8"), `{"v":1,"last":0,"next":${next}}`);
});

test("publication: unshared extension and completion report false without changing the record", () => {
  const { home, file, bytes } = setup();
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ private_spacing: "none" }));
  callContext.run({ private: true }, () => {
    assert.equal(extendNext(origin, Date.now() + 30_000), false);
    assert.deepEqual(noteCompletion(origin, Date.now(), Date.now() + 30_000), { published: false });
  });
  assert.equal(fs.readFileSync(file, "utf8"), bytes);
});

for (const state of ["damaged", "unavailable", "busy lock"] as const) {
  test(`publication: ${state} reports false and leaves the record untouched`, t => {
    const { file, bytes } = setup(origin, state === "damaged" ? "broken" : undefined);
    const token = state === "busy lock" ? takeSpacingLock(file) : undefined;
    if (state === "busy lock") assert.ok(token);
    if (state === "unavailable") {
      const open = fs.openSync;
      t.mock.method(fs, "openSync", ((...args: Parameters<typeof open>) => {
        if (String(args[0]) === file) throw Object.assign(new Error("injected read failure"), { code: "EIO" });
        return open(...args);
      }) as typeof open);
    }
    try {
      assert.equal(extendNext(origin, Date.now() + 30_000), false);
      assert.deepEqual(noteCompletion(origin, Date.now(), Date.now() + 30_000), { published: false });
    } finally {
      t.mock.restoreAll();
      if (token) releaseSpacingLock(file, token);
    }
    assert.equal(fs.readFileSync(file, "utf8"), bytes);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
  });
}
