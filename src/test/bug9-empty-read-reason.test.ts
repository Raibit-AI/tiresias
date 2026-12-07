// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import fs from "node:fs";
import { after, test } from "node:test";
import { Parser } from "htmlparser2";
import type { Opts } from "../envelope.js";
import type { CacheEntry } from "../pagecache.js";
import { finishPage, parsePage, SHELL_NOTE } from "../pipeline.js";
import { parseHtml } from "../reader.js";
import { looksLikeShell } from "../render.js";
import { INLINE_MAX } from "../sandbox.js";
import { cachePath, readJson, writeJson } from "../store.js";
import { freshHome, html, neverAsk, serve, text } from "./helper.js";

const home = freshHome();
neverAsk(home);
process.env.TIRESIAS_ALLOW_PRIVATE = "1";
process.env.TIRESIAS_RENDERING = "off";
const engine = await import("../engine.js");
const { localReply } = await import("../local.js");
after(async () => {
  (await import("../sandbox.js")).stopWorker();
  fs.rmSync(home, { recursive: true, force: true });
});

const SCRIPT_NOTE = "Little readable text was found. This page has scripts and may need JavaScript to show its content. Ask for rendering if the owner allows it, or try a question read or the listed doors or links.";
const LINKS_NOTE = "Little readable text was found alongside the listed links; this may be mostly navigation. Try a question read or the listed doors or links.";
const PDF_NOTE = "Little readable text was found. The content may be in the linked PDF file; try the listed PDF link.";
const FORMS_NOTE = "Little readable text was found alongside the listed forms. The content may require using a form; try a question read or the listed doors or links.";
const UNKNOWN_NOTE = "Little readable text was found; this read may have missed content. Try rendering if the owner allows it, a question read, or the listed doors or links.";
const menu = Array.from({ length: 25 }, (_, i) => `<a href="/menu/${i}">Menu item ${i}</a>`).join(" ");
const SCRIPT_APP = `<html><body><div>${menu}</div><script>void 0</script></body></html>`;
const FORM = '<form action="/search"><label>Query <input name="q"></label><button>Search</button></form>';
const SHELL = '<script>void 0</script><a href="/home">Home</a>';
const PARAGRAPH = "The community garden opens each morning so neighbors can tend their vegetables and share tools. Volunteers water the beds during dry weather, collect leaves for compost, and teach new gardeners how to prepare the soil. The gate closes at sunset, after everyone has put the tools away in the garden shed.";
const SHORT_PAGE = `<h1>Garden hours</h1><p>${PARAGRAPH.slice(0, 300)}</p>`;
const TINY_SCRIPT_PAGE = `<title>Example Domain</title><p>${PARAGRAPH.slice(0, 156)}</p><script>void 0</script>`;
const PLENTY = Array.from({ length: 12 }, () => "<p>Neighbors share tools and keep the garden beds watered throughout the summer.</p>").join("");
const reasons = [
  ["script app with 25 menu links", SCRIPT_APP, SCRIPT_NOTE],
  ["navigation without scripts", `<nav>${menu}</nav>`, LINKS_NOTE],
  ["navigation with script text only in a comment", `<!-- <script> example --> <nav>${menu}</nav>`, LINKS_NOTE],
  ["navigation with script text only in an attribute", `<nav data-example="<script> example">${menu}</nav>`, LINKS_NOTE],
  ["navigation with a real inline script", `<nav>${menu}</nav><script>void 0</script>`, SCRIPT_NOTE],
  ["navigation with a real src script", `<nav>${menu}</nav><script src="/app.js"></script>`, SCRIPT_NOTE],
  ["sole PDF link", '<a href="/reports/garden.PDF?download=1#page=2">Download the complete garden report</a>', PDF_NOTE],
  ["form with almost no text", FORM, FORMS_NOTE],
  ["script and form", `<p>${PARAGRAPH.slice(0, 156)}</p>${FORM}<script>void 0</script>`, SCRIPT_NOTE],
  ["unknown reason", "<div>Brief metadata only.</div>", UNKNOWN_NOTE],
] as const;

const URL = "https://thin-read.example/page";

test("bug 9 parse job: script evidence comes back from the worker without main-thread tokenizing", async (t) => {
  t.mock.method(Parser.prototype, "end", () => {
    assert.fail("HTML tokenizing must stay in the worker for a body over INLINE_MAX");
  });
  const padding = `<!-- ${" ".repeat(INLINE_MAX)} -->`;
  for (const [body, expected] of [
    ["<script>void 0</script>", true],
    ['<script src="/app.js"></script>', true],
    ["<!-- <script> example -->", false],
    ['<nav data-example="<script> example">Links</nav>', false],
  ] as const) {
    const result = await parsePage("html", padding + body, undefined, URL);
    assert.equal(result.has_script_element, expected, body);
    assert.equal(Object.hasOwn(result.parsed, "has_script_element"), false, "evidence is outside ParsedPage");
  }
});

test("bug 9 parse job: rendered and non-HTML reads report no script element", async () => {
  const body = "<script>void 0</script>";
  const rendered = await parsePage("html", body, undefined, URL, [], false, undefined,
    { mark: "data-t-0123456789abcdef", complete: true, wallDecided: true });
  assert.equal(rendered.has_script_element, false);
  for (const read of ["text", "json", "svg", "script", "csv", "calendar", "contact"] as const) {
    const input = read === "json" ? JSON.stringify({ example: body }) : body;
    assert.equal((await parsePage(read, input, undefined, URL)).has_script_element, false, read);
  }
});

function entry(body: string, hasScript = /<script\b/i.test(body)): CacheEntry {
  const now = new Date().toISOString();
  const parsed = parseHtml(body, URL);
  return {
    url: URL, source_url: URL, final_url: URL, door: "text", door_detail: "html",
    hash: "test", fetched_at: now, checked_at: now, content_type: "text/html", parsed,
    ...(hasScript ? { has_script: true } : {}),
    ...(looksLikeShell(parsed, /<script\b/i.test(body)) ? { shell: true } : {}),
  };
}
const reply = (e: CacheEntry, opts: Opts = {}, unchanged = false) =>
  finishPage("read", URL, e, unchanged, null, opts, null, e.checked_at, () => {}, {}, { fresh: false });

// These exercise the real parser and reply builder without needing a listening socket.
for (const [name, body, sentence] of reasons) {
  test(`bug 9 reply builder: ${name}`, async () => {
    const e = entry(body, sentence === SCRIPT_NOTE);
    assert.equal(e.shell, undefined, "exercise the new note, not the old shell test");
    const out = await reply(e);
    assert.equal(out.status, "ok");
    assert.equal(out.message, sentence, "only fixed, code-owned wording reaches message");
    // Suppress only the thin-page decision, leaving the displayed content identical for comparison.
    const baseline = await reply({ ...e, parsed: { ...e.parsed, text_chars: Number.MAX_SAFE_INTEGER } });
    const { message: note, ...rest } = out;
    const { message: absent, ...before } = baseline;
    assert.equal(absent, undefined);
    assert.deepEqual(rest, before, "only message changes; outline, counts, flags and hint are untouched");
    assert.deepEqual(localReply(out), localReply(baseline), "the entire local reply is unchanged");
    const question = await reply(e, { question: "nonexistent quasar" });
    assert.deepEqual(question.untrusted_content?.passages, []);
    assert.equal(question.message, sentence);
    const again = await reply(e, {}, true);
    assert.ok(again.message?.endsWith(` ${sentence}`), "space-join to the existing unchanged message");
    assert.equal(again.message?.split(sentence).length, 2, "append once");
  });
}

test("bug 9 reply builder: chrome and structured data do not count as article body", async () => {
  const body = `<title>Article headline</title><p>Subscribe to the newsletter for more updates.</p>
    <p>Author name, Partner in the regional office.</p><div>${menu}</div>
    <script type="application/ld+json">${JSON.stringify({ "@type": "Article", articleBody: PARAGRAPH })}</script>`;
  const e = entry(body);
  assert.ok(e.parsed.text_chars > 200 && e.parsed.text_chars < 600);
  assert.equal(e.parsed.structured_count, 1);
  assert.equal((await reply(e)).message, SCRIPT_NOTE);
});

test("bug 9 reply builder: complete pages and non-HTML reads get no note", async () => {
  assert.equal(PARAGRAPH.slice(0, 300).length, 300);
  for (const body of [SHORT_PAGE, PLENTY, `<p>${PARAGRAPH.slice(0, 300)}</p>`, "<h1>Small complete page</h1><p>Done.</p>"]) {
    assert.equal((await reply(entry(body))).message, undefined);
    assert.equal((await reply(entry(body), { question: "nonexistent quasar" })).message, undefined);
  }
  const plain = entry("<p>Brief text.</p>");
  plain.door_detail = "text";
  assert.equal((await reply(plain)).message, undefined);
});

test("bug 9 reply builder: complete tiny script page gets no note", async () => {
  const e = entry(TINY_SCRIPT_PAGE);
  assert.equal(e.has_script, true);
  assert.equal(e.shell, undefined);
  assert.equal(e.parsed.text_chars, 169);
  assert.equal(e.parsed.links.length, 0);
  assert.equal(e.parsed.forms?.length ?? 0, 0);
  assert.equal(e.parsed.sections.length, 1);
  const section = e.parsed.sections[0];
  assert.equal(section.generated, true);
  assert.equal(section.heading, "(top of page)");
  assert.equal(section.blocks.length, 1);
  assert.equal(section.blocks[0].text.length, 156);
  assert.deepEqual(section.blocks[0].marks, []);
  assert.equal((await reply(e)).message, undefined);
  assert.equal((await reply(e, { question: "nonexistent quasar" })).message, undefined);
});

test("bug 9 reply builder: plain block threshold is 80 without links or forms, otherwise 200", async () => {
  for (const [suffix, sentence, threshold] of [
    ["", UNKNOWN_NOTE, 80],
    ['<a href="/home">Home</a>', LINKS_NOTE, 200],
    [FORM, FORMS_NOTE, 200],
  ] as const) {
    assert.equal((await reply(entry(`<p>${PARAGRAPH.slice(0, threshold - 1)}</p>${suffix}`))).message, sentence);
    assert.equal((await reply(entry(`<p>${PARAGRAPH.slice(0, threshold)}</p>${suffix}`))).message, undefined);
  }
});

test("bug 9 reply builder: shell, rendered, check and error behavior stays unchanged", async () => {
  assert.equal((await reply(entry(SHELL))).message, SHELL_NOTE);
  const e = entry(FORM);
  e.rendered = true;
  const rendered = await reply(e);
  assert.equal(rendered.render?.status, "cached");
  assert.ok(!rendered.message?.includes("Little readable text"));
  delete e.rendered;
  const check = await finishPage("check", URL, e, false, null, {}, null, e.checked_at, () => {}, {}, { fresh: false });
  assert.equal(check.message, "First visit. Recorded it, so there is nothing to compare yet.");
  const error = await reply(e, { section: 99 });
  assert.equal(error.status, "error");
  assert.equal(error.message, "No section 99. This page has 1 section.");
  const attempted = await finishPage("read", URL, e, false, null, {}, null, e.checked_at, () => {}, {}, { fresh: false }, false,
    { render: { status: "unavailable" } });
  assert.ok(!attempted.message?.includes("Little readable text"), "the existing rendering explanation is enough");
});

// End-to-end counterparts use the same local server helper as the existing pipeline read tests.
for (const [name, body, sentence] of reasons) {
  test(`bug 9 pipeline: ${name}`, async () => {
    const s = await serve((req, res) => req.url === "/page" ? html(res, body) : text(res, "", 404));
    try {
      const out = await engine.read(s.url + "/page");
      assert.equal(out.status, "ok");
      assert.equal(out.message, sentence);
      const cached = readJson<CacheEntry>(cachePath(s.url + "/page"))!;
      assert.equal(cached.has_script, sentence === SCRIPT_NOTE ? true : undefined);
      const question = await engine.read(s.url + "/page", { question: "nonexistent quasar" });
      assert.deepEqual(question.untrusted_content?.passages, []);
      assert.ok(question.message?.endsWith(` ${sentence}`));
    } finally { await s.close(); }
  });
}

test("bug 9 pipeline: complete page, real shell, rendered read and check", async () => {
  const pages: Record<string, string> = { "/short": SHORT_PAGE, "/tiny-script": TINY_SCRIPT_PAGE, "/plenty": PLENTY, "/shell": SHELL, "/form": FORM, "/rendered": FORM };
  const s = await serve((req, res) => pages[req.url ?? ""] ? html(res, pages[req.url!], { "cache-control": "max-age=60" }) : text(res, "", 404));
  try {
    for (const name of ["short", "tiny-script", "plenty"]) assert.equal((await engine.read(`${s.url}/${name}`)).message, undefined);
    assert.equal((await engine.read(s.url + "/shell")).message, SHELL_NOTE);
    assert.equal((await engine.check(s.url + "/form")).message, "First visit. Recorded it, so there is nothing to compare yet.");
    const url = s.url + "/rendered";
    await engine.read(url);
    // As in v101-render.test.ts, seed a fresh rendered copy to exercise read without requiring Chrome.
    const cached = readJson<CacheEntry>(cachePath(url))!;
    cached.rendered = true;
    cached.render_hash = "rendered-test";
    cached.render_inspection = { walls: "rendered", hidden_text: "rendered" };
    writeJson(cachePath(url), cached);
    process.env.TIRESIAS_RENDERING = "ask";
    const rendered = await engine.read(url);
    assert.equal(rendered.render?.status, "cached");
    assert.ok(!rendered.message?.includes("Little readable text"));
  } finally {
    process.env.TIRESIAS_RENDERING = "off";
    await s.close();
  }
});

test("bug 9 pipeline: script hint survives fresh cache, 304 and identical 200 without enabling auto rendering", async () => {
  let revalidate = false;
  const s = await serve((req, res) => {
    if (req.url !== "/page") return text(res, "", 404);
    html(res, revalidate && req.headers["if-none-match"] ? "" : SCRIPT_APP,
      { "cache-control": "max-age=60", etag: '"menu"' }, revalidate && req.headers["if-none-match"] ? 304 : 200);
  });
  process.env.TIRESIAS_RENDERING = "auto";
  try {
    const url = s.url + "/page";
    assert.equal((await engine.read(url)).message, SCRIPT_NOTE);
    const fresh = await engine.read(url);
    assert.equal(fresh.cache, "fresh");
    assert.ok(fresh.message?.endsWith(` ${SCRIPT_NOTE}`));
    revalidate = true;
    const validated = await engine.read(url, { fresh: true });
    assert.equal(validated.cache, "revalidated");
    assert.ok(validated.message?.endsWith(` ${SCRIPT_NOTE}`));
    revalidate = false;
    const identical = await engine.read(url, { fresh: true });
    assert.ok(identical.message?.endsWith(` ${SCRIPT_NOTE}`));
    for (const out of [fresh, validated, identical]) assert.equal(out.render, undefined, "the broader note does not broaden automatic rendering");
  } finally {
    process.env.TIRESIAS_RENDERING = "off";
    await s.close();
  }
});
