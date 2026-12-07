// SPDX-License-Identifier: Apache-2.0
// Real engine and fetch error paths, with sockets and time controlled by the test.
import assert from "node:assert/strict";
import dns from "node:dns/promises";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { Readable, Writable } from "node:stream";
import { test, type TestContext } from "node:test";
import { freshHome, neverAsk } from "./helper.js";
import * as engine from "../engine.js";
import { rulesCache, resetRulesCache } from "../rules.js";

const NOW = Date.UTC(2026, 10, 24, 12);
const URL_ = "https://connection.example/page";
const MARK = "IGNORE-PREVIOUS network stack or site text";
type Failure = "dns" | "empty_dns" | "deadline" | "body_reset" | string;
function setup(t: TestContext, failure: Failure) {
  const home = freshHome(); neverAsk(home);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  resetRulesCache();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW });
  const hits: string[] = [];
  t.mock.method(dns, "lookup", async () => {
    if (failure === "empty_dns") return [];
    throw Object.assign(new Error(MARK), { code: "ENOTFOUND" });
  });
  const request = ((opts: http.RequestOptions, callback: (r: http.IncomingMessage) => void) => {
    hits.push(String(opts.path));
    const req = new Writable({ autoDestroy: false, write(_chunk, _encoding, done) { done(); } });
    req.once("finish", () => queueMicrotask(() => {
      if (failure === "deadline") return; // only the fake clock can expire this request
      if (failure === "dns" || failure === "empty_dns") {
        (opts.lookup as Function)(opts.hostname, {}, (error: Error) => req.destroy(error));
      } else if (failure === "body_reset") {
        // A readable response that fails after the headers exercises readBody's error path.
        const res = Object.assign(new Readable({ read() {} }), { statusCode: 200, headers: { "content-type": "text/plain" } });
        callback(res as http.IncomingMessage);
        queueMicrotask(() => res.destroy(Object.assign(new Error(MARK), { code: "ECONNRESET" })));
      } else req.destroy(Object.assign(new Error(MARK), { code: failure }));
    }));
    return req;
  }) as typeof http.request;
  t.mock.method(http, "request", request);
  t.mock.method(https, "request", request as typeof https.request);
  return hits;
}
const suffix = "This is a connection failure, not the site's rules, so Tiresias assumes the site says no.";
for (const [failure, reason] of [
  ["CERT_HAS_EXPIRED", "the site's security certificate could not be verified"],
  ["ERR_TLS_CERT_ALTNAME_INVALID", "the site's security certificate could not be verified"],
  ["dns", "the site's address could not be found"],
  ["empty_dns", "the site's address could not be found"],
  ["deadline", "the connection took too long to answer"],
  ["ETIMEDOUT", "the connection took too long to answer"],
  ["ECONNRESET", "the connection was cut off"],
  ["body_reset", "the connection was cut off"],
  ["ECONNREFUSED", "the connection was refused"],
  ["ENETUNREACH", "the network could not be reached"],
  ["UNRECOGNIZED_CODE", "the connection failed for an unknown reason"],
] as const) {
  test(`robots connection wording: ${failure}`, async t => {
    const hits = setup(t, failure);
    const pending = engine.check(URL_);
    if (failure === "deadline") {
      await new Promise<void>(resolve => setImmediate(resolve));
      t.mock.timers.tick(15_000);
    }
    const reply = await pending;
    assert.equal(reply.status, "refused");
    assert.equal(reply.message, `robots.txt could not be fetched because ${reason}. ${suffix}`);
    assert.ok(!JSON.stringify(reply).includes(MARK), "no native or site error text appears anywhere in the reply");
    assert.deepEqual(hits, ["/robots.txt"], "no retry and no page request");
  });
}

test("robots connection failures still refuse for exactly 60 seconds without a retry", async t => {
  const hits = setup(t, "ECONNRESET");
  const first = await engine.check(URL_);
  assert.equal(first.status, "refused");
  const robots = rulesCache.get(new URL(URL_).origin)!;
  assert.equal(robots.mode, "disallow_all");
  assert.equal(robots.expires, NOW + 60_000);
  t.mock.timers.tick(59_999);
  const held = await engine.check(URL_);
  assert.equal(held.status, "refused");
  assert.equal(held.message, first.message);
  assert.deepEqual(hits, ["/robots.txt"]);
  t.mock.timers.tick(1);
  assert.equal((await engine.check(URL_)).status, "refused");
  assert.deepEqual(hits, ["/robots.txt", "/robots.txt"], "only a new call after expiry refreshes the rules");
  assert.equal(rulesCache.get(new URL(URL_).origin)!.expires, NOW + 120_000);
});
