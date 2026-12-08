// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import fs from "node:fs";
import { test, type TestContext } from "node:test";
import { openAppend, NOFOLLOW, NONBLOCK } from "../store.js";

const file = "/mock-store/history/day.jsonl";
const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND | NOFOLLOW | NONBLOCK;
const create = [file, flags | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600];
const existing = [file, flags];
const error = (code: string) => Object.assign(new Error(code), { code });

function opens(t: TestContext, results: (number | Error)[]) {
  const calls: unknown[][] = [];
  t.mock.method(fs, "openSync", (...args: unknown[]) => {
    calls.push(args);
    assert.ok(calls.length <= results.length, "no opens beyond the retry bound");
    const result = results[calls.length - 1];
    if (result instanceof Error) throw result;
    return result;
  });
  return calls;
}

test("openAppend retries one removal and identifies the new file for directory sync", t => {
  const calls = opens(t, [error("EEXIST"), error("ENOENT"), 42]);
  assert.deepEqual(openAppend(file), { fd: 42, created: true });
  assert.deepEqual(calls, [create, existing, create]);
});

test("openAppend stops after three removal races and throws the last ENOENT unchanged", t => {
  const missing = error("ENOENT");
  const calls = opens(t, [error("EEXIST"), error("ENOENT"), error("EEXIST"), error("ENOENT"), error("EEXIST"), missing]);
  assert.throws(() => openAppend(file), e => e === missing);
  assert.deepEqual(calls, [create, existing, create, existing, create, existing]);
});

for (const code of ["EACCES", "ELOOP", "ENXIO", "EIO", "EEXIST"]) test(`openAppend throws ${code} from the second open at once`, t => {
  const failure = error(code);
  const calls = opens(t, [error("EEXIST"), failure]);
  assert.throws(() => openAppend(file), e => e === failure);
  assert.deepEqual(calls, [create, existing]);
});

test("openAppend throws ENOENT from the exclusive create at once", t => {
  const failure = error("ENOENT");
  const calls = opens(t, [failure]);
  assert.throws(() => openAppend(file), e => e === failure);
  assert.deepEqual(calls, [create]);
});

test("openAppend keeps created false when another process recreates the file on retry", t => {
  const calls = opens(t, [error("EEXIST"), error("ENOENT"), error("EEXIST"), 42]);
  assert.deepEqual(openAppend(file), { fd: 42, created: false });
  assert.deepEqual(calls, [create, existing, create, existing]);
});

test("openAppend opens an ordinary existing file with the original calls", t => {
  const calls = opens(t, [error("EEXIST"), 42]);
  assert.deepEqual(openAppend(file), { fd: 42, created: false });
  assert.deepEqual(calls, [create, existing]);
});

test("openAppend opens an ordinary new file with the original call", t => {
  const calls = opens(t, [42]);
  assert.deepEqual(openAppend(file), { fd: 42, created: true });
  assert.deepEqual(calls, [create]);
});
