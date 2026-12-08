// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import { BUDGET, SECTION_OUTER_BYTES, env } from "../envelope.js";
import { CRAWL_DELAY_TEXT } from "../fetcher.js";
import { extendNext, noteCompletion, reserve } from "../hosts.js";
import type { CacheEntry } from "../pagecache.js";
import { buildContent, finishPage, parsePage } from "../pipeline.js";
import { noteDelay, throttle } from "../queue.js";
import { cachePath, sha256, writeJson } from "../store.js";
import { MemoryTabs, noteRead, tabAction } from "../tabs.js";
import { PARSER_VERSION, jsonBytes, type Envelope, type ParsedPage } from "../types.js";
import { freshHome, neverAsk, serve, text } from "./helper.js";

const MAX_DATE_MS = 8_640_000_000_000_000;
const originalEnv = { ...process.env };
const homes: string[] = [];
let sequence = 0;
afterEach(() => {
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
  for (const key of new Set([...Object.keys(process.env), ...Object.keys(originalEnv)])) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
});
function home() {
  const dir = freshHome(); homes.push(dir); neverAsk(dir);
  return dir;
}
function spacing(origin = `https://cr-b1-${++sequence}.example`) {
  const dir = home();
  const file = path.join(dir, "hosts", sha256(origin).slice(0, 32));
  fs.mkdirSync(path.dirname(file), { mode: 0o700 });
  fs.writeFileSync(file, '{"v":1,"last":0,"next":0}', { mode: 0o600 });
  return { origin, file };
}
function validWait(origin: string, file: string) {
  const stamp = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(stamp.next, MAX_DATE_MS);
  assert.ok(Number.isFinite(stamp.last) && Math.abs(stamp.last) <= MAX_DATE_MS);
  assert.ok(stamp.last <= Date.now() + 1000);
  assert.ok(stamp.next - fs.statSync(file).mtimeMs <= MAX_DATE_MS);
  assert.equal(reserve(origin, 0, 0, true), MAX_DATE_MS, "the spacing reader accepts the published record");
}

test("CR7: store creation with .. returns within a child-process timeout", () => {
  const dir = home();
  const base = path.join(dir, "base");
  fs.mkdirSync(base, { mode: 0o700 });
  const target = base + "/extra/../store";
  const script = `import { ensureRoot, syncDirectory } from ${JSON.stringify(new URL("../store.js", import.meta.url).href)};
    import path from 'node:path';
    const root = ensureRoot(); syncDirectory(path.resolve(root)); console.log('returned');`;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, TIRESIAS_HOME: target }, timeout: 2000, encoding: "utf8",
  });
  assert.equal(child.error, undefined, "store creation must not time out");
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), "returned");
  assert.ok(fs.statSync(path.join(base, "store")).isDirectory());
});

test("CR7: ordinary nested creation syncs exactly the original ancestry", () => {
  const dir = home();
  const target = path.join(dir, "one", "two", "store");
  const script = `import fs from 'node:fs';
    import { ensureRoot, syncDirectory } from ${JSON.stringify(new URL("../store.js", import.meta.url).href)};
    const open = fs.openSync, paths = new Map(), synced = [];
    fs.openSync = (...args) => { const fd = open(...args); paths.set(fd, args[0]); return fd; };
    fs.fsyncSync = fd => { synced.push(paths.get(fd)); };
    ensureRoot(); syncDirectory(process.env.TIRESIAS_HOME); console.log(JSON.stringify(synced));`;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, TIRESIAS_HOME: target }, timeout: 2000, encoding: "utf8",
  });
  assert.equal(child.error, undefined);
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), [target, path.dirname(target), path.join(dir, "one"), dir]
    .map((p, i) => i ? fs.realpathSync.native(p) : p));
});

for (const value of [1e300, Infinity]) {
  test(`CR15: extendNext clamps ${value} to a valid shared deadline`, () => {
    const { origin, file } = spacing();
    assert.equal(extendNext(origin, value), true);
    validWait(origin, file);
  });

  test(`CR15: noteDelay and a held completion keep ${value} finite in memory and on disk`, async t => {
    const { origin, file } = spacing();
    const release = await throttle(origin, 0.001, new AbortController().signal, origin + "/page", true);
    const values: number[] = [];
    const set = Map.prototype.set;
    t.mock.method(Map.prototype, "set", function(this: Map<unknown, unknown>, key: unknown, value: unknown) {
      if (key === origin && typeof value === "number") values.push(value);
      return set.call(this, key, value);
    });
    try { assert.doesNotThrow(() => noteDelay(origin, value)); }
    finally { release(); }
    assert.ok(values.length >= 3, "both delay and deadline maps were observed");
    assert.ok(values.every(n => Number.isFinite(n) && n <= MAX_DATE_MS));
    validWait(origin, file);
  });
}

for (const value of [1e300, Infinity, NaN]) {
  test(`CR15: publicationWarning describes an unformattable deadline (${value})`, t => {
    const { origin, file } = spacing();
    const rename = fs.renameSync;
    t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === file) throw Object.assign(new Error("raw library error must stay private"), { code: "ENOSPC" });
      rename(from, to);
    });
    const warnings: string[] = [];
    t.mock.method(process.stderr, "write", ((line: string) => { warnings.push(String(line)); return true; }) as typeof process.stderr.write);
    assert.doesNotThrow(() => assert.equal(noteCompletion(origin, Date.now(), value).published, false));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /an unrepresentable time far in the future/);
    assert.doesNotMatch(warnings[0], /raw library error/);
  });
}

for (const value of ["1e300", "1e400"]) {
  test(`network: CR15: Crawl-delay ${value} gives the normal refusal and leaves valid spacing`, async () => {
    home(); process.env.TIRESIAS_ALLOW_PRIVATE = "1";
    const server = await serve((req, res) => req.url === "/robots.txt"
      ? text(res, `User-agent: *\nCrawl-delay: ${value}\n`) : text(res, "page"));
    try {
      const { read } = await import("../engine.js");
      const first = await read(server.url + "/page");
      assert.equal(first.status, "refused");
      assert.equal(first.message, CRAWL_DELAY_TEXT);
      validWait(server.url, path.join(process.env.TIRESIAS_HOME!, "hosts", sha256(server.url).slice(0, 32)));
      const later = await read(server.url + "/page");
      assert.equal(later.status, "refused");
      assert.equal(later.message, CRAWL_DELAY_TEXT);
      assert.doesNotMatch(JSON.stringify(later), /damaged|RangeError/);
      assert.equal(server.count("/page"), 0);
    } finally { await server.close(); }
  });
}

const url = "https://cr-b1-section.example/page";
const at = "2026-12-01T12:00:00.000Z";
const entryOf = (parsed: ParsedPage): CacheEntry => ({
  url, source_url: url, final_url: url, fetched_at: at, checked_at: at, hash: "hash",
  door: "none", door_detail: "html", content_type: "text/html", parsed,
});
const section = (reply: Envelope) => reply.untrusted_content!.section as { text: string; page: number; pages: number };
const reply = (entry: CacheEntry, page: number) => finishPage("read", url, entry, false, null,
  { section: 1, page }, null, at, () => {}, {}, { fresh: false }, true);

for (const large of [true, false]) test(`CR20: tab section honours ${large ? "large" : "small"} diagnostics`, async () => {
  home();
  const diagnostic = "[INST]" + "\u0001".repeat(95) + "\u200b".repeat(30);
  const body = "<h1>Guide</h1>" + (large ? Array.from({ length: 30 }, (_, i) =>
    `<div hidden>${i}${diagnostic}</div><!-- ${i}${diagnostic} -->`).join("") : "<!-- [INST] -->") + `<p>${"x".repeat(3000)}</p>`;
  const { parsed } = await parsePage("html", body, undefined, url);
  const entry = { ...entryOf(parsed), parser: PARSER_VERSION };
  writeJson(cachePath(url), entry);
  const tabs = new MemoryTabs(), state = tabs.load();
  const tab = noteRead(state, { url, fetched_at: at })!; tabs.save(state);
  const out = await tabAction(tabs, { action: "open", number: tab.n }, { section: 1 });
  assert.equal(out.status, "ok");
  assert.deepEqual(out.flags, [...new Set(parsed.flags.map(f => f.type))]);
  assert.deepEqual(out.flags_dropped, parsed.flags_dropped);
  assert.equal(out.counts?.flags, parsed.flags.length);
  assert.ok(jsonBytes(out) <= BUDGET.hardLimit - SECTION_OUTER_BYTES);
  if (large) {
    assert.equal(out.untrusted_content!.flag_details, undefined);
    assert.deepEqual(out.untrusted_content!.dropped_for_size, ["flag_details"]);
  } else {
    assert.deepEqual(out.untrusted_content!.flag_details, parsed.flags);
    assert.equal(out.untrusted_content!.dropped_for_size, undefined);
    const previous = env("", "ok", { door: entry.door, door_detail: entry.door_detail, fetched_at: at,
      flags: parsed.flags, flags_dropped: parsed.flags_dropped, message: out.message,
      uc: out.untrusted_content!, receipts: (await buildContent(entry, { section: 1 })).receipts });
    assert.equal(JSON.stringify({ ...out, tab: undefined }), JSON.stringify({ ...previous, language: out.language }));
  }
});

for (const length of [3000, 12_000]) test(`CR20: large diagnostics are omitted before pagination and emission (${length} characters)`, async () => {
  home();
  const diagnostic = "[INST]" + "\u0001".repeat(95) + "\u200b".repeat(30);
  const body = "<h1>Guide</h1>" + Array.from({ length: 30 }, (_, i) =>
    `<div hidden>${i}${diagnostic}</div><!-- ${i}${diagnostic} -->`).join("") + `<p>${"x".repeat(length)}</p>`;
  const { parsed } = await parsePage("html", body, undefined, url);
  assert.ok(jsonBytes(parsed.flags) > BUDGET.hardLimit - SECTION_OUTER_BYTES, "the fixture exceeds the section diagnostic budget");
  const before = JSON.stringify(parsed);
  const entry = entryOf(parsed);
  const first = await reply(entry, 1);
  const pages = section(first).pages;
  assert.ok(pages <= 3, `a paragraph must take few pages, got ${pages}`);
  let combined = "";
  for (let page = 1; page <= pages; page++) {
    const out = page === 1 ? first : await reply(entry, page);
    assert.ok(jsonBytes(out) <= BUDGET.hardLimit - SECTION_OUTER_BYTES);
    assert.deepEqual(out.flags, [...new Set(parsed.flags.map(f => f.type))]);
    assert.ok(out.flags.includes("hidden_text") && out.flags.includes("html_comment"));
    assert.deepEqual(out.flags_dropped, parsed.flags_dropped);
    assert.equal(out.counts?.flags, parsed.flags.length);
    assert.equal(out.untrusted_content!.flag_details, undefined);
    assert.ok((out.untrusted_content!.dropped_for_size as string[]).includes("flag_details"));
    combined += section(out).text;
  }
  assert.equal(combined.replaceAll("\n\n", ""), "x".repeat(length));
  assert.equal(JSON.stringify(parsed), before, "pagination must not mutate cached diagnostics");
});

test("CR20: small diagnostics keep the previous section bytes and page boundaries", async () => {
  home();
  const paragraphs = Array.from({ length: 5 }, (_, i) => String.fromCharCode(97 + i).repeat(3000));
  const { parsed } = await parsePage("html", "<h1>Guide</h1><!-- [INST] -->" + paragraphs.map(p => `<p>${p}</p>`).join(""), undefined, url);
  const entry = entryOf(parsed);
  const rc = (quote: string, section: number | null) => ({ quote, url, section, fetched_at: at });
  for (const page of [1, 2, 3]) {
    const texts = paragraphs.slice((page - 1) * 3, page * 3);
    const c = await buildContent(entry, { section: 1, page });
    const uc = {
      ...(page === 1 ? { final_url: url, title: parsed.title, text_omitted: parsed.text_omitted,
        text_omitted_at_least: parsed.text_omitted_at_least, pdf_pages: parsed.pdf_pages, pdf_pages_omitted: parsed.pdf_pages_omitted } : { final_url: url }),
      section: { n: 1, heading: "Guide", text: texts.join("\n\n"), page, pages: 2 },
    };
    const receipts = [...(page === 1 ? [rc("Guide", null)] : []), rc("Guide", 1), ...texts.map(p => rc(p, 1))];
    const common = { door: entry.door, door_detail: entry.door_detail, fetched_at: at, flags: parsed.flags, flags_dropped: parsed.flags_dropped };
    assert.equal(JSON.stringify(env(url, "ok", { ...common, uc: c.uc, receipts: c.receipts })),
      JSON.stringify(env(url, "ok", { ...common, uc, receipts })), "the pre-fix envelope is byte-for-byte unchanged");
    const out = await reply(entry, page);
    assert.deepEqual(out.untrusted_content!.flag_details, parsed.flags);
    assert.equal(out.untrusted_content!.dropped_for_size, undefined);
    assert.deepEqual(section(out), uc.section);
  }
});
