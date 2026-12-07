// SPDX-License-Identifier: Apache-2.0
// Only hosts/ spacing locks use this protocol; other lockfile.ts users are unchanged.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { performance } from "node:perf_hooks";
import { NOFOLLOW, NONBLOCK, ownFile } from "./store.js";

// Writers hold this lock for milliseconds. Two seconds tolerates overlapping processes without
// turning a stalled writer into an unbounded synchronous wait. A sweep uses a single attempt.
export const SPACING_LOCK_WAIT_MS = 2_000;
// Like owner-less leases: creation may precede writing the pid. Allow a generous minute before
// recovering that exceptional state. A readable living owner is NEVER judged by age.
export const OWNERLESS_LOCK_MS = 60_000;
const held = new Set<string>();
const guards = new Set<string>();
const sleep = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
const gone = (pid: number): boolean => {
  try { process.kill(pid, 0); return false; }
  catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH"; }
};
type Owner = { pid: number; token?: string };
type Record = { owner?: Owner; mtimeMs: number; readAt: number };
function read(file: string): Record | "absent" | undefined {
  const readAt = Date.now();
  let fd: number;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW | NONBLOCK); }
  catch (e) { return (e as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : undefined; }
  let record: Record | undefined;
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return;
    ownFile(fd, file);
    record = { mtimeMs: st.mtimeMs, readAt };
    const text = st.size > 256 ? "" : fs.readFileSync(fd, "utf8");
    try {
      const o = JSON.parse(text);
      if (Number.isSafeInteger(o?.pid) && o.pid > 0) {
        record.owner = { pid: o.pid, token: typeof o.token === "string" ? o.token : undefined };
      }
    } catch { /* incomplete or malformed owner: age only */ }
  } catch { record = undefined; /* I/O failure is unknown, not an owner-less lock */ }
  finally { try { fs.closeSync(fd); } catch { record = undefined; } }
  return record;
}
function stale(record: Record | "absent" | undefined): boolean {
  if (!record || record === "absent") return false;
  // Judge the empty snapshot at the time reading began. A breaker paused AFTER reading a
  // young empty file must not age that snapshot into permission to remove its now-live writer.
  if (!record.owner) return record.readAt - record.mtimeMs > OWNERLESS_LOCK_MS;
  const { pid, token } = record.owner;
  // All spacing-lock users are synchronous. Another token from our own pid that is not in held
  // cannot have a concurrent writer: it is our leftover (for example, a failed release).
  return pid === process.pid ? !token || !held.has(token) : gone(pid);
}

// Serialize BREAKERS only. Publish a nonempty directory with its owner in the child name via
// rename (never a hard link). Removing a known dead owner's unique child then rmdir'ing the
// parent cannot remove a replacement guard: every published replacement is already nonempty.
// This avoids recursively needing another guard to recover a dead recovery guard.
function breakGuard(lock: string): (() => void) | undefined {
  const guard = lock + ".break";
  const token = randomBytes(12).toString("hex");
  const marker = `${process.pid}.${token}`;
  const tmp = `${guard}.${marker}.tmp`;
  try {
    fs.mkdirSync(tmp, { mode: 0o700 });
    fs.mkdirSync(`${tmp}/${marker}`, { mode: 0o700 });
    try { fs.renameSync(tmp, guard); }
    catch {
      const names = fs.readdirSync(guard);
      if (names.length !== 1) return;
      const m = /^(\d+)\.([a-f0-9]{24})$/.exec(names[0]);
      if (!m) return;
      const pid = Number(m[1]);
      if (pid === process.pid ? guards.has(m[2]) : !gone(pid)) return;
      fs.rmdirSync(`${guard}/${names[0]}`);
      try { fs.rmdirSync(guard); } catch { /* a replacement is nonempty: leave it alone */ }
      return;
    }
    guards.add(token);
    return () => {
      try {
        try { fs.rmdirSync(`${guard}/${marker}`); }
        catch (e) {
          // A cleanup retry may find our child already removed. Never remove a replacement parent.
          if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
          throw e;
        }
        try { fs.rmdirSync(guard); } catch { /* another published guard stays */ }
      } finally { guards.delete(token); }
    };
  } catch { return; }
  finally {
    try { fs.rmdirSync(`${tmp}/${marker}`); } catch { /* published or not created */ }
    try { fs.rmdirSync(tmp); } catch { /* published or not created */ }
  }
}

// Refusal does not end a creator's responsibility for its inode. Pin it until guarded
// cleanup settles, with one unref'ed retry at a time, just like refused request leases.
// After any close attempt the descriptor is unusable, even if close throws. A fully
// published owner can instead be identified by its unique token under the breaker guard.
const refused = new Map<string, () => boolean>();
function rememberRefused(lock: string, owner: { fd: number } | { token: string }, release?: () => void): () => boolean {
  let done = false, retryMs = 50;
  let timer: NodeJS.Timeout | undefined;
  const retry = (): false => {
    if (!timer && !done) {
      timer = setTimeout(() => { timer = undefined; clean(); }, retryMs);
      timer.unref();
      retryMs = Math.min(retryMs * 2, 1000);
    }
    return false;
  };
  const clean = (): boolean => {
    if (done) return true;
    try {
      // Finish a failed guard release before taking a fresh guard.
      if (release) { release(); release = undefined; }
      release = breakGuard(lock);
      if (!release) return retry();
      try {
        let named: fs.Stats | undefined;
        try { named = fs.lstatSync(lock); }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
        if (named) {
          let ours: boolean;
          if ("fd" in owner) {
            const opened = fs.fstatSync(owner.fd);
            ours = opened.dev === named.dev && opened.ino === named.ino;
          } else {
            const record = read(lock);
            if (!record) throw new Error("Spacing lock unreadable");
            ours = record !== "absent" && record.owner?.token === owner.token;
          }
          if (ours) fs.rmSync(lock, { force: true });
        }
      } finally { release(); release = undefined; }
    } catch { return retry(); }
    done = true; // absence or a replacement also settles responsibility for our inode
    clearTimeout(timer); timer = undefined;
    refused.delete(lock);
    if ("fd" in owner) try { fs.closeSync(owner.fd); } catch { /* never retry a close attempt */ }
    return true;
  };
  refused.set(lock, clean);
  retry();
  return clean;
}

// Both acquisition and sweeping use this exact recovery rule. All breakers serialize and
// re-read under the guard. A live holder cannot be broken, so it cannot release and be replaced
// between this dead-owner check and removal. A new acquirer can create only AFTER removal.
export function breakSpacingLock(file: string): void {
  const lock = file + ".lock";
  const cleanup = refused.get(lock);
  if (cleanup) { cleanup(); return; }
  if (!stale(read(lock))) return;
  const release = breakGuard(lock);
  if (!release) return;
  try {
    if (stale(read(lock))) fs.rmSync(lock, { force: true });
  } finally { release(); }
}

export function takeSpacingLock(file: string, waitMs = SPACING_LOCK_WAIT_MS): string | null {
  const lock = file + ".lock";
  const cleanup = refused.get(lock);
  if (cleanup && !cleanup()) return null;
  const token = randomBytes(12).toString("hex");
  const until = performance.now() + waitMs;
  for (;;) {
    let fd: number | undefined, release: (() => void) | undefined;
    const started = Date.now();
    try {
      fd = fs.openSync(lock, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, 0o600);
      const data = JSON.stringify({ pid: process.pid, token });
      if (fs.writeSync(fd, data) !== Buffer.byteLength(data)) throw new Error("Incomplete spacing lock");
      // Before a minute has elapsed since exclusive creation, nobody may break this owner-less
      // file; after publication its live pid protects it. Only a creator paused for a minute
      // needs extra filesystem work. It must validate under the breaker guard: otherwise a
      // breaker that just read the old empty file could unlink it AFTER our identity check.
      if (Date.now() - started >= OWNERLESS_LOCK_MS) {
        release = breakGuard(lock);
        if (!release) throw new Error("Spacing lock recovery busy");
        try {
          const opened = fs.fstatSync(fd), named = fs.lstatSync(lock);
          if (opened.dev !== named.dev || opened.ino !== named.ino) throw new Error("Spacing lock replaced");
        } finally { release(); release = undefined; }
      }
      const closing = fd;
      fd = undefined;
      try { fs.closeSync(closing); }
      catch {
        rememberRefused(lock, { token }, release)();
        return null;
      }
      held.add(token);
      return token;
    } catch (e) {
      if (fd !== undefined) {
        // The cleanup now owns the descriptor, including after this call returns failure.
        rememberRefused(lock, { fd }, release)();
        return null;
      }
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return null;
      try { breakSpacingLock(file); } catch { /* busy or unreadable: refuse after the bound */ }
    }
    if (performance.now() >= until) return null;
    sleep();
  }
}
export function releaseSpacingLock(file: string, token: string): void {
  const lock = file + ".lock";
  try {
    // A token read also protects against a replaced file (including owner-side changes). Within
    // the protocol, a live holder cannot be replaced, so no recovery guard is needed on release.
    const record = read(lock);
    if (!record) throw new Error("Spacing lock unreadable");
    if (record !== "absent" && record.owner?.token === token) fs.rmSync(lock, { force: true });
  } catch (e) {
    // The release is unfinished. Retry later under the breaker guard, once per call.
    rememberRefused(lock, { token });
    throw e;
  } finally { held.delete(token); }
}
