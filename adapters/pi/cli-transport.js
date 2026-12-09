// The one place in this adapter that starts a process: process.execPath plus
// the absolute bin/pi-remote, argv only, with the remote command handed over as
// data.
//
// Remote file content has to survive byte for byte, so stdout is collected as a
// Buffer and stdin is written as a Buffer. Pi's own pi.exec() cannot do either
// (it ignores stdin and decodes stdout as UTF-8 text), which is why the full
// tier spawns the CLI directly instead of going through it. Everything this
// module knows about the remote is what the CLI prints; it never opens a
// connection and never touches the local filesystem.

import { spawn as nodeSpawn } from "node:child_process";
import { constants as osConstants } from "node:os";
import { fileURLToPath } from "node:url";

// Absolute path to the public CLI, resolved relative to this file: never PATH,
// cwd, npm link or a global install.
export const CLI_PATH = fileURLToPath(new URL("../../bin/pi-remote", import.meta.url));

// A single file is transferred in full or not at all; exceeding this is an
// explicit failure, never a silently shortened file.
export const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

// Diagnostics are kept as a tail: the interesting part of a failure is the end.
export const DEFAULT_STDERR_TAIL_BYTES = 64 * 1024;

const KILL_GRACE_MS = 5000;

// argv for one call: node <cli> exec --profile NAME -- <remote argv...>.
// Every element is a separate argv entry and no local shell is involved, so the
// remote command and its arguments reach the remote process exactly as written.
export function buildCliInvocation({
  profile,
  remoteArgv,
  cliPath = CLI_PATH,
  nodePath = process.execPath,
}) {
  return {
    command: nodePath,
    args: [cliPath, "exec", "--profile", profile, "--", ...remoteArgv],
  };
}

// Starts the CLI once and exposes its stdout as an async iterable of Buffers
// plus a `done` promise with the outcome. One call, one process: nothing here
// retries, and killing the local child does not prove anything about the
// remote side.
export function startCli(spawn, invocation, options = {}) {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const stderrTailBytes = options.stderrTailBytes ?? DEFAULT_STDERR_TAIL_BYTES;

  const outcome = {
    code: null,
    stdoutBytes: 0,
    stderrBytes: 0,
    stderr: Buffer.alloc(0),
    truncated: false,
    timedOut: false,
    aborted: false,
    spawnError: null,
  };

  const child = spawn(invocation.command, invocation.args, {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  const queue = [];
  let wake = null;
  let closed = false;
  let settled = false;
  let killTimer;
  let killed = false;
  let settleDone;
  const done = new Promise((resolve) => {
    settleDone = resolve;
  });

  const notify = () => {
    if (!wake) return;
    const resume = wake;
    wake = null;
    resume();
  };

  const stopChild = () => {
    if (killed) return;
    killed = true;
    child.kill("SIGTERM");
    killTimer = setTimeout(() => {
      // `child.killed` only reports that a signal was sent, so check the real state.
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, KILL_GRACE_MS);
  };

  const finish = () => {
    if (settled) return;
    settled = true;
    if (killTimer) clearTimeout(killTimer);
    if (timeoutHandle) clearTimeout(timeoutHandle);
    options.signal?.removeEventListener("abort", onAbort);
    settleDone(outcome);
    notify();
  };

  const onAbort = () => {
    outcome.aborted = true;
    stopChild();
  };

  child.stdout.on("data", (chunk) => {
    if (outcome.truncated) return;
    outcome.stdoutBytes += chunk.length;
    if (outcome.stdoutBytes > maxBytes) {
      outcome.truncated = true;
      stopChild();
      return;
    }
    queue.push(chunk);
    notify();
  });

  child.stderr.on("data", (chunk) => {
    outcome.stderrBytes += chunk.length;
    const merged = Buffer.concat([outcome.stderr, chunk]);
    outcome.stderr =
      merged.length > stderrTailBytes ? merged.subarray(merged.length - stderrTailBytes) : merged;
    // The bash tool merges stderr into its output stream while the command runs.
    options.onStderr?.(chunk);
  });

  child.on("error", (error) => {
    outcome.spawnError = error;
    finish();
  });

  child.on("close", (code, signal) => {
    // A signal-killed child has no exit code; use the shell convention so a kill
    // never reads as success.
    outcome.code = code ?? (signal ? 128 + (osConstants.signals[signal] ?? 0) : null);
    finish();
  });

  let timeoutHandle;
  if (typeof options.timeoutMs === "number" && options.timeoutMs > 0) {
    timeoutHandle = setTimeout(() => {
      outcome.timedOut = true;
      stopChild();
    }, options.timeoutMs);
  }

  if (options.signal) {
    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener("abort", onAbort, { once: true });
  }

  // stdin is always closed: the CLI forwards stdin to the remote command, and a
  // process reading it must see EOF rather than wait for one.
  child.stdin.on("error", () => {
    // EPIPE when the child exits before the payload is written; the exit code
    // and stderr decide what happened.
  });
  child.stdin.end(options.stdin);

  const stdout = {
    [Symbol.asyncIterator]() {
      return this;
    },
    async next() {
      while (true) {
        if (queue.length > 0) return { value: queue.shift(), done: false };
        if (closed || settled) return { value: undefined, done: true };
        await new Promise((resolve) => {
          wake = resolve;
        });
      }
    },
    async return() {
      // A consumer that stops early (an aborted read) ends the local process.
      closed = true;
      stopChild();
      return { value: undefined, done: true };
    },
  };

  return { stdout, done, outcome, child };
}

// Collects the whole run: the bytes on stdout plus the outcome. Used for file
// reads and writes, where a partial transfer is not useful.
export async function runCli(spawn, invocation, options = {}) {
  const cli = startCli(spawn, invocation, options);
  const chunks = [];
  for await (const chunk of cli.stdout) chunks.push(chunk);
  const outcome = await cli.done;
  return { ...outcome, stdout: Buffer.concat(chunks) };
}

export { nodeSpawn as defaultSpawn };
