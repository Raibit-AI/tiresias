// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, test, type TestContext } from "node:test";
import * as confirm from "../confirm.js";
import * as config from "../config.js";
import * as handoffs from "../handoffs.js";
import { KEY_FILE } from "../keys.js";
import * as profiles from "../profiles.js";
import { freshHome, logText } from "./helper.js";

const originalEnv = { ...process.env }, homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
  for (const k of new Set([...Object.keys(process.env), ...Object.keys(originalEnv)])) {
    if (originalEnv[k] === undefined) delete process.env[k];
    else process.env[k] = originalEnv[k];
  }
});
function home() {
  delete process.env.TIRESIAS_PROFILE;
  delete process.env.TIRESIAS_PRIVATE;
  const h = freshHome(); homes.push(h); return h;
}

// Keep descriptor identities until close, as in sweep-e's io(); fail only the selected sync.
function io(t: TestContext, dir: string, ready: () => boolean = () => true, onFault: () => void = () => {}) {
  const fds = new Map<number, string>(), events: string[] = [];
  const open = fs.openSync, close = fs.closeSync, sync = fs.fsyncSync;
  let fired = 0;
  t.mock.method(fs, "openSync", ((p: fs.PathLike, ...args: any[]) => {
    const fd = (open as any)(p, ...args); fds.set(fd, String(p)); return fd;
  }) as typeof open);
  t.mock.method(fs, "closeSync", (fd: number) => { fds.delete(fd); close(fd); });
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    const p = fds.get(fd); if (p) events.push(p);
    if (!fired && p === dir && ready()) {
      fired++; onFault(); throw new Error("injected private filesystem detail");
    }
    sync(fd);
  });
  return { events, fired: () => fired };
}
function afterRename(t: TestContext, file: string) {
  const rename = fs.renameSync; let published = false;
  t.mock.method(fs, "renameSync", (a: fs.PathLike, b: fs.PathLike) => {
    rename(a, b); if (String(b) === file) published = true;
  });
  return io(t, path.dirname(file), () => published);
}
function tookEffect(run: () => void) {
  assert.throws(run, (e: Error) => {
    assert.match(e.message, /TOOK EFFECT/);
    assert.match(e.message, /disk could not confirm.*saved/);
    assert.doesNotMatch(e.message, /injected private filesystem detail/);
    return true;
  });
}
function writeSaving(confirmOnly = false) {
  confirm.confirmedWrite({ name: "saving" }, o => { o.saving = "ask"; }, () => {}, {
    again: "tiresias settings set saving ask", confirm: "YES, TURN ON SAVING", confirmOnly,
  });
}
function agree(h: string) {
  assert.equal(config.readConfigObject()?.saving, "ask");
  assert.equal(config.loadSavingMode(), "ask");
  const rec = confirm.loadRecord().rec;
  assert.equal(rec.confirmed.saving, "ask");
  assert.equal(rec.recent.length, 1);
  const lines = logText(h, "history").trim().split("\n").map(l => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].setting, "saving");
  assert.equal(lines[0].time, rec.recent[0].at);
  assert.equal(lines[0].change, rec.recent[0].change);
}

test("CR31: a published config sync failure still finishes confirmation history", t => {
  const h = home(), fault = afterRename(t, path.join(h, "config.json"));
  tookEffect(() => writeSaving());
  assert.equal(fault.fired(), 1); agree(h);
  writeSaving(); agree(h); // a same-value retry neither loses nor duplicates the event
});

test("CR31: writeConfig runs after under its lock after a failed publication sync", t => {
  const h = home(), fault = afterRename(t, path.join(h, "config.json"));
  let calls = 0;
  tookEffect(() => config.writeConfig(o => { o.keep_history_days = 12; }, () => {}, o => {
    calls++; assert.equal(o.keep_history_days, 12);
    assert.ok(fs.existsSync(path.join(h, "config.json.lock")));
    assert.equal(config.readConfigObject()?.keep_history_days, 12);
  }));
  assert.equal(fault.fired(), 1); assert.equal(calls, 1);
  assert.equal(fs.existsSync(path.join(h, "config.json.lock")), false);
});

for (const unchanged of [false, true]) {
  test(`CR28: record sync failure completes the ${unchanged ? "unchanged" : "changed"} config path`, t => {
    const h = home();
    if (unchanged) fs.writeFileSync(path.join(h, "config.json"), '{"saving":"ask"}\n');
    const before = unchanged ? fs.readFileSync(path.join(h, "config.json"), "utf8") : null;
    const fault = afterRename(t, path.join(h, confirm.RECORD));
    tookEffect(() => writeSaving(unchanged));
    assert.equal(fault.fired(), 1); agree(h);
    if (unchanged) assert.equal(fs.readFileSync(path.join(h, "config.json"), "utf8"), before);
    else assert.ok(fault.events.filter(p => p === h).length >= 2, "the later config directory sync succeeds");
    writeSaving(unchanged); agree(h);
  });
}

for (const on of [false, true]) {
  test(`CR28: setAsking(${on}) appends history after a published record sync failure`, t => {
    const h = home();
    fs.writeFileSync(path.join(h, confirm.RECORD), JSON.stringify({ v: 1, ask: !on, confirmed: {}, recent: [] }));
    const fault = afterRename(t, path.join(h, confirm.RECORD));
    tookEffect(() => confirm.setAsking(on, on ? confirm.ASK_AGAIN : confirm.NEVER_ASK));
    assert.equal(fault.fired(), 1);
    assert.equal(confirm.loadRecord().rec.ask, on);
    const lines = logText(h, "history").trim().split("\n").map(l => JSON.parse(l));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].setting, "confirmations");
    assert.equal(lines[0].change, on ? "ask_again" : "never_ask");
    confirm.setAsking(on, on ? confirm.ASK_AGAIN : confirm.NEVER_ASK);
    assert.equal(logText(h, "history").trim().split("\n").length, 1);
  });
}

for (const file of ["config.json", confirm.RECORD]) {
  test(`CR28/31: failure in the ${file} rename keeps the old pre-publication behavior`, t => {
    const h = home(), rename = fs.renameSync; let fired = 0, after = false;
    config.writeConfig(() => false);
    const before = fs.readdirSync(h);
    t.mock.method(fs, "renameSync", (a: fs.PathLike, b: fs.PathLike) => {
      if (String(b) === path.join(h, file)) { fired++; throw new Error("rename failed"); }
      rename(a, b);
    });
    if (file === "config.json") assert.throws(() => config.writeConfig(o => { o.saving = "ask"; }, () => {}, () => { after = true; }), /rename failed/);
    else assert.throws(() => writeSaving(), /rename failed/);
    assert.equal(fired, 1); assert.equal(after, false);
    assert.equal(config.readConfigObject(), null);
    assert.equal(confirm.loadRecord().state, "missing");
    assert.equal(logText(h, "history"), "");
    assert.deepEqual(fs.readdirSync(h), before);
  });
}

for (const stale of [false, true]) {
  test(`CR32: failed ${stale ? "stale" : "direct"} restoration cannot resurrect a solved retry`, t => {
    const h = home(), dir = path.join(h, "handoffs"), now = Date.now();
    const ticket = handoffs.create({ url: "https://example.test/", reason: "captcha" }).ticket!;
    const claim = handoffs.claim(ticket.id, 7)!;
    const fault = io(t, dir, () => fs.existsSync(path.join(dir, ticket.id + ".json")));
    if (stale) assert.deepEqual(handoffs.list(7, now + 180_000).items, []);
    else assert.throws(() => handoffs.release(claim, false), /injected private filesystem detail/);
    assert.equal(fault.fired(), 1);
    assert.equal(handoffs.get(ticket.id, 7), null, "the failed publication was undone");
    assert.ok(fs.existsSync(path.join(dir, claim.name)), "the unsolved claim remains recoverable");
    assert.equal(handoffs.claim(ticket.id, 7), null, "an immediate retry cannot race the old claim");
    assert.equal(handoffs.list(7, now + 240_000).items[0]?.id, ticket.id, "stale recovery can restore the unsolved ticket");
    const retry = handoffs.claim(ticket.id, 7)!; assert.ok(retry);
    handoffs.release(retry, true);
    assert.deepEqual(handoffs.list(7, now + 420_000).items, [], "the solved ticket never reappears");
    assert.deepEqual(fs.readdirSync(dir), []);
  });
}

test("CR32: EEXIST and a swapped public name are never unlinked on a sync failure", t => {
  for (const swapped of [false, true]) {
    const h = home(), dir = path.join(h, "handoffs");
    const ticket = handoffs.create({ url: "https://example.test/", reason: "captcha" }).ticket!;
    const claim = handoffs.claim(ticket.id, 7)!, publicFile = path.join(dir, ticket.id + ".json");
    if (!swapped) fs.writeFileSync(publicFile, "different ticket");
    const fault = io(t, dir, () => true, () => {
      if (swapped) { fs.unlinkSync(publicFile); fs.writeFileSync(publicFile, "different ticket"); }
    });
    assert.throws(() => handoffs.release(claim, false), /injected private filesystem detail/);
    assert.equal(fault.fired(), 1);
    assert.equal(fs.readFileSync(publicFile, "utf8"), "different ticket");
    assert.ok(fs.existsSync(path.join(dir, claim.name)));
    t.mock.restoreAll();
  }
});

for (const stale of [false, true]) {
  test(`CR32: failed undo is reported during ${stale ? "stale" : "direct"} recovery`, t => {
    const h = home(), dir = path.join(h, "handoffs"), now = Date.now();
    const ticket = handoffs.create({ url: "https://example.test/", reason: "captcha" }).ticket!;
    const claim = handoffs.claim(ticket.id, 7)!, publicFile = path.join(dir, ticket.id + ".json");
    const fault = io(t, dir), unlink = fs.unlinkSync; let undoFault = 0;
    t.mock.method(fs, "unlinkSync", (p: fs.PathLike) => {
      if (String(p) === publicFile) { undoFault++; throw new Error("private unlink detail"); }
      unlink(p);
    });
    assert.throws(() => stale ? handoffs.list(7, now + 180_000) : handoffs.release(claim, false), (e: Error) => {
      assert.match(e.message, /duplicate public link could not be removed/);
      assert.match(e.message, /Stop retrying/);
      assert.ok(e.message.includes(publicFile));
      assert.ok(e.message.includes(path.join(dir, claim.name)));
      assert.doesNotMatch(e.message, /private .*detail/);
      return true;
    });
    assert.equal(fault.fired(), 1); assert.equal(undoFault, 1);
    assert.ok(fs.existsSync(publicFile));
    assert.ok(fs.existsSync(path.join(dir, claim.name)), "a second I/O failure leaves the claim intact for manual recovery");
  });
}

for (const problem of ["none", "name taken", "restore rename", "restore sync"] as const) {
  test(`CR33: failed retirement preserves the profile and key (${problem})`, t => {
    home(); const p = profiles.create("retire"), parent = path.dirname(p.folder);
    fs.mkdirSync(path.join(p.folder, "keys"), { mode: 0o700 });
    fs.writeFileSync(path.join(p.folder, "keys", KEY_FILE), "private signing key");
    fs.writeFileSync(path.join(p.folder, "spent-use"), "spent");
    const rename = fs.renameSync; let gone = "", restoreFault = 0;
    t.mock.method(fs, "renameSync", (a: fs.PathLike, b: fs.PathLike) => {
      if (problem === "restore rename" && String(a) === gone) { restoreFault++; throw new Error("private rename detail"); }
      rename(a, b); if (String(a) === p.folder) gone = String(b);
    });
    const fault = io(t, parent, () => !!gone, () => {
      if (problem === "name taken") { fs.mkdirSync(p.folder); fs.writeFileSync(path.join(p.folder, "new-profile"), "new"); }
    });
    if (problem === "restore sync") {
      const sync = fs.fsyncSync;
      t.mock.method(fs, "fsyncSync", (fd: number) => {
        if (fault.fired() && fs.fstatSync(fd).isDirectory()) { restoreFault++; throw new Error("private restore sync detail"); }
        sync(fd);
      });
    }
    assert.throws(() => profiles.remove("retire", { yes: true, deleteKey: true }), (e: Error) => {
      assert.match(e.message, /retirement sync failed/);
      assert.match(e.message, /Nothing was removed/);
      assert.doesNotMatch(e.message, /private .*detail/);
      if (problem === "name taken" || problem === "restore rename") {
        assert.ok(e.message.includes(gone)); assert.match(e.message, /mv .*profiles\/retire-restored/);
      }
      if (problem === "restore sync") assert.match(e.message, /restor.*sync failed/i);
      return true;
    });
    assert.equal(fault.fired(), 1);
    if (problem === "restore rename" || problem === "restore sync") assert.equal(restoreFault, 1);
    const kept = problem === "name taken" || problem === "restore rename" ? gone : p.folder;
    assert.equal(fs.readFileSync(path.join(kept, "keys", KEY_FILE), "utf8"), "private signing key");
    assert.equal(fs.readFileSync(path.join(kept, "spent-use"), "utf8"), "spent");
    assert.ok(fs.existsSync(path.join(kept, "profile.json")));
    if (kept === p.folder) assert.deepEqual(profiles.leftovers(), []);
    if (problem === "name taken") assert.equal(fs.readFileSync(path.join(p.folder, "new-profile"), "utf8"), "new");
  });
}
