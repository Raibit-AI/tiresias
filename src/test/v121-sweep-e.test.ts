// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { after, test, type TestContext } from "node:test";
import { freshHome, neverAsk, serve, text, html, type TestServer } from "./helper.js";
import * as store from "../store.js";
import { reserve, SpacingError } from "../hosts.js";
import * as slips from "../slips.js";
import * as receipts from "../receipts.js";
import * as anchor from "../anchor.js";
import * as ots from "../ots.js";
import * as keys from "../keys.js";
import * as confirm from "../confirm.js";
import { writeConfig } from "../config.js";
import { writeItem, removeItem } from "../itemfiles.js";
import * as saved from "../saved.js";
import * as profiles from "../profiles.js";
import * as handoffs from "../handoffs.js";
import { exportLog } from "../dailylog.js";

const homes: string[] = [], servers: TestServer[] = [];
delete process.env.TIRESIAS_PRIVATE;
delete process.env.TIRESIAS_PROFILE;
process.env.TIRESIAS_ALLOW_PRIVATE = "1";
function home() { const h = freshHome(); homes.push(h); neverAsk(h); return h; }
async function server(h: Parameters<typeof serve>[0]) { const s = await serve(h); servers.push(s); return s; }
after(async () => {
  for (const s of servers) await s.close();
  (await import("../sandbox.js")).stopWorker();
  for (const h of homes) fs.rmSync(h, { recursive: true, force: true });
});

// Observe real I/O, retaining fd identities until close (descriptors are reused).
function io(t: TestContext, label: (p: string) => string | undefined) {
  const events: string[] = [], fds = new Map<number, string>();
  const open = fs.openSync, write = fs.writeSync, sync = fs.fsyncSync, close = fs.closeSync;
  t.mock.method(fs, "openSync", ((p: fs.PathLike, ...args: any[]) => {
    const fd = (open as any)(p, ...args), name = label(String(p));
    if (name) { fds.set(fd, name); events.push(`open ${name}`); }
    return fd;
  }) as typeof open);
  t.mock.method(fs, "writeSync", ((fd: number, ...args: any[]) => { if (fds.has(fd)) events.push(`write ${fds.get(fd)}`); return (write as any)(fd, ...args); }) as typeof write);
  t.mock.method(fs, "fsyncSync", (fd: number) => { if (fds.has(fd)) events.push(`fsync ${fds.get(fd)}`); sync(fd); });
  t.mock.method(fs, "closeSync", (fd: number) => { if (fds.has(fd)) { events.push(`close ${fds.get(fd)}`); fds.delete(fd); } close(fd); });
  return events;
}
const fileOrder = (name: string) => [`open ${name}`, `write ${name}`, `fsync ${name}`, `close ${name}`];
const dirOrder = (name = "directory") => [`open ${name}`, `fsync ${name}`, `close ${name}`];

function spacingWriteFault(t: TestContext, file: string, fault: () => number) {
  const fds = new Set<number>(), open = fs.openSync, write = fs.writeSync, close = fs.closeSync;
  let hits = 0;
  t.mock.method(fs, "openSync", ((p: fs.PathLike, ...args: any[]) => {
    const fd = (open as any)(p, ...args), name = String(p);
    // The stamp temp, never the lock owner write; forget closed fds before reuse.
    if (name.startsWith(`${file}.${process.pid}.`) && name.endsWith(".tmp")) fds.add(fd);
    return fd;
  }) as typeof open);
  t.mock.method(fs, "closeSync", (fd: number) => { fds.delete(fd); close(fd); });
  t.mock.method(fs, "writeSync", ((fd: number, ...args: any[]) => {
    if (fds.has(fd)) { hits++; return fault(); }
    return (write as any)(fd, ...args);
  }) as typeof write);
  return () => hits;
}

test("E2 proportion: one receipts call writes fifty rows before one file sync", async t => {
  const h = home(), dir = path.join(h, "receipts");
  const rows = Array.from({ length: 50 }, (_, i) => ({ quote: `quote ${i}`, url: "https://example.test/", section: i, fetched_at: new Date().toISOString() }));
  const events = io(t, p => p.startsWith(dir + path.sep) ? "receipt" : p === dir ? "directory" : undefined);
  assert.equal(receipts.record(rows), 0);
  assert.equal(events.filter(e => e === "fsync receipt").length, 1, "one receipts.record call must fsync its fifty rows once");
  assert.deepEqual(events, ["open receipt", ...rows.map(() => "write receipt"), "fsync receipt", "close receipt", ...dirOrder()]);
  assert.deepEqual((await receipts.query({})).items.map(r => r.quote), rows.map(r => r.quote), "all rows must remain ordered and readable");
  events.length = 0;
  receipts.record(rows);
  assert.deepEqual(events, ["open receipt", ...rows.map(() => "write receipt"), "fsync receipt", "close receipt"], "an existing receipt log needs only one file sync");
  events.length = 0;
  assert.equal(receipts.record([]), 0);
  assert.deepEqual(events, [], "an empty batch must not open or sync a log");
});

test("E2 proportion: existing appends sync only the file and JSON replacements only their folder", t => {
  const h = home();
  store.appendLine("history/existing.jsonl", { n: 1 }, true);
  const file = path.join(h, "history", "existing.jsonl"), dir = path.dirname(file);
  const events = io(t, p => p === file ? "log" : fs.statSync(p).isDirectory() ? p : undefined);
  store.appendLine("history/existing.jsonl", { n: 2 }, true);
  assert.deepEqual(events, fileOrder("log"), "an existing file append must not sync any directory");
  events.length = 0;
  store.writeJson(path.join(dir, "record.json"), { n: 1 });
  assert.deepEqual(events, dirOrder(dir), "a JSON rename must sync its folder once, without unchanged ancestors");
  events.length = 0;
  store.writeJson(path.join(dir, "record.json"), { n: 2 });
  assert.deepEqual(events, dirOrder(dir));
});

test("E2 proportion: first publication persists only newly created folder ancestry", t => {
  const parent = home(), root = path.join(parent, "new-root");
  process.env.TIRESIAS_HOME = root;
  const events = io(t, p => fs.statSync(p).isDirectory() ? p : undefined);
  store.appendLine("receipts/new.jsonl", { n: 1 }, true);
  assert.deepEqual(events, [...dirOrder(path.join(root, "receipts")), ...dirOrder(root), ...dirOrder(fs.realpathSync(parent))], "new folders must persist through their existing parent, without syncing higher ancestors");
  events.length = 0;
  store.appendLine("receipts/next.jsonl", { n: 2 }, true);
  assert.deepEqual(events, dirOrder(path.join(root, "receipts")), "another new file in existing folders must not sync their ancestry again");
});

for (const operation of ["revoke all", "cleanup"] as const) test(`E2 proportion: ${operation} persists every revocation with one sync before retirement`, t => {
  const h = home(), dir = path.join(h, "slips");
  const granted = Array.from({ length: 3 }, (_, i) => slips.grant({ action: "submit_form", site: `https://shop${i}.example` }, false));
  for (let i = 0; i < granted.length; i++) slips.claimSlip("submit_form", `https://shop${i}.example/form`, "spent");
  const plan = slips.planCleanup(), file = path.join(dir, slips.REVOKED_LIST);
  const events = io(t, p => p === file ? "revocations" : p === dir ? "directory" : undefined), rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (a: fs.PathLike, b: fs.PathLike) => { if (String(b).includes("/.revoked-")) events.push("retire"); rename(a, b); });
  if (operation === "revoke all") assert.equal(slips.revokeAll(), 3);
  else slips.applyCleanup(plan);
  assert.equal(events.filter(e => e === "fsync revocations").length, 1, "one bulk retirement must fsync its revocation rows once");
  assert.deepEqual(events, ["open revocations", ...granted.map(() => "write revocations"), "fsync revocations", "close revocations", ...dirOrder(), ...granted.map(() => "retire")], "every revocation must be durable before any use file can be deleted");
  const ids = fs.readFileSync(file, "utf8").trim().split(/\n+/).map(s => JSON.parse(s).id);
  assert.deepEqual(ids.sort(), granted.map(g => g.id).sort());
  const another = slips.grant({ action: "submit_form", site: "https://another.example" }, false);
  events.length = 0;
  slips.revoke(another.id);
  assert.deepEqual(events, [...fileOrder("revocations"), "retire"], "an existing revocation log needs no directory sync");
});

test("E2 proportion: a failed bulk revocation leaves every slip and spent use in place", t => {
  for (const failure of ["short second row", "file sync", "directory sync"]) {
    const h = home(), dir = path.join(h, "slips"), file = path.join(dir, slips.REVOKED_LIST);
    const granted = Array.from({ length: 3 }, (_, i) => slips.grant({ action: "submit_form", site: `https://shop${i}.example` }, false));
    for (let i = 0; i < granted.length; i++) slips.claimSlip("submit_form", `https://shop${i}.example/form`, "spent");
    const open = fs.openSync, write = fs.writeSync, sync = fs.fsyncSync, close = fs.closeSync;
    const fds = new Map<number, string>(); let rows = 0;
    t.mock.method(fs, "openSync", ((p: fs.PathLike, ...args: any[]) => { const fd = (open as any)(p, ...args); fds.set(fd, String(p)); return fd; }) as typeof open);
    t.mock.method(fs, "closeSync", (fd: number) => { fds.delete(fd); close(fd); });
    t.mock.method(fs, "writeSync", ((fd: number, ...args: any[]) => {
      if (fds.get(fd) === file && ++rows === 2 && failure === "short second row") return 1;
      return (write as any)(fd, ...args);
    }) as typeof write);
    t.mock.method(fs, "fsyncSync", (fd: number) => {
      if ((failure === "file sync" && fds.get(fd) === file) || (failure === "directory sync" && fds.get(fd) === dir)) throw new Error(failure);
      sync(fd);
    });
    assert.throws(() => slips.revokeAll(), /could not be written whole|file sync|directory sync/, failure);
    t.mock.restoreAll();
    for (const g of granted) {
      assert.ok(fs.existsSync(path.join(dir, g.id + ".json")), `${failure}: no slip can be retired before the batch is durable`);
      assert.ok(fs.existsSync(path.join(dir, g.id + ".use-1")), `${failure}: no spent use can be deleted before the batch is durable`);
    }
  }
});

test("E1: failed spacing persistence refuses every reservation and removes temps", (t) => {
  const h = home(), origin = "https://spacing.example", dir = path.join(h, "hosts");
  fs.mkdirSync(dir);
  const file = path.join(dir, store.sha256(origin).slice(0, 32));
  fs.mkdirSync(file);
  assert.throws(() => reserve(origin, 30_000, 0), SpacingError, "a reservation whose record is a directory must fail closed");
  fs.rmdirSync(file);
  const rename = fs.renameSync;
  for (const code of ["ENOSPC", "EACCES"]) {
    const hits = spacingWriteFault(t, file, () => { throw Object.assign(new Error(code), { code }); });
    assert.throws(() => reserve(origin, 30_000, 0), SpacingError, `${code} must not admit an unrecorded slot`);
    assert.equal(hits(), 1, `${code} must fire on the spacing stamp write`);
    t.mock.restoreAll();
    assert.deepEqual(fs.readdirSync(dir), [], `${code} leaves no temps or lock`);
  }
  t.mock.method(fs, "renameSync", (() => { throw new Error("rename failed"); }) as typeof rename);
  assert.throws(() => reserve(origin, 30_000, 0), SpacingError);
  t.mock.restoreAll();
  assert.deepEqual(fs.readdirSync(dir), [], "failed reservations leave no temps or lock");
  fs.writeFileSync(file, JSON.stringify({ last: Date.now(), next: Date.now() + 30_000 }));
  fs.writeFileSync(file + ".lock", "");
  const before = fs.readFileSync(file, "utf8");
  assert.throws(() => reserve(origin, 30_000, 0), SpacingError, "a busy lock must refuse an unrecorded reservation");
  assert.equal(fs.readFileSync(file, "utf8"), before);
});

test("E1: short spacing writes produce SpacingError", t => {
  const h = home(), origin = "https://short.example", dir = path.join(h, "hosts"); fs.mkdirSync(dir);
  const file = path.join(dir, store.sha256(origin).slice(0, 32));
  const hits = spacingWriteFault(t, file, () => 1);
  assert.throws(() => reserve(origin, 30_000, 0), SpacingError, "a short spacing write must not admit an unrecorded slot");
  assert.equal(hits(), 1, "the short write must fire on the spacing stamp");
  t.mock.restoreAll();
  assert.deepEqual(fs.readdirSync(dir), [], "a short spacing write leaves no temps or lock");
});

test("E1: failed lock cleanup cannot hide SpacingError", t => {
  home();
  const rm = fs.rmSync;
  t.mock.method(fs, "renameSync", () => { throw new Error("cannot rename"); });
  t.mock.method(fs, "rmSync", (p: fs.PathLike, opts?: fs.RmOptions) => { if (String(p).endsWith(".lock")) throw new Error("cannot remove lock"); rm(p, opts); });
  assert.throws(() => reserve("https://cleanup.example", 30_000, 0), SpacingError, "a cleanup failure must not hide the fixed spacing error");
});

test("E2: slip claim persists signed bytes and its new name before success", (t) => {
  const h = home(), s = slips.grant({ action: "submit_form", site: "https://shop.example" }, false);
  const dir = path.join(h, "slips"), file = path.join(dir, s.id + ".use-1");
  const events = io(t, p => p === file ? "claim" : p === dir ? "directory" : undefined);
  assert.deepEqual(slips.claimSlip("submit_form", "https://shop.example/contact", "contact"), { slip_id: s.id, use: 1 });
  assert.deepEqual(events.slice(0, 7), [...fileOrder("claim"), ...dirOrder()], "claim must write, fsync, close, then fsync its directory before permission is returned");
});

test("E2: receipts-in-log read persists receipts and history before returning", async (t) => {
  const h = home();
  const s = await server((req, res) => req.url === "/robots.txt" ? text(res, "", 404) : html(res, "<h1>Kiln</h1><p>The kiln cools for three days after firing.</p>"));
  const events = io(t, p => p.startsWith(path.join(h, "receipts") + path.sep) && p.endsWith(".jsonl") ? "receipt" : p === path.join(h, "receipts") ? "receipts directory" : p.startsWith(path.join(h, "history") + path.sep) && p.endsWith(".jsonl") ? "history" : p === path.join(h, "history") ? "history directory" : undefined);
  const reply = await (await import("../engine.js")).read(s.url + "/page", { receipts: "log" });
  assert.equal(reply.receipts_in_log, true);
  for (const name of ["receipt", "history"]) {
    const own = events.filter(e => e.endsWith(` ${name}`));
    assert.ok(own.length > 0);
    const writes = own.filter(e => e === `write ${name}`).length;
    assert.ok(writes > 0);
    assert.deepEqual(own, [`open ${name}`, ...Array(writes).fill(`write ${name}`), `fsync ${name}`, `close ${name}`], `${name} rows must share one sync before close and reply`);
    const d = name === "receipt" ? "receipts directory" : "history directory";
    assert.deepEqual(events.filter(e => e.endsWith(d)), dirOrder(d), `${name} appends must sync their directory once on creation`);
    assert.ok(events.indexOf(`fsync ${d}`) > events.indexOf(`close ${name}`));
  }
});

test("E2: page and discovery caches stay outside durable evidence syncing", async t => {
  const h = home(), cache = path.join(h, "cache");
  const events = io(t, p => p.startsWith(cache + path.sep) ? "cache" : p === cache ? "cache directory" : undefined);
  const s = await server((req, res) => req.url === "/robots.txt" ? text(res, "", 404) : html(res, "<h1>Kiln</h1><p>The kiln cools slowly.</p>"));
  assert.equal((await (await import("../engine.js")).read(s.url + "/cached")).status, "ok");
  assert.ok(events.includes("write cache"), "the test must exercise cache publication");
  assert.ok(!events.some(e => e.startsWith("fsync")), "page and discovery caches must not be fsynced");
  // GET-form action markers happen to live in cache/, but losing one would bypass a slip guard.
  // They are permission state, so the general cache exemption must not apply to them.
  events.length = 0;
  (await import("../getactions.js")).noteGetActions([{ method: "GET", action: s.url + "/submit" }], true);
  assert.ok(events.includes("fsync cache"), "a persisted GET-form policy marker must remain durable");
});

for (const kind of ["tabs", "maintenance", "continuation"] as const) test(`E2: disposable ${kind} state is not fsynced`, async t => {
  const h = home();
  const events = io(t, p => (kind === "tabs" ? p.startsWith(path.join(h, "tabs") + path.sep) : kind === "maintenance" ? p.startsWith(path.join(h, "maintenance.json")) : p.startsWith(path.join(h, "anchors", "continuation"))) ? "state" : undefined);
  if (kind === "tabs") {
    const { DiskTabs } = await import("../tabs.js"); const tabs = new DiskTabs(); tabs.save(tabs.load());
  } else if (kind === "maintenance") await (await import("../cleanup.js")).enforceLimits();
  else {
    fs.writeFileSync(path.join(h, "config.json"), JSON.stringify({ anchoring: "on" }));
    assert.equal((await anchor.run()).status, "ok");
  }
  assert.ok(events.includes("write state"), "the test must exercise the housekeeping writer");
  assert.ok(!events.includes("fsync state"), `${kind} housekeeping must not be fsynced`);
});

test("E2: failed slip fsync cannot return permission; failed receipt fsync keeps receipts in reply", async (t) => {
  home(); slips.grant({ action: "submit_form", site: "https://shop.example" }, false);
  t.mock.method(fs, "fsyncSync", () => { throw new Error("sync failed"); });
  assert.throws(() => slips.claimSlip("submit_form", "https://shop.example/contact", "contact"), /sync failed/, "an unsynced claim cannot grant permission");
  t.mock.restoreAll();
  const h = home(), receiptFds = new Set<number>(), open = fs.openSync, sync = fs.fsyncSync, close = fs.closeSync;
  t.mock.method(fs, "openSync", ((p: fs.PathLike, ...args: any[]) => { const fd = (open as any)(p, ...args); if (String(p).startsWith(path.join(h, "receipts"))) receiptFds.add(fd); return fd; }) as typeof open);
  t.mock.method(fs, "closeSync", (fd: number) => { receiptFds.delete(fd); close(fd); });
  t.mock.method(fs, "fsyncSync", (fd: number) => { if (receiptFds.has(fd)) throw new Error("receipt sync failed"); sync(fd); });
  t.mock.method(console, "error", () => {});
  const s = await server((req, res) => req.url === "/robots.txt" ? text(res, "", 404) : html(res, "<h1>Kiln</h1><p>The kiln cools slowly.</p>"));
  const reply = await (await import("../engine.js")).read(s.url + "/page", { receipts: "log" });
  assert.equal(reply.receipts_in_log, undefined, "a failed sync cannot promise receipts_in_log");
  assert.ok((reply.untrusted_content as any).receipts.length > 0);
});

// Each publication gets its own regression so one failure cannot hide another writer.
const publications: [string, (h: string) => (() => unknown | Promise<unknown>), (h: string) => string][] = [
  ["item create", h => { const d = store.subDir("bookmarks", true)!; return () => writeItem(d, "x.json", "{}", "create"); }, h => path.join(h, "bookmarks")],
  ["item replace", h => { const d = store.subDir("bookmarks", true)!; writeItem(d, "x.json", "{}", "create"); return () => writeItem(d, "x.json", '{"new":true}', "replace"); }, h => path.join(h, "bookmarks")],
  ["item removal", h => { const d = store.subDir("bookmarks", true)!; writeItem(d, "x.json", "{}", "create"); return () => removeItem(d, "x.json"); }, h => path.join(h, "bookmarks")],
  ["confirmation ratchet", () => () => confirm.setAsking(true, confirm.ASK_AGAIN), h => h],
  ["config replacement", () => () => writeConfig(o => { o.saving = "off"; }, () => {}), h => h],
  ["revocation list create", () => { const s = slips.grant({ action: "submit_form", site: "https://shop.example" }, false); return () => slips.revoke(s.id); }, h => path.join(h, "slips")],
  ["signing key create", () => () => keys.initKey(), h => path.join(h, "keys")],
  ["signing key replace", () => () => keys.initKey(true), h => path.join(h, "keys")],
  ["key rotation", () => () => keys.rotateKey(), h => path.join(h, "keys")],
  ["slip key create", () => () => keys.ensureSlipKey(), h => path.join(h, "keys")],
  ["slip key replacement and retired public key", () => { keys.ensureSlipKey(); return () => keys.replaceSlipKey(); }, h => path.join(h, "keys")],
  ["profile record", () => () => profiles.create("durable"), h => path.join(h, "profiles", "durable")],
  ["handoff claim", () => { const ticket = handoffs.create({ url: "https://example.test/", reason: "login_required" }).ticket!; return () => handoffs.claim(ticket.id, 30); }, h => path.join(h, "handoffs")],
  ["handoff restoration", () => { const ticket = handoffs.create({ url: "https://example.test/", reason: "login_required" }).ticket!; const c = handoffs.claim(ticket.id, 30)!; return () => handoffs.release(c, false); }, h => path.join(h, "handoffs")],
  ["history export", h => () => exportLog(h), h => fs.realpathSync(h)],
  ["proof export", h => () => anchor.writeBundle({ kind: "receipt", fingerprint: "sha256:" + "ab".repeat(32), ots: "AA==" } as anchor.Bundle, h), h => fs.realpathSync(h)],
];
for (const [name, setup, directory] of publications) test(`E2: ${name} persists its published name`, async t => {
  const h = home();
  // Prepare existing signing keys outside observation when testing replacement/rotation.
  if (name === "signing key replace" || name === "key rotation") await keys.initKey();
  const run = setup(h), events = io(t, p => fs.statSync(p).isDirectory() ? p : undefined);
  await run();
  assert.ok(events.includes(`fsync ${directory(h)}`), `${name} must sync its published name`);
});

test("E2: snapshot files and final directory persist before success", t => {
  const h = home(), events = io(t, p => fs.statSync(p).isDirectory() ? p : undefined);
  const result = saved.saveSnapshot({ url: "https://example.test/", source_url: "https://example.test/", final_url: "https://example.test/", status: 200, content_type: "text/html", read_as: "html", file_flags: [], language_header: null, received: Buffer.from("<p>Evidence</p>") }, []);
  assert.equal(result.status, "saved");
  assert.ok(events.some(e => e.startsWith("fsync ") && e.includes("/saved/.tmp-")), "snapshot file names must be synced before publication");
  assert.ok(events.includes(`fsync ${path.join(h, "saved")}`), "snapshot directory rename must be synced");
});

test("E2: an existing append accepts the remaining risk after a failed creation directory sync", t => {
  const h = home(), dir = path.join(h, "receipts"), fds = new Set<number>();
  const open = fs.openSync, sync = fs.fsyncSync, close = fs.closeSync;
  t.mock.method(fs, "openSync", ((p: fs.PathLike, ...args: any[]) => { const fd = (open as any)(p, ...args); if (String(p) === dir) fds.add(fd); return fd; }) as typeof open);
  t.mock.method(fs, "closeSync", (fd: number) => { fds.delete(fd); close(fd); });
  t.mock.method(fs, "fsyncSync", (fd: number) => { if (fds.has(fd)) throw new Error("directory sync failed"); sync(fd); });
  assert.throws(() => store.appendLine("receipts/retry.jsonl", { attempt: 1 }, true), /directory sync failed/);
  assert.doesNotThrow(() => store.appendLine("receipts/retry.jsonl", { attempt: 2 }, true), "an existing append syncs bytes only, accepting a previous failed directory sync");
});

test("E2: durable records retain support for trusted symlinked ancestors", { skip: !fs.lstatSync("/tmp", { throwIfNoEntry: false })?.isSymbolicLink() }, () => {
  const h = fs.mkdtempSync("/tmp/tiresias-e-ancestor-"); homes.push(h); process.env.TIRESIAS_HOME = h;
  assert.doesNotThrow(() => store.appendLine("history/ancestor.jsonl", { record: true }, true), "syncing a trusted ancestor such as macOS /tmp must resolve that ancestor");
});

test("E2: a post-replacement sync failure preserves the previous signing key", async t => {
  const h = home(); await keys.initKey();
  const current = path.join(h, "keys", keys.KEY_FILE), rename = fs.renameSync, sync = fs.fsyncSync;
  let replaced = false;
  t.mock.method(fs, "renameSync", (a: fs.PathLike, b: fs.PathLike) => { rename(a, b); if (String(b) === current) replaced = true; });
  t.mock.method(fs, "fsyncSync", (fd: number) => { if (replaced) throw new Error("replacement sync failed"); sync(fd); });
  await assert.rejects(keys.rotateKey(), /replacement sync failed/);
  assert.ok(fs.existsSync(path.join(h, "keys", keys.PREVIOUS_KEY_FILE)), "a published replacement with failed directory fsync must retain the previous key");
});

test("E2: finishing a key rotation durably drops the previous key", async t => {
  const h = home(); await keys.initKey(); await keys.rotateKey();
  const dir = path.join(h, "keys"), events = io(t, p => p === dir ? "directory" : undefined);
  assert.equal((await keys.finishRotation()).finished, true);
  assert.ok(events.includes("fsync directory"), "finishing rotation must persist removal of the previous key");
});

test("E2: reading an existing slip key does not repeat directory syncing", t => {
  const h = home(); keys.ensureSlipKey();
  const events = io(t, p => p === path.join(h, "keys") ? "directory" : undefined);
  keys.ensureSlipKey();
  assert.deepEqual(events, [], "using an existing slip key does not publish a name");
});

test("E2: profile retirement is persisted before deleting permission records", t => {
  const h = home(), p = profiles.create("retire"), parent = path.dirname(p.folder), use = path.join(p.folder, "spent-use");
  fs.writeFileSync(use, "spent");
  const events = io(t, p => p === parent ? "profiles" : undefined), unlink = fs.unlinkSync;
  t.mock.method(fs, "unlinkSync", (p: fs.PathLike) => { if (String(p).endsWith("/spent-use")) events.push("delete claim"); unlink(p); });
  profiles.remove("retire", { yes: true });
  assert.ok(events.indexOf("fsync profiles") >= 0 && events.indexOf("fsync profiles") < events.indexOf("delete claim"), "profile retirement must be synced before any permission record is deleted");
});

test("E2: failed profile retirement sync leaves permission records intact", t => {
  home(); const p = profiles.create("retire"), parent = path.dirname(p.folder);
  fs.writeFileSync(path.join(p.folder, "spent-use"), "spent");
  t.mock.method(fs, "fsyncSync", () => { throw new Error("retirement sync failed"); });
  assert.throws(() => profiles.remove("retire", { yes: true }), /retirement sync failed/, "a profile cannot report removal before its retirement is synced");
  assert.equal(fs.readFileSync(path.join(p.folder, "spent-use"), "utf8"), "spent");
});

test("E2: refused profile retirement persists restoration of the original name", t => {
  home(); const p = profiles.create("restore"), parent = path.dirname(p.folder), rename = fs.renameSync;
  const events = io(t, p => p === parent ? "profiles" : undefined);
  t.mock.method(fs, "renameSync", (a: fs.PathLike, b: fs.PathLike) => {
    rename(a, b);
    if (String(a) === p.folder) {
      fs.mkdirSync(path.join(String(b), "keys")); fs.writeFileSync(path.join(String(b), "keys", keys.KEY_FILE), "late owner key");
    } else if (String(b) === p.folder) events.push("restore name");
  });
  assert.throws(() => profiles.remove("restore", { yes: true }), /has a signing key/);
  const restored = events.indexOf("restore name");
  assert.ok(restored >= 0, "the refused profile must be restored to its original name");
  assert.ok(events.lastIndexOf("fsync profiles") > restored, "restoring a refused profile must persist its name");
  assert.ok(fs.statSync(p.folder).isDirectory(), "the original profile folder must exist");
  assert.equal(fs.readFileSync(path.join(p.folder, "keys", keys.KEY_FILE), "utf8"), "late owner key");
  assert.deepEqual(fs.readdirSync(parent).filter(n => n.startsWith(".removing-")), [], "restoration must leave no retired folder");
});

test("E2: interrupted profile removal persists retirement before cleanup", t => {
  home(); const p = profiles.create("interrupted"), parent = path.dirname(p.folder), gone = path.join(parent, ".removing-0123456789abcdef");
  fs.writeFileSync(path.join(p.folder, "spent-use"), "spent"); fs.renameSync(p.folder, gone);
  const events = io(t, p => p === parent ? "profiles" : undefined), unlink = fs.unlinkSync;
  t.mock.method(fs, "unlinkSync", (p: fs.PathLike) => { if (String(p).endsWith("/spent-use")) events.push("delete claim"); unlink(p); });
  assert.throws(() => profiles.remove("missing", { yes: true }), /does not exist/);
  assert.ok(events.indexOf("fsync profiles") >= 0 && events.indexOf("fsync profiles") < events.indexOf("delete claim"), "leftover retirement must be synced before deleting permission records");
});

test("E2: CLI signing-directory exports sync both files and the destination before success", async () => {
  const h = home(); await keys.initKey();
  const observations = path.join(h, "observed.json");
  const spy = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
    const fds = new Map(), events = [], open = fs.openSync, close = fs.closeSync, sync = fs.fsyncSync;
    fs.openSync = (p, ...args) => { const fd = open(p, ...args); fds.set(fd, String(p)); return fd; };
    fs.closeSync = fd => { fds.delete(fd); close(fd); };
    fs.fsyncSync = fd => { events.push(fds.get(fd)); sync(fd); };
    syncBuiltinESMExports(); process.on('exit', () => fs.writeFileSync(${JSON.stringify(observations)}, JSON.stringify(events)));`;
  const run = spawnSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(spy)}`, fileURLToPath(new URL("../cli.js", import.meta.url)), "keys", "sign-directory", "--host", "example.com", "--out", h], { env: { ...process.env }, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  const events: string[] = JSON.parse(fs.readFileSync(observations, "utf8"));
  assert.equal(events.filter(p => p?.endsWith(".tmp")).length, 2, "both exported signature-directory files must be synced");
  assert.ok(events.includes(fs.realpathSync(h)), "the exported signature-directory names must be synced");
});

test("E2: shelf warning persists its log and incomplete evidence marker", async t => {
  const h = home(), shelf = await import("../shelf.js");
  const events = io(t, p => p.startsWith(path.join(h, "shelf") + path.sep) && !p.includes(".lock") ? p : undefined);
  const w = { url: "https://example.test/file", finalUrl: "https://example.test/file", fw: { kind: "program", risk: "high", size: 1, flags: [], reason: "program" }, f: { kind: "program", risk: "high", size: 1, flags: [], declared_type: "application/octet-stream" } } as Parameters<typeof shelf.record>[0];
  assert.equal(shelf.record(w), true);
  const file = path.join(h, "shelf", `${store.utcDay()}.jsonl`);
  assert.deepEqual(events.filter(e => e.endsWith(file)), fileOrder(file), "shelf evidence must be synced before close");
  events.length = 0;
  fs.writeFileSync(file + ".lock", `${"a".repeat(32)} ${process.pid}`);
  assert.equal(shelf.record(w), false);
  const mark = path.join(h, "shelf", `${store.utcDay()}.incomplete`);
  assert.deepEqual(events.filter(e => e.endsWith(mark)), [`open ${mark}`, `fsync ${mark}`, `close ${mark}`], "the incomplete marker must survive a crash");
});

test("E3: shared-root pending calendars survive another calendar's invented descendant claim", async () => {
  const h = home(); let a: TestServer, b: TestServer;
  const handler: Parameters<typeof serve>[0] = (req, res) => {
    const chunks: Buffer[] = []; req.on("data", c => chunks.push(c)); req.on("end", () => {
      const malicious = req.headers.host === new URL(a.url).host;
      if (req.method !== "POST" && !malicious) { res.statusCode = 404; res.end(); return; }
      const stamp = ots.newStamp(req.method === "POST" ? Buffer.concat(chunks) : Buffer.from(req.url!.split("/").at(-1)!, "hex"));
      if (req.method === "POST") stamp.atts.push(...(malicious ? [ots.pendingAtt(a.url), ots.pendingAtt(b.url)] : [ots.pendingAtt(b.url)]));
      else ots.chain(stamp, [{ tag: ots.SHA256 }]).atts.push(ots.bitcoinAtt(1));
      res.end(ots.serialize(stamp));
    });
  };
  // OTS sorts attestations by bytes. Make the first URI malicious independently of assigned ports.
  [a, b] = [await server(handler), await server(handler)].sort((x, y) => x.url.localeCompare(y.url));
  fs.writeFileSync(path.join(h, "config.json"), JSON.stringify({ anchoring: "on", anchor_calendars: [a.url, b.url] }));
  store.appendLine(`receipts/${store.utcDay()}.jsonl`, { quote: "Evidence", url: "https://example.test/" });
  const run = await anchor.run(); assert.equal(run.status, "ok");
  const file = path.join(h, "anchors", run.profile_batch!.id + ".json");
  const first = (await anchor.upgrade({ upgradeRequests: 1 })).upgrade;
  assert.equal(first.requests_not_asked, 1, "A's descendant Bitcoin claim must leave B pending within the request budget");
  assert.equal(first.scan_incomplete, true);
  const before = fs.readFileSync(file, "utf8");
  await anchor.upgrade({ upgradeRequests: 1 });
  assert.equal(b.hits.filter(h => h.path.startsWith("/timestamp/")).length, 1, "continuation must ask calendar B");
  assert.equal(fs.readFileSync(file, "utf8"), before, "a 404 adds nothing and must not rewrite the batch");
  await anchor.upgrade();
  assert.equal(b.hits.filter(h => h.path.startsWith("/timestamp/")).length, 2, "both shared-node URIs remain eligible during the Bitcoin retry window");
  assert.equal(fs.readFileSync(file, "utf8"), before, "an identical invented claim must not rewrite the batch");
  const batch = JSON.parse(before); batch.created_at = new Date(Date.now() - 31 * 86_400_000).toISOString(); fs.writeFileSync(file, JSON.stringify(batch));
  const hits = a.hits.length + b.hits.length; await anchor.upgrade();
  assert.equal(a.hits.length + b.hits.length, hits, "complete claims outside the retry window are not retried");
});
