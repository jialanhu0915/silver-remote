// Windows -> WSL bridge.
//
// Every call is `spawn("wsl.exe", argv, { shell: false })`: no PowerShell or
// cmd.exe string is ever assembled, so spaces, quotes and UTF-8 in paths and
// commands reach WSL as distinct argv entries.
//
// The WSL kernel script lives on the Windows filesystem, so it is resolved to a
// WSL path with wslpath inside the same WSL invocation that runs it. That keeps
// one spawn per command and needs no path cache.

import { CliError } from "./errors.js";

export const WSL_EXE = "wsl.exe";

// wsl.exe reports its own fatal errors as 0xFFFFFFFF (observed on Windows for
// `--distribution <missing>`); Node surfaces that as an unsigned 32-bit value.
const WSL_FAILURE = 4294967295;

export const CORE_INVOKE_SCRIPT =
  'core=$1; shift; ' +
  'resolved=$(wslpath -u -- "$core") || { printf "pi-remote: cannot resolve %s inside WSL\\n" "$core" >&2; exit 127; }; ' +
  'exec bash "$resolved" "$@"';

export function buildWslArgs({ distribution, coreScriptWinPath, coreArgs }) {
  const args = [];
  if (distribution) args.push("--distribution", distribution);
  args.push(
    "--exec",
    "bash",
    "-c",
    CORE_INVOKE_SCRIPT,
    // $0 for the wrapper, then its argv.
    "pi-remote-core",
    coreScriptWinPath,
    ...coreArgs,
  );
  return args;
}

// wsl.exe prints its own diagnostics as UTF-16LE by default, which shows up as
// NUL-laced mojibake. WSL_UTF8=1 switches only those messages to UTF-8; the
// bytes of the command it runs are untouched. An explicit user value wins.
const WSL_ENV = { WSL_UTF8: process.env.WSL_UTF8 ?? "1" };

export function runWsl(spawn, args, { stdio = "inherit" } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(WSL_EXE, args, { shell: false, stdio, env: { ...process.env, ...WSL_ENV } });
    } catch (err) {
      reject(new CliError(`cannot run ${WSL_EXE}: ${err.message}`));
      return;
    }

    let settled = false;
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      if (err && err.code === "ENOENT") {
        reject(new CliError(`cannot run ${WSL_EXE}: not found. Install WSL and make sure wsl.exe is on PATH.`));
        return;
      }
      reject(new CliError(`cannot run ${WSL_EXE}: ${err && err.message ? err.message : String(err)}`));
    });
    child.on("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      resolve({ code, signal });
    });
  });
}

export function isWslFailure(code) {
  return code === WSL_FAILURE || code === -1;
}

// Map a completed WSL invocation to the CLI exit code, with an actionable hint
// for failures that wsl.exe itself reports. The hint never falls back to another
// distribution: a wrong `wsl_distribution` fails, it does not switch.
export function exitCodeFor({ code, signal }, { distribution, profileName, stderr }) {
  if (signal) {
    stderr.write(`pi-remote: wsl.exe terminated by signal ${signal}\n`);
    return 1;
  }
  if (typeof code !== "number") return 1;
  if (code === 0) return 0;
  if (isWslFailure(code)) {
    const target = distribution
      ? `--distribution ${JSON.stringify(distribution)}`
      : "the WSL default distribution";
    stderr.write(
      `pi-remote: wsl.exe failed (exit ${code}) for ${target}. ` +
        `Check that the distribution exists and is not stopped: wsl.exe --list --quiet\n`,
    );
    if (profileName) {
      stderr.write(
        `pi-remote: profile '${profileName}' was not changed and no other distribution was tried.\n`,
      );
    }
    return 1;
  }
  return code;
}
