// pi-remote command line front end (Windows side).
//
// Reads the profile from config.toml beside this package (or the file named by
// PI_REMOTE_CONFIG) and dispatches to its WSL or native Windows backend.

import { spawn as nodeSpawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { loadConfig, resolveProfile } from "./config.js";
import { CliError, UsageError } from "./errors.js";
import { runNative } from "./native.js";
import { buildWslArgs, exitCodeFor, runWsl } from "./wsl.js";

export const DEFAULT_CORE_SCRIPT = fileURLToPath(
  new URL("../wsl/pi-remote-core", import.meta.url),
);

const COMMANDS = new Set(["start", "status", "watch", "exec", "stop"]);

const USAGE = `pi-remote - one reusable SSH connection (WSL by default, native on Windows x64)

Usage:
  pi-remote start  [--profile NAME] [--persist TIME]
  pi-remote status [--profile NAME]
  pi-remote watch  [--profile NAME]
  pi-remote exec   [--profile NAME] [--] COMMAND [ARG...]
  pi-remote stop   [--profile NAME]
  pi-remote --help

Commands:
  start    Open the SSH connection and return when ready. Requires an interactive terminal.
  status   Report whether the master is alive. Exit 0 when alive, non-zero
           otherwise. On WSL: 1 when there is no channel, ssh's code when it fails.
  watch    Native only: observe the session. Ctrl+C requests a disconnect.
  exec     Run one command through the existing master; exit with its status.
  stop     Ask the master to exit.

Options:
  --profile NAME   Profile from config.toml beside the package.
                   Default: default_profile, or the only defined profile.
  --persist TIME   start only. ssh ControlPersist value; default from the
                   profile, otherwise 30m. ssh time format, e.g. 30s, 1h30m, 1d.

Semantics:
  persist is an idle timeout, not a deadline: continuous use keeps one
  connection alive all day. A running master cannot change it - stop, then
  start. status reports alive/dead only; ssh exposes no remaining-time value.

  exec takes its command from argv only. Stdin is never parsed as a command;
  it is forwarded verbatim to the remote command, so binary payloads survive.
  exec never opens a connection: it needs a running master and fails with the
  remote exit code and stderr intact instead of reconnecting. Exit code 255 is
  ambiguous: ssh could not use the channel (the master may be gone, or ssh
  itself failed), or the remote command itself exited 255, because ssh forwards
  the remote status unchanged - so it does not prove which, nor whether the
  command ran, and it must not be retried automatically.

  start refuses to run without a TTY because the password prompt needs one.
  exec has no authentication path; run start yourself in a Windows terminal.

  only start reads the profile's known_hosts file. WSL converts its Windows
  path; the native backend uses the Windows path directly.

  Exposed commands are not a permission boundary: exec runs with the full
  rights of the SSH account behind the profile.

Config: config.toml beside this package (override with PI_REMOTE_CONFIG).
Set backend = "native" in a profile to use the packaged Windows x64 helper.
Omitting backend or setting backend = "wsl" selects WSL.
Format and hardening notes: see README.md.
`;

// Overrides the kernel script path for the manual no-network TTY probe; see
// README.md. Left unset in normal use.
export const CORE_SCRIPT_ENV = "PI_REMOTE_CORE_SCRIPT";

export function parseInvocation(argv) {
  const args = [...argv];
  if (args.length === 0) {
    throw new UsageError("missing command");
  }
  const command = args.shift();
  if (command === "--help" || command === "-h" || command === "help") {
    return { help: true };
  }
  if (!COMMANDS.has(command)) {
    throw new UsageError(`unknown command '${command}'`);
  }

  const parsed = { help: false, command, profile: null, persist: null, execArgv: null };
  const rest = [];
  let terminated = false;

  while (args.length > 0) {
    const arg = args.shift();
    if (terminated) {
      rest.push(arg);
      continue;
    }
    if (arg === "--") {
      terminated = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      return { help: true };
    }
    if (arg === "--profile") {
      parsed.profile = takeValue(args, "--profile");
      continue;
    }
    if (arg === "--persist") {
      if (command !== "start") {
        throw new UsageError(`--persist is only valid for 'start'`);
      }
      parsed.persist = takeValue(args, "--persist");
      continue;
    }
    if (!arg.startsWith("-")) {
      if (command !== "exec") {
        throw new UsageError(`unexpected argument '${arg}' for '${command}'`);
      }
      // The first non-option token starts the command; everything after it
      // belongs to the command, so remote flags such as `--profile` survive.
      rest.push(arg);
      terminated = true;
      continue;
    }
    throw new UsageError(`unknown option '${arg}' for '${command}'`);
  }

  if (command === "exec") {
    if (rest.length === 0) {
      throw new UsageError(
        "exec requires a command: pi-remote exec --profile <name> -- <command> [args...]",
      );
    }
    parsed.execArgv = rest;
  }

  return parsed;
}

function takeValue(args, option) {
  if (args.length === 0) {
    throw new UsageError(`${option} requires a value`);
  }
  const value = args.shift();
  if (value === "") {
    throw new UsageError(`${option} requires a non-empty value`);
  }
  return value;
}

export function buildCoreArgs(invocation, profile) {
  const args = [
    invocation.command,
    "--profile",
    profile.name,
    "--user",
    profile.user,
    "--host",
    profile.host,
    "--port",
    String(profile.port),
  ];
  // Only `start` needs the Windows known_hosts file (and its WSL conversion).
  if (profile.knownHosts) {
    args.push("--known-hosts-win", profile.knownHosts);
  }
  if (profile.wslDistribution) {
    args.push("--expect-distribution", profile.wslDistribution);
  }
  if (invocation.command === "start") {
    args.push("--persist", invocation.persist ?? profile.persist);
  }
  if (invocation.command === "exec") {
    args.push("--", ...invocation.execArgv);
  }
  return args;
}

export async function main(argv, deps = {}) {
  const env = deps.env ?? process.env;
  const spawn = deps.spawn ?? nodeSpawn;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;

  let invocation;
  try {
    invocation = parseInvocation(argv);
  } catch (err) {
    return reportError(err, stderr);
  }
  if (invocation.help) {
    stdout.write(USAGE);
    return 0;
  }

  try {
    const config = loadConfig(env);
    const profile = resolveProfile(config, invocation.profile, {
      requireKnownHosts: invocation.command === "start",
    });
    if (profile.backend === "native") {
      return await runNative(invocation, profile.name, config.path, {
        env, spawn, probe: deps.nativeProbe, platform: deps.platform, arch: deps.arch,
      });
    }
    if (invocation.command === "watch") {
      throw new UsageError("'watch' is only supported by the native backend; this profile uses WSL");
    }
    const args = buildWslArgs({
      distribution: profile.wslDistribution,
      coreScriptWinPath: deps.coreScriptPath ?? env[CORE_SCRIPT_ENV] ?? DEFAULT_CORE_SCRIPT,
      coreArgs: buildCoreArgs(invocation, profile),
    });
    const result = await runWsl(spawn, args, { stdio: deps.wslStdio ?? "inherit" });
    return exitCodeFor(result, {
      distribution: profile.wslDistribution,
      profileName: profile.name,
      stderr,
    });
  } catch (err) {
    return reportError(err, stderr);
  }
}

function reportError(err, stderr) {
  if (err instanceof CliError) {
    stderr.write(`pi-remote: ${err.message}\n`);
    if (err instanceof UsageError) {
      stderr.write("pi-remote: run 'pi-remote --help' for usage.\n");
    }
    return err.exitCode;
  }
  stderr.write(`pi-remote: unexpected error: ${err && err.message ? err.message : String(err)}\n`);
  return 1;
}

