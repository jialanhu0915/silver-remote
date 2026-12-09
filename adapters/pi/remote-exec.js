// Stage 2B/3: the Pi extension's --remote decision and its two tiers.
//
// Everything that can be checked without Pi lives here; adapters/pi/index.js is
// the thin entry that supplies Pi's own tool factories, exec and truncation
// APIs and calls registerSilverPiRemote().
//
// This module imports nothing from the project's src/ and nothing from Pi. The
// adapter is only a caller of the public Windows CLI: it never reads a profile,
// never invokes wsl.exe or ssh, and never starts, stops or retries a
// connection. It also owns no target identity - the profile name is whatever
// the CLI resolves at call time.

import { CLI_PATH } from "./cli-transport.js";
import {
  FULL_TIER,
  NOT_PROXIED_LOCAL_TOOLS,
  RemotePathError,
  fullStatusText,
  fullSystemPromptSection,
  registerFullRemote,
  resolveRemoteCwd,
  summarizeFullSession,
} from "./remote-full.js";

// Absolute path to the public CLI, resolved relative to this file. The tool
// never relies on PATH, cwd, npm link or a global install.
export const PI_REMOTE_CLI_PATH = CLI_PATH;

// The tiers this stage implements. 'browse' belongs to a later stage, so every
// other value is refused instead of being approximated.
export const SUPPORTED_TIERS = ["exec", FULL_TIER];

export const DEFAULT_TIMEOUT_SECONDS = 300;

// argv for one call: node <cli> exec --profile NAME -- sh -c COMMAND.
// Every element is a separate argv entry and no local shell is involved, so the
// command string is passed through untouched and reaches the remote shell as
// written. `sh -c` is explicit: remote shell syntax is a decision the caller
// makes, not something this adapter applies behind its back.
export function buildExecInvocation({
  profile,
  command,
  cliPath = PI_REMOTE_CLI_PATH,
  // The CLI is a Node script, so it is launched with the Node that runs this
  // process rather than through PATH. A Pi distributed as a compiled single
  // binary has no separate node here; that combination is out of scope.
  nodePath = process.execPath,
}) {
  return {
    command: nodePath,
    args: [cliPath, "exec", "--profile", profile, "--", "sh", "-c", command],
  };
}

// Decides what the flags mean. Never touches configuration: an unrecognised or
// incomplete request is an error, not a reason to fall back to local tools.
// `tier` is echoed back so the caller knows what was asked for even when the
// request is refused.
export function resolveRemoteSelection({ tier, profile, remoteCwd }) {
  const asString = (value) => (value === undefined || value === null ? null : String(value));
  const requested = asString(tier);
  const named = typeof profile === "string" && profile.trim() !== "" ? profile : null;
  const cwd = asString(remoteCwd);

  if (requested === null) {
    if (named !== null) {
      return {
        kind: "error",
        tier: null,
        message:
          "--remote-profile needs --remote exec or --remote full; without a mode this extension stays inactive and nothing runs remotely.",
      };
    }
    if (cwd !== null) {
      return {
        kind: "error",
        tier: null,
        message: "--remote-cwd needs --remote full; without a mode this extension stays inactive.",
      };
    }
    return { kind: "disabled", tier: null };
  }

  if (!SUPPORTED_TIERS.includes(requested)) {
    return {
      kind: "error",
      tier: requested,
      message: `--remote ${requested} is not implemented in this stage: only '--remote exec --remote-profile <name>' and '--remote full --remote-profile <name> --remote-cwd <dir>' are supported (browse and other values belong to a later stage).`,
    };
  }

  if (named === null) {
    return {
      kind: "error",
      tier: requested,
      message: `--remote ${requested} needs an explicit profile name: --remote-profile <name>.`,
    };
  }

  if (requested === "exec") {
    if (cwd !== null) {
      return {
        kind: "error",
        tier: requested,
        message: "--remote-cwd is only valid for --remote full; --remote exec runs its command in the remote shell's own directory.",
      };
    }
    return { kind: "enabled", tier: requested, profile: named };
  }

  // full
  if (cwd === null) {
    return {
      kind: "error",
      tier: requested,
      message:
        "--remote full needs --remote-cwd <absolute POSIX directory>: the remote working directory is never guessed from the local one or from a probe.",
    };
  }
  let resolvedCwd;
  try {
    resolvedCwd = resolveRemoteCwd(cwd);
  } catch (error) {
    if (!(error instanceof RemotePathError)) throw error;
    return { kind: "error", tier: requested, message: `--remote-cwd is not usable: ${error.message}` };
  }
  return { kind: "enabled", tier: requested, profile: named, remoteCwd: resolvedCwd };
}

export function resolveTimeoutSeconds(value) {
  return Number.isInteger(value) && value >= 1 ? value : DEFAULT_TIMEOUT_SECONDS;
}

// One attempt, never a retry: a failure, a non-zero exit or 255 may still mean
// the remote command ran, so repeating it could repeat its effects. Pi's abort
// signal and this timeout only cancel the local wait.
export async function runRemoteExec({
  exec,
  invocation,
  timeoutSeconds = DEFAULT_TIMEOUT_SECONDS,
  signal,
}) {
  if (signal?.aborted) {
    return {
      started: false,
      timedOut: false,
      aborted: true,
      exitCode: null,
      stdout: "",
      stderr: "",
      outputCapReached: false,
    };
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, Math.max(1, Math.round(timeoutSeconds * 1000)));
  const cancel = () => controller.abort();
  signal?.addEventListener("abort", cancel, { once: true });

  try {
    const result = await exec(invocation.command, invocation.args, { signal: controller.signal });
    return {
      started: true,
      timedOut,
      aborted: !timedOut && controller.signal.aborted,
      exitCode: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
      outputCapReached: result.truncated === true,
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

export function outcomeStatus(outcome) {
  if (outcome.timedOut || outcome.aborted || outcome.outputCapReached) return "indeterminate";
  return outcome.exitCode === 0 ? "ok" : "failed";
}

function streamSection(label, text, truncateTail, maxBytes, maxLines) {
  const truncation = truncateTail(text, { maxBytes, maxLines });
  const body = truncation.content === "" ? "(empty)" : truncation.content;
  const section = `--- ${label} ---\n${body}`;
  if (!truncation.truncated) return section;
  return `${section}\n[${label} truncated: kept the last ${truncation.outputLines}/${truncation.totalLines} lines, ${truncation.outputBytes}/${truncation.totalBytes} bytes]`;
}

// The model-facing text. Section markers keep stdout and stderr apart, the
// header names the target alias and the status, and every unresolved case says
// so instead of guessing. No host or account is written here.
export function formatRemoteExecResult(outcome, options) {
  const { profile, timeoutSeconds, truncateTail, maxBytes, maxLines } = options;
  const status = outcomeStatus(outcome);
  const exit = status === "indeterminate" ? "none" : String(outcome.exitCode);

  const lines = [`[target: ${profile}] status=${status} exit=${exit}`];
  lines.push(streamSection("stdout", outcome.stdout, truncateTail, maxBytes, maxLines));
  lines.push(streamSection("stderr", outcome.stderr, truncateTail, maxBytes, maxLines));

  if (outcome.outputCapReached) {
    lines.push(
      "note: the captured output exceeded the adapter's buffer, so pi terminated the local call; the remote command's outcome is unknown.",
    );
  } else if (outcome.timedOut) {
    lines.push(
      `note: the local wait was cancelled after ${timeoutSeconds}s, so the remote command's outcome is unknown - it may still be running. Nothing was started or stopped on your behalf.`,
    );
  } else if (outcome.aborted) {
    lines.push(
      outcome.started
        ? "note: the turn was cancelled, so the remote command's outcome is unknown - it may still be running. Nothing was started or stopped on your behalf."
        : "note: cancelled before the command started, so nothing ran.",
    );
  } else if (outcome.exitCode === 1) {
    lines.push(
      "note: pi-remote exits 1 for its own runtime failures (missing profile, WSL, no live master) and a remote command can also exit 1; the CLI cannot tell them apart. Nothing is retried.",
    );
  } else if (outcome.exitCode === 255) {
    lines.push(
      "note: 255 is ambiguous over ssh - the master channel may have been unusable, or the remote command itself returned 255 - so it does not prove whether the command ran. Nothing is retried.",
    );
  } else if (status === "failed") {
    lines.push(
      "note: the command exited non-zero. Nothing is retried: a failure can happen after the remote command already changed something.",
    );
  }

  return {
    text: lines.join("\n"),
    details: {
      target: profile,
      status,
      exitCode: status === "indeterminate" ? null : outcome.exitCode,
      timedOut: outcome.timedOut,
      aborted: outcome.aborted,
      started: outcome.started,
      outputCapReached: outcome.outputCapReached,
    },
  };
}

const REMOTE_EXEC_PARAMETERS = {
  type: "object",
  properties: {
    command: {
      type: "string",
      description:
        "Shell command to run on the remote host. It is executed there as `sh -c <command>`, so pipes, globs and redirection are the remote shell's job.",
    },
    timeout_seconds: {
      type: "integer",
      minimum: 1,
      description: `How long to wait locally before giving up. Default ${DEFAULT_TIMEOUT_SECONDS}. A timeout cancels the local wait only; the remote command's fate is unknown.`,
    },
  },
  required: ["command"],
  additionalProperties: false,
};

export function createRemoteExecTool({
  profile,
  exec,
  truncateTail,
  maxBytes,
  maxLines,
  cliPath = PI_REMOTE_CLI_PATH,
  nodePath = process.execPath,
}) {
  return {
    name: "remote_exec",
    label: "Remote Exec",
    description: `Run one shell command on the remote host of the pi-remote profile "${profile}", through the reusable SSH master that holds that connection.\n\nThe command runs there as \`sh -c <command>\`; stdout and stderr come back separately and are truncated to their last ${maxLines} lines or ${maxBytes} bytes. Nothing here starts, stops or reconnects anything: if the master is gone, this fails and a human runs "pi-remote start --profile ${profile}" in an interactive terminal. The profile name is a configuration alias, not a fixed connection identity - it points wherever that profile points now. Failures, non-zero exit codes and 255 are reported as they are and never retried, because a failure does not show whether the command already ran. Exposed commands are not a permission boundary: the command runs with the full rights of the SSH account behind the profile.`,
    promptSnippet:
      "Run a shell command on the remote host through the pi-remote master connection",
    promptGuidelines: [
      "Use remote_exec for commands that must run on the remote host; it never runs locally and never falls back to the local shell tool.",
      "Do not use remote_exec to start, stop or repair the connection: it only reuses a master a human started with 'pi-remote start'.",
    ],
    parameters: REMOTE_EXEC_PARAMETERS,
    async execute(_toolCallId, params, signal) {
      if (typeof params.command !== "string" || params.command.trim() === "") {
        throw new Error("remote_exec needs a non-empty command");
      }
      const timeoutSeconds = resolveTimeoutSeconds(params.timeout_seconds);
      const outcome = await runRemoteExec({
        exec,
        invocation: buildExecInvocation({ profile, command: params.command, cliPath, nodePath }),
        timeoutSeconds,
        signal,
      });
      const { text, details } = formatRemoteExecResult(outcome, {
        profile,
        timeoutSeconds,
        truncateTail,
        maxBytes,
        maxLines,
      });
      const result = { content: [{ type: "text", text }], details };
      if (details.status !== "ok") result.isError = true;
      return result;
    },
  };
}

// The Pi-facing half. Without --remote nothing is registered and getFlag is the
// only thing this extension ever reads, so a session without the flag has zero
// profile I/O, zero CLI calls and no remote tool.
//
// The full tier fixes its routing before it checks anything: the remote tools
// and the ! / !! interception are registered first, so a broken configuration,
// a missing connection or a bad remote directory can never leave the local
// tools answering for the remote ones (Pi may swallow a session_start
// exception, and the built-in tools would stay in place).
export function registerSilverPiRemote(pi, deps) {
  pi.registerFlag("remote", {
    description: `silver-pi-remote tier: 'exec' adds remote_exec, 'full' routes read/write/edit/bash and ! / !! to the remote host.`,
    type: "string",
  });
  pi.registerFlag("remote-profile", {
    description:
      "pi-remote profile alias that the remote tools target (read from the CLI's own config).",
    type: "string",
  });
  pi.registerFlag("remote-cwd", {
    description:
      "--remote full only: the absolute POSIX remote working directory relative paths resolve against.",
    type: "string",
  });

  pi.on("session_start", async (_event, ctx) => {
    const tier = pi.getFlag("remote");
    const selection = resolveRemoteSelection({
      tier,
      profile: pi.getFlag("remote-profile"),
      remoteCwd: pi.getFlag("remote-cwd"),
    });

    if (selection.kind === "disabled") return;

    if (selection.kind === "error") {
      if (selection.tier !== FULL_TIER) {
        // Nothing was promised for this value, so nothing is taken over: no
        // remote tool exists and the refusal is not swallowed.
        if (ctx?.hasUI) ctx.ui.notify(`silver-pi-remote: ${selection.message}`, "error");
        throw new Error(selection.message);
      }
      // full was requested: keep the routing, fail every call closed. The reason
      // reaches the user through the session summary below, once.
      startFullSession(pi, deps, ctx, {
        profile: String(pi.getFlag("remote-profile") ?? ""),
        remoteCwd: null,
        failure: `full mode is not active: ${selection.message}`,
      });
      return;
    }

    if (selection.tier === "exec") {
      pi.registerTool(createRemoteExecTool({ ...deps, profile: selection.profile }));
      if (ctx?.hasUI) {
        ctx.ui.notify(
          `silver-pi-remote: remote_exec enabled for profile "${selection.profile}"`,
          "info",
        );
      }
      return;
    }

    startFullSession(pi, deps, ctx, {
      profile: selection.profile,
      remoteCwd: selection.remoteCwd,
      failure: null,
    });
  });
}

function startFullSession(pi, deps, ctx, state) {
  registerFullRemote(pi, deps, state);
  deactivateLocalTools(pi);
  pi.on("before_agent_start", (event) => {
    if (!event?.systemPromptOptions) return;
    // The prompt is the model's view of the working directory; the structured
    // sections are what Pi diffs and patches, so nothing is string-replaced.
    if (state.remoteCwd) event.systemPromptOptions.cwd = state.remoteCwd;
    event.systemPromptOptions.sections = {
      ...(event.systemPromptOptions.sections ?? {}),
      piRemoteFull: fullSystemPromptSection(state),
    };
    return undefined;
  });
  if (ctx?.hasUI) {
    ctx.ui.notify(summarizeFullSession(state), state.failure ? "error" : "info");
    ctx.ui.setStatus?.("silver-pi-remote", fullStatusText(state, ctx.ui.theme));
  }
}

function deactivateLocalTools(pi) {
  const active = pi.getActiveTools?.();
  if (!Array.isArray(active)) return;
  const kept = active.filter((name) => !NOT_PROXIED_LOCAL_TOOLS.includes(name));
  if (kept.length !== active.length) pi.setActiveTools(kept);
}
