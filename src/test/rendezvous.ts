// SPDX-License-Identifier: Apache-2.0
import { inspect } from "node:util";

// A missing fixture event must fail with the operation's reply/error, rather than hang the runner.
export async function waitForEvent<T>(event: Promise<T>, operation: Promise<unknown>, label: string, ms = 5_000): Promise<T> {
  return deadline(Promise.race([
    event,
    operation.then(
      result => { throw new Error(`${label}: operation finished before the event: ${inspect(result)}`); },
      error => { throw new Error(`${label}: operation failed before the event: ${inspect(error)}`); },
    ),
  ]), label, ms);
}
export async function deadline<T>(event: Promise<T>, label: string, ms = 5_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([event, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label}: deadline exceeded after ${ms} ms (operation still pending)`)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

// Releasing before a late request arrives also releases that response; repeated cleanup is harmless.
export function heldResponse() {
  let send: (() => void) | undefined;
  let released = false;
  return {
    hold(fn: () => void) { if (released) fn(); else send = fn; },
    release() { released = true; const fn = send; send = undefined; fn?.(); },
  };
}
