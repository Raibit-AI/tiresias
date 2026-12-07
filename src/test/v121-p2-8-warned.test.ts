// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, test, type TestContext } from "node:test";
import { extendNext, noteCompletion, reserve, SpacingError } from "../hosts.js";
import { sha256 } from "../store.js";
import { freshHome, neverAsk } from "./helper.js";

const homes: string[] = [];
let sequence = 0;
afterEach(() => {
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});
function setup(t: TestContext) {
  const origin = `https://p2-warned-${++sequence}.example`;
  const home = freshHome(); homes.push(home); neverAsk(home);
  const file = path.join(home, "hosts", sha256(origin).slice(0, 32));
  fs.mkdirSync(path.dirname(file), { mode: 0o700 });
  fs.writeFileSync(file, '{"v":1,"last":0,"next":0}', { mode: 0o600 });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const lines: string[] = [];
  t.mock.method(process.stderr, "write", ((line: string) => { lines.push(String(line)); return true; }) as typeof process.stderr.write);
  const rename = fs.renameSync;
  let failing = true, hits = 0;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (failing && String(to) === file) { hits++; throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); }
    rename(from, to);
  });
  return {
    origin, file, lines, get now() { return now; },
    advance(ms: number) { now += ms; },
    restore() { assert.ok(hits > 0, "publication fault was reached"); failing = false; },
    fail() { failing = true; },
  };
}
// Observe the warning map as the local failure test does, without a production test hook.
function warnedStateForTest(t: TestContext, origin: string) {
  let records: Map<string, unknown> | undefined;
  const set = Map.prototype.set;
  t.mock.method(Map.prototype, "set", function(this: Map<any, any>, key: any, value: any) {
    if (key === origin && (typeof value === "number" || value instanceof Set)) records = this;
    return set.call(this, key, value);
  });
  return () => { assert.ok(records, "warning state was stored"); return records; };
}

test("warned: 10000 distinct failed deadlines keep one number for one origin", t => {
  const s = setup(t), state = warnedStateForTest(t, s.origin);
  for (let i = 1; i <= 10_000; i++) {
    assert.deepEqual(noteCompletion(s.origin, s.now, s.now + i), { published: false });
    assert.equal(state().size, 1);
    assert.equal(state().get(s.origin), s.now + i);
  }
  assert.equal(s.lines.length, 10_000);
  s.restore(); s.advance(10_001); reserve(s.origin, 0, 0, true);
  assert.equal(state().size, 0);
});

test("warned: the same or smaller deadline warns once and a greater deadline warns next", t => {
  const s = setup(t);
  assert.equal(extendNext(s.origin, s.now + 100), false);
  assert.deepEqual(noteCompletion(s.origin, s.now, s.now + 100), { published: false });
  assert.equal(extendNext(s.origin, s.now + 50), false);
  assert.equal(s.lines.length, 1);
  assert.equal(extendNext(s.origin, s.now + 200), false);
  assert.equal(s.lines.length, 2);
  assert.ok(s.lines[1].includes(new Date(s.now + 200).toISOString()));
});

for (const publish of ["extendNext", "noteCompletion"] as const) {
  test(`warned: successful ${publish} can undo its increase without hiding a new failed deadline`, t => {
    const s = setup(t), state = warnedStateForTest(t, s.origin);
    assert.equal(extendNext(s.origin, s.now + 100), false);
    s.restore();
    if (publish === "extendNext") assert.equal(extendNext(s.origin, s.now + 900), true);
    else assert.equal(noteCompletion(s.origin, s.now, s.now + 900).published, true);
    assert.equal(state().get(s.origin), s.now + 100);
    s.fail();
    assert.deepEqual(noteCompletion(s.origin, s.now, s.now + 500), { published: false });
    assert.equal(s.lines.length, 2);
    assert.ok(s.lines[1].includes(new Date(s.now + 500).toISOString()));
    assert.deepEqual(noteCompletion(s.origin, s.now, s.now + 100), { published: false });
    assert.equal(s.lines.length, 2);
  });
}

test("warned: only a successful reservation after expiry clears warning state and a fresh failure warns again", t => {
  const s = setup(t), state = warnedStateForTest(t, s.origin);
  const until = s.now + 100;
  assert.equal(extendNext(s.origin, until), false);
  s.restore();
  assert.equal(extendNext(s.origin, until), true);
  assert.equal(reserve(s.origin, 0, 0, true), until);
  assert.equal(state().get(s.origin), until);
  s.advance(101); s.fail();
  assert.throws(() => reserve(s.origin, 0, 0, true), SpacingError);
  assert.equal(state().get(s.origin), until);
  s.restore(); reserve(s.origin, 0, 0, true);
  assert.equal(state().has(s.origin), false);
  s.fail(); assert.equal(noteCompletion(s.origin, s.now, until).published, false);
  assert.equal(s.lines.length, 2, "even a repeated deadline belongs to a fresh failure after cleanup");
  s.restore(); reserve(s.origin, 0, 0, true);
  s.advance(-200); s.fail();
  const earlier = s.now + 50;
  assert.equal(noteCompletion(s.origin, s.now, earlier).published, false);
  assert.equal(state().get(s.origin), earlier);
  assert.equal(s.lines.length, 3, "an earlier deadline after cleanup also needs a warning");
});
