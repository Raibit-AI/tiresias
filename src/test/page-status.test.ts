// SPDX-License-Identifier: Apache-2.0
// Real fetch/reader paths with in-memory responses: no sockets or real clock deadlines.
import assert from "node:assert/strict";
import fs from "node:fs";
import https from "node:https";
import type http from "node:http";
import { Readable, Writable } from "node:stream";
import { test, type TestContext } from "node:test";
import * as engine from "../engine.js";
import { earlyOutcome } from "../pipeline.js";
import { resetRulesCache } from "../rules.js";
import { safeFetch, type RawResponse } from "../safety.js";
import { cachePath, readJson, sha256, writeJson } from "../store.js";
import { PARSER_VERSION } from "../types.js";
import type { CacheEntry } from "../pagecache.js";
import { freshHome, logText, neverAsk } from "./helper.js";

const URL_ = "https://status.example/page";
const ARTICLE = "<html><head><title>Garden guide</title></head><body><h1>Garden guide</h1><p>Tomatoes need full sun and regular watering.</p></body></html>";
type Reply = { status: number; body?: string | Buffer; headers?: http.IncomingHttpHeaders };
function setup(t: TestContext, reply: Reply, extra: Record<string, Reply> = {}, pageUrl = URL_) {
  const home = freshHome(); neverAsk(home);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  resetRulesCache();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.UTC(2026, 10, 24, 12) });
  const hits: string[] = [];
  t.mock.method(https, "request", (opts: http.RequestOptions, callback: (r: http.IncomingMessage) => void) => {
    const url = `https://${opts.hostname}${opts.path}`;
    hits.push(url);
    const r = url === pageUrl ? reply : extra[url] ?? { status: 404 };
    const req = new Writable({ write(_chunk, _encoding, done) { done(); } });
    req.once("finish", () => queueMicrotask(() => {
      const res = Object.assign(Readable.from([Buffer.from(r.body ?? "")]), {
        statusCode: r.status, headers: { "content-type": "text/html", ...r.headers },
      });
      callback(res as http.IncomingMessage);
    }));
    return req;
  });
  return hits;
}

test("HTTP 203 reads the page and keeps its text and receipts inside untrusted_content", async t => {
  setup(t, { status: 203, body: ARTICLE });
  const reply = await engine.read(URL_, { section: 1 });
  assert.equal(reply.status, "ok");
  assert.match(JSON.stringify(reply.untrusted_content), /Tomatoes need full sun/);
  assert.match(JSON.stringify(reply.untrusted_content), /"receipts"/);
  assert.ok(!JSON.stringify({ ...reply, untrusted_content: null }).includes("Tomatoes"));
});

test("HTTP 203 files receive the same inspection and fingerprint as HTTP 200", async t => {
  const body = Buffer.from("MZ" + "x".repeat(200));
  setup(t, { status: 203, body, headers: { "content-type": "application/octet-stream", "content-disposition": "attachment; filename=program.exe" } });
  const reply = await engine.check(URL_);
  assert.equal(reply.status, "file_warning");
  assert.equal(reply.file_warning?.fingerprint, `sha256:${sha256(body)}`);
});

test("HTTP 203 applies the file cap to page candidates too", async t => {
  setup(t, { status: 203, body: ARTICLE });
  await assert.rejects(safeFetch(URL_, { files: { maxBytes: 32 } }), { code: "too_large" });
});

test("HTTP 203 still stops at header and body walls", async t => {
  await t.test("header", async t => {
    setup(t, { status: 203, body: ARTICLE, headers: { "cf-mitigated": "challenge" } });
    assert.equal((await engine.check(URL_)).status, "wall");
  });
  await t.test("body", async t => {
    setup(t, { status: 203, body: '<html><body><form><input type="password"></form></body></html>' });
    assert.equal((await engine.check(URL_)).status, "wall");
  });
});

test("HTTP 203 body walls also stop the doors tool", async t => {
  setup(t, { status: 203, body: '<html><body><form><input type="password"></form></body></html>' });
  assert.equal((await engine.doors(URL_)).status, "wall");
});

for (const status of [201, 202, 204, 205, 206, 207, 208, 226, 299, 300, 305, 306, 307]) {
  test(`HTTP ${status} is still an error when returned as the final page response`, async t => {
    setup(t, { status, body: ARTICLE });
    const reply = await engine.check(URL_);
    assert.equal(reply.status, "error");
    assert.equal(reply.message, `The site answered HTTP ${status}.`);
  });
}

test("HTTP 307 still follows Location through the existing policy checks to HTTP 203", async t => {
  const target = "https://target.example/article";
  const hits = setup(t, { status: 307, headers: { location: target } }, { [target]: { status: 203, body: ARTICLE } });
  assert.equal((await engine.check(URL_)).status, "ok");
  assert.deepEqual(hits, ["https://status.example/robots.txt", URL_, "https://target.example/robots.txt", target]);
});

test("HTTP 307 still refuses a target disallowed by robots.txt", async t => {
  const target = "https://target.example/article";
  const hits = setup(t, { status: 307, headers: { location: target } }, {
    "https://target.example/robots.txt": { status: 200, body: "User-agent: *\nDisallow: /article\n", headers: { "content-type": "text/plain" } },
    [target]: { status: 203, body: ARTICLE },
  });
  assert.equal((await engine.check(URL_)).status, "refused");
  assert.ok(!hits.includes(target));
});

test("HTTP 307 still refuses an HTTPS downgrade", async t => {
  const hits = setup(t, { status: 307, headers: { location: "http://target.example/article" } });
  assert.equal((await engine.check(URL_)).status, "refused");
  assert.deepEqual(hits, ["https://status.example/robots.txt", URL_]);
});

test("HTTP 203 does not bypass an existing Retry-After wait", async t => {
  const response: Reply = { status: 503, headers: { "retry-after": "60" } };
  const hits = setup(t, response);
  const first = await engine.check(URL_);
  assert.equal(first.status, "error");
  response.status = 203;
  response.body = ARTICLE;
  response.headers = {};
  const count = hits.length;
  assert.equal((await engine.check(URL_)).status, "refused");
  assert.equal(hits.length, count);
});

test("HTTP 304 still belongs to cache validation, not to the page-body status allowlist", () => {
  const res: RawResponse = { status: 304, body: "", headers: new Headers(), url: URL_, redirected: false, truncated: false };
  assert.equal(earlyOutcome(URL_, res)?.status, "error");
});

for (const cache of ["fresh", "revalidated", "refetched"] as const) {
  test(`plain reads always return the outline from a ${cache} unchanged copy, even after a question`, async t => {
    const url = `https://${cache}.example/page`;
    const response: Reply = { status: 200, body: ARTICLE, headers: { etag: '"v1"', ...(cache === "fresh" ? { "cache-control": "max-age=600" } : {}) } };
    const hits = setup(t, response, {}, url);
    const ctx = { agent: "claude-code" }; // separate agents can share this MCP client name
    const first = await engine.read(url, { question: "Tomatoes" }, ctx);
    assert.equal(first.status, "ok");
    assert.ok((first.untrusted_content?.passages as unknown[]).length);
    if (cache === "revalidated") { response.status = 304; response.body = ""; }
    for (const agent of ["claude-code", "codex", undefined]) {
      const before = hits.filter(u => u === url).length;
      const reply = await engine.read(url, {}, agent === undefined ? undefined : { agent });
      assert.equal(reply.status, "unchanged");
      assert.equal(reply.cache, cache);
      assert.equal(reply.fetched_at, first.fetched_at);
      assert.match(reply.message ?? "", /Unchanged since/);
      if (cache === "fresh") assert.match(reply.message ?? "", /Nothing was re-read/);
      else {
        assert.doesNotMatch(reply.message ?? "", /Nothing was re-read/);
        assert.match(reply.message ?? "", cache === "revalidated" ? /site confirmed.*cached copy/i : /fetched again.*identical/i);
      }
      assert.doesNotMatch(reply.message ?? "", /Ask for page 1/);
      assert.ok((reply.untrusted_content?.outline as unknown[]).length);
      assert.ok((reply.untrusted_content?.receipts as unknown[]).length);
      assert.equal(reply.untrusted_content?.page, 1);
      if (cache !== "refetched") {
        assert.equal(reply.untrusted_content?.cached_at, first.fetched_at);
        assert.equal(reply.untrusted_content?.cached_by, ctx.agent);
      }
      assert.equal(hits.filter(u => u === url).length - before, cache === "fresh" ? 0 : 1);
    }
    const explicit = await engine.read(url, { page: 1 }, ctx);
    const plain = await engine.read(url, {}, ctx);
    assert.deepEqual(plain.untrusted_content?.outline, explicit.untrusted_content?.outline);
    assert.deepEqual(plain.untrusted_content?.links, explicit.untrusted_content?.links);
  });
}

test("old fresh parses are rebuilt so links discarded by the old cap become reachable", async t => {
  const url = "https://old-links.example/page";
  const body = "<h1>Manual</h1>" + Array.from({ length: 160 }, (_, i) => `<a href="/guide/${i}">Guide ${i}</a>`).join(" ");
  const hits = setup(t, { status: 200, body, headers: { "cache-control": "max-age=600", etag: '"v1"' } }, {}, url);
  await engine.read(url);
  const entry = readJson<CacheEntry>(cachePath(url))!;
  entry.parser = PARSER_VERSION - 1;
  entry.parsed.links = entry.parsed.links.slice(0, 100);
  writeJson(cachePath(url), entry);
  const reply = await engine.read(url);
  assert.equal(reply.status, "unchanged");
  assert.equal(reply.cache, "refetched");
  assert.equal(hits.filter(u => u === url).length, 2);
  assert.equal((reply.untrusted_content?.links as unknown[]).length, 160);
  assert.equal(readJson<CacheEntry>(cachePath(url))?.parser, PARSER_VERSION);
});

for (const direct of [false, true]) {
  test(`llms.txt section addresses survive the ${direct ? "direct file" : "root discovery"} read pipeline`, async t => {
    const origin = `https://${direct ? "direct" : "discovered"}-llms.example`;
    const url = origin + (direct ? "/llms.txt" : "/");
    const directory: Reply = { status: 200, body: "# Docs\n\n## Guides\n\n- [Planting](https://docs.example/planting): Plant tomatoes.\n", headers: { "content-type": "text/plain" } };
    setup(t, direct ? directory : { status: 200, body: ARTICLE }, { [origin + "/llms.txt"]: directory }, url);
    const reply = await engine.read(url, { section: 2 });
    assert.equal(reply.status, "ok");
    assert.equal(reply.door_detail, direct ? "text" : "llms.txt");
    assert.match((reply.untrusted_content?.section as { text: string }).text, /Planting \[1\]: Plant tomatoes\. \(https:\/\/docs.example\/planting\)/);
  });
}

test("fresh: true truthfully reports an identical full fetch", async t => {
  const url = "https://forced.example/page";
  const hits = setup(t, { status: 200, body: ARTICLE, headers: { "cache-control": "max-age=600" } }, {}, url);
  await engine.read(url);
  const reply = await engine.read(url, { fresh: true });
  assert.equal(reply.status, "unchanged");
  assert.equal(reply.cache, "refetched");
  assert.equal(hits.filter(u => u === url).length, 2);
  assert.doesNotMatch(reply.message ?? "", /Nothing was re-read/);
  assert.match(reply.message ?? "", /fetched again.*identical/i);
});

test("receipts log still gives a clearly smaller question reply after an unchanged read", async t => {
  const url = "https://kiln.example/question";
  setup(t, { status: 200, body: `<html><head><title>Kiln Notes</title></head><body><h1>Kiln Notes</h1>
<p>A wood kiln takes two days to reach its top heat and three more to cool.</p>
<h2>Glazes</h2><p>Ash glaze runs green where the flame carries it across the shoulder of a pot.</p>
<h2>Firing</h2><p>Stoke every ten minutes through the night, and watch the cones through the spy hole.</p></body></html>` }, {}, url);
  const opts = { question: "ash glaze green" };
  const full = await engine.read(url, opts, { agent: "v12-field" });
  const lean = await engine.read(url, { ...opts, page: 1, receipts: "log" }, { agent: "v12-field" });
  assert.equal(full.status, "ok");
  assert.equal(lean.status, "unchanged");
  assert.equal(lean.receipts_in_log, true);
  const { receipts, ...rest } = full.untrusted_content!;
  assert.deepEqual(lean.untrusted_content, rest);
  assert.ok(JSON.stringify(lean).length < JSON.stringify(full).length * 0.75,
    `full=${JSON.stringify(full).length}, lean=${JSON.stringify(lean).length}: ${JSON.stringify(lean)}`);
  const rows = logText(process.env.TIRESIAS_HOME!, "receipts").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  const wanted = receipts as { quote: string; url: string; section: number | null }[];
  const facts = (r: { quote: string; url: string; section: number | null }) => ({ quote: r.quote, url: r.url, section: r.section });
  assert.equal(rows.length, wanted.length * 2);
  assert.deepEqual(rows.slice(-wanted.length).map(facts), wanted.map(facts));
});
