// SPDX-License-Identifier: Apache-2.0
// N-06 (v0.5.1): default politeness shared across processes. Each site (origin) has a small spacing file
// in the shared hosts/ folder at the store root, holding the earliest time the next request to it may
// start. A request reserves its slot under a short exclusive lock with a pid and token; a living
// holder keeps exclusion, so the CLI and the MCP server running side by side space their requests
// to one site as one queue does. Private calls and previews share this minimal politeness state too.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { loadChoice } from "./config.js";
import { FetchError, Refused } from "./errors.js";
import { holdLease } from "./lifetime.js";
import { breakSpacingLock, releaseSpacingLock, takeSpacingLock } from "./spacinglock.js";
import { releaseLock, takeLock } from "./ownedlock.js";
import { currentReadOnly } from "./safety.js";
import { NOFOLLOW, NONBLOCK, ensureRoot, isPrivate, ownFile, readRoot, rootDir, sha256, checkSub, mkdirOne } from "./store.js";

export const sharesSpacing = (): boolean => (!isPrivate() && !currentReadOnly()) || loadChoice("private_spacing") === "shared";

export const HOSTS = "hosts";
export const DEFAULT_SPACING_MS = 1_000;

// The least time between two requests to one site. One second by default; TIRESIAS_HOST_SPACING_MS
// changes it only under Node's test runner (the suite reads its own local servers many times a second).
export function spacingMs(): number {
  const v = process.env.TIRESIAS_HOST_SPACING_MS;
  if (process.env.NODE_TEST_CONTEXT && v !== undefined && /^\d{1,6}$/.test(v)) return Number(v);
  return DEFAULT_SPACING_MS;
}

const fileOf = (dir: string, origin: string) => path.join(dir, sha256(origin).slice(0, 32));

// A local spacing failure must pass through robots fetching instead of becoming a cached site denial.
export class SpacingError extends FetchError {
  constructor(message = "Shared request spacing is unavailable because hosts/ cannot be used. Restore hosts/ as a plain writable folder in the Tiresias store, then try again.") {
    super(message, "network");
  }
}
// Only an unshared reader may proceed without hosts/. Damage or a failed creation must never
// silently split the shared queue into separate process clocks.
function spacingDir(writer: boolean): string | null {
  try {
    const root = writer ? ensureRoot() : readRoot();
    if (!root) return null;
    const dir = path.join(root, HOSTS);
    if (!checkSub(dir)) {
      if (!writer) return null;
      mkdirOne(dir);
      if (!checkSub(dir)) throw new SpacingError();
    }
    if (writer) fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
    return dir;
  } catch {
    throw new SpacingError();
  }
}

// The earliest start the shared file allows for a request wanting `spacing` ms: after the next slot the
// last reservation left, AND `spacing` after that reservation's own start (Codex round 69: a 1-second
// reservation must not let a 30-second Crawl-delay request start a second later).
// The spacing file, read safely (no links, no blocking, a regular file of ours, at most 256 bytes).
export interface SpacingStamp { last: number; next: number }
// Only failed publications survive their call. No queue cleanup or size limit may discard
// an owed wait. A successful shared reservation after the wait clears the record.
type LocalFailure = SpacingStamp;
const localFailures = new Map<string, LocalFailure>();
// Failed deadlines only rise while a local record survives. A successful publication
// can undo its own increase, but that increase never produced a warning.
const warnedPublications = new Map<string, number>();
function rememberPublication(origin: string, last: number, next: number): LocalFailure {
  const previous = localFailures.get(origin);
  const pending = { last: Math.max(previous?.last ?? 0, last), next: Math.max(previous?.next ?? 0, next) };
  localFailures.set(origin, pending); // before any fallible shared-storage work
  return pending;
}
function publicationWarning(origin: string, pending: LocalFailure): void {
  const warned = warnedPublications.get(origin);
  if (warned !== undefined && warned >= pending.next) return;
  const file = fileOf(path.join(rootDir(), HOSTS), origin); // path only; no disk check
  const date = new Date(pending.next);
  const at = Number.isFinite(date.getTime()) ? date.toISOString() : "an unrepresentable time far in the future";
  process.stderr.write(`Warning: Tiresias could not save the wait for ${origin} in ${JSON.stringify(file)}. Tiresias itself will keep waiting until ${at}. Other Tiresias processes and later runs may not know about this wait and could contact the site early. Pause other requests to ${origin} until ${at}.\n`);
  warnedPublications.set(origin, pending.next);
}
function publishedLocally(origin: string, previous: LocalFailure | undefined): void {
  // A later publication merges the failed information, but admission must still honour it
  // (including a larger next spacing) until a shared reservation succeeds after expiry.
  if (previous) localFailures.set(origin, previous);
  else {
    localFailures.delete(origin);
    warnedPublications.delete(origin);
  }
}
// Five minutes (also ACTIVE_STALE_MS) is comfortably beyond the queue's 30-second wait
// and ordinary one-second spacing. Recovery is only attempted by a shared writer under its lock.
const DAMAGED_RECOVERY_MS = 300_000;
// Allow a one-second clock/rounding discrepancy, not a future completion or reserved future turn.
const LAST_SLACK_MS = 1_000;
const MAX_DATE_MS = 8_640_000_000_000_000;
type SpacingRead =
  | { kind: "absent" }
  | { kind: "valid"; stamp: SpacingStamp }
  | { kind: "damaged"; mtimeMs: number; directory?: boolean }
  | { kind: "unavailable" };
function readSpacing(file: string): SpacingRead {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW | NONBLOCK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { kind: "absent" };
    if (code === "ELOOP") {
      // Only the exceptional link case needs another filesystem call. Never follow it.
      try { return { kind: "damaged", mtimeMs: fs.lstatSync(file).mtimeMs }; } catch { /* unknown */ }
    }
    return { kind: "unavailable" };
  }
  let result: SpacingRead;
  try {
    const st = fs.fstatSync(fd);
    const damaged: SpacingRead = { kind: "damaged", mtimeMs: st.mtimeMs, directory: st.isDirectory() };
    if (!st.isFile()) result = damaged;
    else {
      // Ownership failures are unavailable: automatic replacement must not bypass ownership.
      ownFile(fd, file);
      if (st.size > 256) result = damaged;
      else {
        const content = fs.readFileSync(fd, "utf8");
        if (Buffer.byteLength(content) > 256) result = damaged;
        else {
          let o;
          try { o = JSON.parse(content); } catch { /* malformed JSON */ }
          const last = o?.last, next = o?.next;
          // Crawl-delay has no numeric cap today. Preserve every finite, representable deadline,
          // even a very long one; beyond JavaScript's date range there is no usable wait deadline.
          // Compare to this record's mtime too: aging a file must never turn a valid long wait into damage.
          result = typeof last === "number" && typeof next === "number" &&
            Number.isFinite(last) && Number.isFinite(next) && Math.abs(last) <= MAX_DATE_MS &&
            Math.abs(next) <= MAX_DATE_MS && next - st.mtimeMs <= MAX_DATE_MS &&
            last <= Date.now() + LAST_SLACK_MS
            ? { kind: "valid", stamp: { last, next } } : damaged;
        }
      }
    }
  } catch {
    // ENOENT after open is also unknown, not permission to replace the file.
    result = { kind: "unavailable" };
  }
  try { fs.closeSync(fd); } catch { result = { kind: "unavailable" }; }
  return result;
}
function spacingRefusal(origin: string, file: string, record: Exclude<SpacingRead, { kind: "valid" } | { kind: "absent" }>): SpacingError {
  if (record.kind === "unavailable") return new SpacingError(`Tiresias stopped this request to ${origin} because the disk could not read the site's spacing record ${JSON.stringify(file)}. Tiresias will leave it unchanged and try reading it again on the next request.`);
  const at = new Date(record.mtimeMs + DAMAGED_RECOVERY_MS).toISOString();
  return new SpacingError(`Tiresias stopped this request to ${origin} because the site's spacing record ${JSON.stringify(file)} is damaged. Tiresias will replace it by itself on the next shared request at or after ${at}, if it stays untouched. You do not need to do anything.`);
}
function readNext(file: string, spacing: number, origin: string): number {
  const record = readSpacing(file);
  if (record.kind === "damaged" || record.kind === "unavailable") throw spacingRefusal(origin, file, record);
  const { last, next } = record.kind === "valid" ? record.stamp : { last: 0, next: 0 };
  return Math.max(next, last ? last + spacing : 0);
}

// All stamp publishers use the same checked replacement. A failed write or close must
// leave the old record in place. Cleanup cannot hide the failure or bypass lock release.
function replaceSpacing(file: string, stamp: SpacingStamp, directory = false): string | undefined {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  let created = false;
  let saved: string | undefined;
  try {
    const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, 0o600);
    created = true;
    try {
      const data = JSON.stringify({ v: 1, last: stamp.last, next: stamp.next });
      if (fs.writeSync(fd, data) !== Buffer.byteLength(data)) throw new Error("Incomplete spacing record");
    } finally {
      fs.closeSync(fd);
    }
    // A directory cannot be overwritten by rename. Preserve its contents beside the
    // record rather than deleting owner data; only damaged-record recovery uses this.
    if (directory) {
      saved = `${tmp}.damaged`;
      fs.renameSync(file, saved);
    }
    try { fs.renameSync(tmp, file); }
    catch (e) {
      if (saved) fs.renameSync(saved, file);
      throw e;
    }
    return saved;
  } catch (e) {
    if (created) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* publication still failed */ }
    }
    throw e;
  }
}
function publicationRefusal(origin: string, file: string): SpacingError {
  return new SpacingError(`Tiresias stopped this request to ${origin} because the disk could not save or finish updating the site's spacing record ${JSON.stringify(file)}. Nothing was sent. Check that the disk has free space and is working, then try again. Tiresias will try saving this site's turn again on the next request.`);
}

// Reserve the next slot for `origin` with `spacing` ms between starts and return when it begins (epoch
// ms). `earliest` is this process's own earliest time. An unusable hosts/ refuses the request.
// `whenReady` leaves a future slot unclaimed so a cancelled wait moves nothing.
export function reserve(origin: string, spacing: number, earliest: number, whenReady = false, pass?: SpacingStamp): number {
  let now = Date.now();
  const local = localFailures.get(origin);
  const localNext = local ? Math.max(local.next, local.last ? local.last + spacing : 0) : 0;
  // This memory-only check precedes even a robots pass or private/unshared decision.
  if (whenReady && localNext > now) return Math.max(localNext, earliest);
  const writer = sharesSpacing();
  const dir = spacingDir(writer);
  if (!writer) {
    const file = dir ? fileOf(dir, origin) : undefined;
    const slot = Math.max(now, localNext, pass ? 0 : earliest, file ? readNext(file, spacing, origin) : 0);
    return slot;
  }
  if (!dir) throw new SpacingError();
  const file = fileOf(dir, origin);
  const held = takeSpacingLock(file);
  if (!held) throw new SpacingError(`Tiresias stopped this request to ${origin} because another Tiresias process is updating this site's spacing, or the disk could not save this site's turn. Nothing was sent. Try again; Tiresias will wait briefly for the other process and recover a stopped process's lock by itself.`);
  now = Date.now();
  let reserved = false;
  let failed = false;
  try {
    // The active lease is still held. Only an exact, safely read completion stamp can be waived.
    // One read also serves the exact robots-pass check; no extra ordinary-path filesystem work.
    const record = readSpacing(file);
    if (record.kind === "unavailable" || (record.kind === "damaged" && now < record.mtimeMs + DAMAGED_RECOVERY_MS)) {
      throw spacingRefusal(origin, file, record);
    }
    const { last, next } = record.kind === "valid" ? record.stamp : { last: 0, next: 0 };
    const waive = pass && record.kind === "valid" && record.stamp.last === pass.last && record.stamp.next === pass.next;
    const slot = Math.max(localNext, waive ? now : Math.max(now, earliest, next, last ? last + spacing : 0));
    if (whenReady && slot > now) return slot;
    let saved: string | undefined;
    try {
      saved = replaceSpacing(file, { last: slot, next: slot + spacing }, record.kind === "damaged" && record.directory);
    } catch {
      if (record.kind === "damaged") throw new SpacingError(`Tiresias stopped this request to ${origin} because it could not replace the damaged spacing record ${JSON.stringify(file)}. Tiresias will try again on the next shared request. You do not need to do anything.`);
      throw publicationRefusal(origin, file);
    }
    if (record.kind === "damaged") process.stderr.write(`Warning: Tiresias replaced the damaged spacing record for ${origin} at ${JSON.stringify(file)} after it was untouched for five minutes. This request now follows a fresh spacing record.${saved ? ` The old folder and its contents are saved at ${JSON.stringify(saved)}.` : ""}\n`);
    reserved = true;
    return slot;
  } catch (e) {
    failed = true;
    throw e;
  } finally {
    // Release registers its own retry; preserve an earlier refusal from the body.
    try { releaseSpacingLock(file, held); } catch { if (!failed) throw publicationRefusal(origin, file); }
    if (reserved && local && localNext <= now) {
      localFailures.delete(origin);
      warnedPublications.delete(origin);
    }
  }
}

// One request at a time across processes too (Codex round 75): while a request to a site is being
// answered, a small "active" file (the owner's pid and the time) sits beside its spacing file; others wait
// until it is gone. A file whose process is gone, or that is older than a call can live (75 s), is broken.
// Private calls and previews share it by default; unshared calls wait without writing. Unusable hosts/ stops the request.
// v0.6 (coordinator's decision after Codex round 8): a lease is NEVER taken from a live process, however old it
// is; a lease whose process is gone is stale at once. Only a lease whose owner cannot be told (no process id) is
// judged by age, after this long (longer than any holder can live: a background job lasts up to 240 seconds).
// Residual, accepted and told to the user when a wait gives up: if an unrelated program reuses the process
// number, the site stays blocked until that program ends or the daily cleanup clears the lease file.
export const ACTIVE_STALE_MS = 300_000;
// How long a request waits for another live process's lease before giving up with that explanation.
// TIRESIAS_LEASE_WAIT_MS changes it only under Node's test runner.
export function leaseWaitMs(): number {
  const v = process.env.TIRESIAS_LEASE_WAIT_MS;
  if (process.env.NODE_TEST_CONTEXT && v !== undefined && /^\d{1,6}$/.test(v)) return Number(v);
  return 50_000;
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
};
// v0.6 (Codex round 10): ONE bounded reader for lease metadata: no links followed, no blocking (a FIFO), a
// regular file of ours, at most 256 bytes. Cleanup distinguishes absence from an unknown read.
type LeaseMeta = { pid?: number; token?: string };
function readLease(f: string): LeaseMeta | "absent" | undefined {
  let fd: number;
  try {
    fd = fs.openSync(f, fs.constants.O_RDONLY | NOFOLLOW | NONBLOCK);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : undefined;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 256) return undefined;
    ownFile(fd, f);
    const o = JSON.parse(fs.readFileSync(fd, "utf8"));
    const pid = Number(o?.pid);
    return { pid: Number.isSafeInteger(pid) && pid > 0 ? pid : undefined, token: typeof o?.token === "string" ? o.token : undefined };
  } catch {
    return undefined;
  } finally {
    try { fs.closeSync(fd); } catch { return undefined; /* unknown: no token authorizes removal */ }
  }
}
export function readLeaseMeta(f: string): LeaseMeta | undefined {
  const record = readLease(f);
  return record === "absent" ? undefined : record;
}
// Read like every store file (Codex round 84): no links followed, no blocking (a FIFO), a regular file of
// ours, a few bytes at most. Anything else at that name is not a lease and counts as stale (removable).
function activeStale(f: string): boolean | "absent" {
  const readAt = Date.now();
  let fd: number;
  try {
    fd = fs.openSync(f, fs.constants.O_RDONLY | NOFOLLOW | NONBLOCK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return "absent"; // retry creation; never authorize deletion
    return code === "ELOOP"; // a link is not a lease; all other failures are unknown
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 256) return true;
    try {
      ownFile(fd, f);
    } catch {
      return false; // ownership/read failure is unknown, never permission to remove
    }
    let pid = NaN;
    try {
      const content = fs.readFileSync(fd, "utf8");
      try { pid = Number(JSON.parse(content)?.pid); } catch { /* malformed: judged by age */ }
    } catch {
      return false; // I/O failure is unknown even for an old lease
    }
    // Judge the empty snapshot at the time reading began. A breaker paused AFTER reading a
    // young empty file must not age that snapshot into permission to remove its now-live writer.
    if (!Number.isSafeInteger(pid) || pid <= 0) return readAt - st.mtimeMs > ACTIVE_STALE_MS;
    return pid !== process.pid && !alive(pid); // never for its age while its process lives
  } catch {
    return false;
  } finally {
    try { fs.closeSync(fd); } catch { /* never delete on a close error */ return false; }
  }
}

// A delay learned from robots.txt reaches other processes too (Codex round 84): the shared file's next
// slot is moved to `until` if later. Shared by default for private calls and previews; no write without the lock.
export function extendNext(origin: string, until: number): boolean {
  if (!sharesSpacing()) return false; // deliberately nothing to publish, not a failure
  // Keep even an overflowing wait, at the largest deadline readSpacing accepts.
  until = Number.isNaN(until) ? MAX_DATE_MS : Math.max(0, Math.min(until, MAX_DATE_MS));
  const previous = localFailures.get(origin);
  const pending = rememberPublication(origin, 0, until);
  let published = false;
  try {
    const r = readRoot();
    const dir = r && checkSub(path.join(r, HOSTS)) ? path.join(r, HOSTS) : null;
    if (dir) {
      const file = fileOf(dir, origin);
      const held = takeSpacingLock(file);
      if (held) {
        try {
          const record = readSpacing(file);
          if (record.kind === "valid" || record.kind === "absent") {
            const { last, next } = record.kind === "valid" ? record.stamp : { last: 0, next: 0 };
            const stamp = { last: Math.max(last, pending.last), next: Math.max(next, pending.next) };
            if (stamp.last > last || stamp.next > next) replaceSpacing(file, stamp);
            published = true;
          }
        } finally {
          releaseSpacingLock(file, held);
        }
      }
    }
  } catch {
    published = false;
  }
  if (published) publishedLocally(origin, previous);
  else publicationWarning(origin, pending); // outside catch: callers must still clean up if logging throws
  return published;
}
// A completion records both the full completion time and the owed deadline. A failed
// publication supplies no shared robots pass, but retains both clocks in this process.
export function noteCompletion(origin: string, t: number, until: number): { published: boolean; stamp?: SpacingStamp } {
  if (!sharesSpacing()) return { published: false };
  const previous = localFailures.get(origin);
  const pending = rememberPublication(origin, t, until);
  let result: { published: boolean; stamp?: SpacingStamp } = { published: false };
  try {
    const r = readRoot();
    const dir = r && checkSub(path.join(r, HOSTS)) ? path.join(r, HOSTS) : null;
    if (dir) {
      const file = fileOf(dir, origin);
      const held = takeSpacingLock(file);
      if (held) {
        try {
          const record = readSpacing(file);
          if (record.kind === "valid" || record.kind === "absent") {
            const { last, next } = record.kind === "valid" ? record.stamp : { last: 0, next: 0 };
            const stamp = { last: Math.max(last, pending.last), next: Math.max(next, pending.next) };
            replaceSpacing(file, stamp);
            result = record.kind === "valid" ? { published: true, stamp } : { published: true };
          }
        } finally {
          releaseSpacingLock(file, held);
        }
      }
    }
  } catch {
    result = { published: false };
  }
  if (result.published) publishedLocally(origin, previous);
  else publicationWarning(origin, pending);
  return result;
}
const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const t = setTimeout(() => (signal.removeEventListener("abort", stop), resolve()), ms);
    const stop = () => (clearTimeout(t), reject(signal.reason));
    signal.addEventListener("abort", stop, { once: true });
  });
// A paused creator may publish a live pid while a recoverer holds the guard. Refusal
// still owes cleanup. Keep its descriptor open so its inode cannot be reused, and
// retry the same guarded cleanup automatically, on later acquisitions and at shutdown.
// Its refused inode and a completed replacement can both owe cleanup at one path.
const refusedActive = new Map<string, Set<() => boolean>>();
function registerActiveCleanup(f: string, clean: () => boolean): void {
  let pending = refusedActive.get(f);
  if (!pending) refusedActive.set(f, pending = new Set());
  pending.add(clean);
}
function forgetActiveCleanup(f: string, clean: () => boolean): void {
  const pending = refusedActive.get(f);
  pending?.delete(clean);
  if (!pending?.size) refusedActive.delete(f);
}
function rememberRefusedActive(f: string, fd: number, guard: string | null): () => boolean {
  let done = false;
  let timer: NodeJS.Timeout | undefined, retryMs = 50;
  const retry = (): false => {
    if (!timer && !done) {
      timer = setTimeout(() => { timer = undefined; clean(); }, retryMs);
      timer.unref(); // owed cleanup must not keep an otherwise finished process alive
      // At most one attempt per second during persistent contention or disk faults,
      // while still settling promptly within shutdown's ten-second grace.
      retryMs = Math.min(retryMs * 2, 1000);
    }
    return false;
  };
  const clean = (): boolean => {
    if (done) return true;
    try {
      // A failed guard release is ours to finish too, before trying a fresh guard.
      if (guard) { releaseLock(f, guard); guard = null; }
      guard = takeLock(f, 0);
      if (!guard) return retry();
      try {
        const opened = fs.fstatSync(fd);
        let named: fs.Stats | undefined;
        try { named = fs.lstatSync(f); }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
        if (named && opened.dev === named.dev && opened.ino === named.ino) fs.rmSync(f, { force: true });
      } finally { releaseLock(f, guard); guard = null; }
    } catch { return retry(); }
    done = true; // absent or replaced also settles our responsibility
    clearTimeout(timer); timer = undefined;
    try { fs.closeSync(fd); } catch { /* cleanup already settled */ }
    forgetActiveCleanup(f, clean);
    forget();
    return true;
  };
  registerActiveCleanup(f, clean);
  // A different request in this process may already hold a replacement at f.
  // Use a separate registry key so settling this refusal cannot forget that holder.
  const forget = holdLease(`${f}.refused-${fd}`, clean);
  return clean;
}
// A complete lease needs only its token: its live pid excludes recovery and replacement.
// Keep release/close-failure cleanup registered until absence or a readable owner settles it.
function activeRemoval(f: string, token: string): () => boolean {
  let done = false, retryMs = 50;
  let timer: NodeJS.Timeout | undefined;
  const clean = (): boolean => {
    if (done) return true;
    try {
      const record = readLease(f);
      if (!record) throw new Error("Request lease unreadable");
      if (record !== "absent" && record.token === token) fs.rmSync(f, { force: true });
    } catch {
      registerActiveCleanup(f, clean);
      if (!timer) {
        timer = setTimeout(() => { timer = undefined; clean(); }, retryMs);
        timer.unref();
        retryMs = Math.min(retryMs * 2, 1000);
      }
      return false;
    }
    done = true;
    clearTimeout(timer); timer = undefined;
    forgetActiveCleanup(f, clean);
    forget();
    return true;
  };
  // Settling an older token must not forget a replacement holder at this path.
  const forget = holdLease(`${f}.token-${token}`, clean);
  return clean;
}
export async function acquireActive(origin: string, signal: AbortSignal, onHeld?: () => void): Promise<() => void> {
  const writer = sharesSpacing();
  // A writer makes hosts/ first, so the very first request to a site holds its lease too.
  const dir = spacingDir(writer);
  if (!dir) return () => {};
  const f = fileOf(dir, origin) + ".active";
  const creationRefusal = () => new SpacingError(`Tiresias stopped this request to ${origin} because the disk could not save or finish saving the file that holds this site's turn, ${JSON.stringify(f)}. Nothing was sent. Check that the disk has free space and is working, then try again. Tiresias will try saving this site's turn again on the next request.`);
  const giveUp = Date.now() + leaseWaitMs();
  for (;;) {
    // Memory-only on the ordinary path. Never overwrite a pending lifetime registration.
    const pending = refusedActive.get(f);
    let unsettled = false;
    // Try every obligation even if an earlier one remains blocked.
    if (pending) for (const clean of pending) if (!clean()) unsettled = true;
    if (unsettled) throw creationRefusal();
    if (writer) {
      try {
        const token = randomBytes(12).toString("hex");
        const started = Date.now();
        const fd = fs.openSync(f, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, 0o600);
        let complete = false, delayed = false, deferred = false;
        let guard: string | null = null;
        try {
          try {
            const data = JSON.stringify({ v: 1, pid: process.pid, time: Date.now(), token });
            if (fs.writeSync(fd, data) !== Buffer.byteLength(data)) throw new Error("Incomplete request lease");
            // Before five minutes have elapsed since exclusive creation, nobody may break this
            // owner-less file; after publication its live pid protects it. Only a creator paused
            // for five minutes needs extra filesystem work. It must validate under the recovery
            // guard: otherwise a recoverer that just read the old empty file could unlink it
            // AFTER our identity check. Keep complete false until the guard is released too.
            if (Date.now() - started >= ACTIVE_STALE_MS) {
              delayed = true;
              guard = takeLock(f, 0);
              if (!guard) throw new Error("Request lease recovery busy");
              try {
                const opened = fs.fstatSync(fd), named = fs.lstatSync(f);
                if (opened.dev !== named.dev || opened.ino !== named.ino) throw new Error("Request lease replaced");
              } finally { releaseLock(f, guard); guard = null; }
            }
            complete = true;
          } catch (e) {
            if (delayed) {
              deferred = true; // cleanup now owns the descriptor, including after refusal
              const clean = rememberRefusedActive(f, fd, guard);
              // Three nonblocking attempts over 20 ms, bounded even if the clock stops.
              // If still busy, an unref'ed backoff timer keeps retrying after refusal.
              for (let attempt = 0; attempt < 3; attempt++) {
                if (attempt) await new Promise<void>(resolve => setTimeout(resolve, 10));
                if (clean()) break;
              }
              throw e;
            }
            // Partial JSON may have no readable token. Always exclude recoverers across
            // the identity check and removal: even a young file can age during a pause.
            // If the guard is unavailable, leave the partial lease for age-based recovery.
            try {
              const g = takeLock(f, 0);
              if (g) {
                try {
                  const opened = fs.fstatSync(fd), named = fs.lstatSync(f);
                  if (opened.dev === named.dev && opened.ino === named.ino) fs.rmSync(f, { force: true });
                } finally { releaseLock(f, g); }
              }
            } catch { /* still refuse if the disk cannot clean up */ }
            throw e;
          } finally {
            if (!deferred) fs.closeSync(fd);
          }
        } catch {
          // A close error can arrive after the descriptor was closed. A complete lease
          // names this living process, so no other process can judge it stale or remove
          // and replace it while we run. The token check proves the file is still ours;
          // nothing else can replace it between that check and removal. No guard is needed.
          if (complete) activeRemoval(f, token)();
          throw creationRefusal();
        }
        // v0.6 (Codex round 7): removed only while it still holds OUR token, so a lease another process took
        // (after ours was judged stale) is never deleted by us, here or by the shutdown cleanup (lifetime.ts).
        const remove = activeRemoval(f, token);
        onHeld?.();
        return () => {
          remove();
        };
      } catch (e) {
        if (e instanceof SpacingError) throw e;
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw new SpacingError();
      }
    } else if (activeStale(f) !== false) return () => {}; // read-only: a stale file is ignored, never removed (round 76)
    // Stale recovery under the per-site lock (Codex round 76): only the process holding the lock may check,
    // remove and replace an abandoned file, so two processes can never both remove and both take it.
    // v0.6 (Codex round 9): the recovery guard is an OWNED lock beside the lease (ownedlock.ts, "<lease>.lock"),
    // never broken for its age, released only by its taker, so a recoverer paused between its check and its delete
    // can never have its guard taken and the replacement lease deleted. One attempt per poll (no blocking wait).
    if (writer && activeStale(f) === true) {
      const g = takeLock(f, 0);
      if (g) {
        try {
          if (activeStale(f) === true) fs.rmSync(f, { force: true }); // only a writer ever recovers (round 77)
        } finally {
          releaseLock(f, g);
        }
        continue;
      }
    }
    if (Date.now() > giveUp) throw new Refused(leaseBusy(f));
    await pause(50, signal);
  }
}
const leasePid = (f: string): number | undefined => readLeaseMeta(f)?.pid;
const leaseBusy = (f: string): string => {
  const pid = leasePid(f);
  return `Another Tiresias process${pid ? ` (process ${pid})` : ""} is in the middle of a request to this site, so this request waited its turn and gave up. If no Tiresias process${pid ? " with that number" : ""} is running, another program has reused the number: the site stays blocked until that program ends or the daily cleanup clears the lease file. To unblock it now, delete ${JSON.stringify(f)}${fs.existsSync(f + ".lock") ? ` and ${JSON.stringify(f + ".lock")}` : ""}.`;
};

// Clear and the daily trim: only expired, valid old spacing records can go, under their lock.
// Spacing locks use the same dead-owner recovery as acquisition, never age takeover of a live pid.
// v0.6 (Codex rounds 9 and 10):
// leases and their recovery guards take part in the lease protocol. A day-old lease is removed only when it is
// stale (its process gone), checked again under its recovery guard. A recovery guard ("<lease>.lock", an owned
// lock) is NEVER removed automatically, like the config lock: a guard left by a process that crashed keeps its
// site's lease until a person deletes it, and a wait that gives up names the file to delete.
export function sweepHosts(now = Date.now()): void {
  const r = readRoot();
  if (!r) return;
  const dir = path.join(r, HOSTS);
  try {
    if (!checkSub(dir)) return;
    for (const n of fs.readdirSync(dir)) {
      const f = path.join(dir, n);
      try {
        if (n.endsWith(".lock") && !n.endsWith(".active.lock")) {
          breakSpacingLock(f.slice(0, -5));
          continue;
        }
        const st = fs.lstatSync(f);
        if (!st.isFile() || now - st.mtimeMs <= 86_400_000) continue;
        if (n.endsWith(".active.lock")) continue; // a recovery guard: only its taker or a person removes it
        if (n.endsWith(".active")) {
          const g = takeLock(f, 0);
          if (!g) continue;
          try {
            if (activeStale(f) === true) fs.rmSync(f, { force: true });
          } finally {
            releaseLock(f, g);
          }
        } else if (!n.includes(".")) {
          const held = takeSpacingLock(f, 0);
          if (!held) continue;
          try {
            // Re-read age AND contents after taking the lock: a refresh since the directory
            // scan must survive, as must long Crawl-delays and damaged/unreadable records.
            const current = fs.lstatSync(f);
            const record = readSpacing(f);
            if (now - current.mtimeMs > 86_400_000 && record.kind === "valid" &&
                record.stamp.next <= now && record.stamp.last <= now) fs.rmSync(f, { force: true });
          } finally { releaseSpacingLock(f, held); }
        } else if (n.endsWith(".tmp")) fs.rmSync(f, { force: true });
      } catch {
        // gone meanwhile
      }
    }
  } catch {
    // housekeeping never fails a call
  }
}
