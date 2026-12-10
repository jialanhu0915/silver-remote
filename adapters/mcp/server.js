// Dependency-free newline-delimited MCP server for the public pi-remote CLI.
// The fixed profile is supplied by the launcher; this module never reads the
// project configuration or starts, retries, or repairs an SSH session.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export const MCP_PROTOCOL_VERSION = "2024-11-05";
export const MAX_PRESENTATION_BYTES = 64 * 1024;
export const DEFAULT_TIMEOUT_SECONDS = 300;

export const PUBLIC_CLI_PATH = fileURLToPath(new URL("../../bin/pi-remote", import.meta.url));

const INTERRUPT_GRACE_MS = 2000;

const REMOTE_EXEC_TOOL = {
  name: "remote_exec",
  description:
    "Run one shell command through the existing pi-remote master connection. The command is sent as `sh -c <command>` to the remote host; this tool never starts, retries, or repairs a connection.",
  inputSchema: {
    type: "object",
    properties: {
      command: {
        type: "string",
        description:
          "Remote shell command, passed as one argument to `sh -c`; pipes, globs, and redirection are interpreted remotely.",
      },
      timeout_seconds: {
        type: "integer",
        minimum: 1,
        description: "Local wait timeout in seconds. The default is 300.",
      },
    },
    required: ["command"],
    additionalProperties: false,
  },
};

export function parseProfileArgs(argv) {
  let profile = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--profile") {
      if (
        profile !== null ||
        index + 1 >= argv.length ||
        argv[index + 1] === "" ||
        argv[index + 1].startsWith("-")
      ) {
        throw new Error("--profile requires exactly one non-empty NAME");
      }
      profile = argv[++index];
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      throw new Error("usage: pi-remote-mcp --profile NAME");
    }
    throw new Error(`unknown option '${arg}' (usage: pi-remote-mcp --profile NAME)`);
  }
  if (profile === null) throw new Error("--profile NAME is required");
  return profile;
}

export function buildCliInvocation({ profile, command, nodePath = process.execPath }) {
  return {
    command: nodePath,
    args: [PUBLIC_CLI_PATH, "exec", "--profile", profile, "--", "sh", "-c", command],
  };
}

class TailCapture {
  #chunks = [];
  #bytes = 0;
  truncated = false;

  append(chunk) {
    this.#chunks.push(chunk);
    this.#bytes += chunk.length;
    if (this.#bytes <= MAX_PRESENTATION_BYTES) return;
    const joined = Buffer.concat(this.#chunks);
    this.#chunks = [joined.subarray(joined.length - MAX_PRESENTATION_BYTES)];
    this.#bytes = MAX_PRESENTATION_BYTES;
    this.truncated = true;
  }

  toString() {
    return Buffer.concat(this.#chunks).toString("utf8");
  }
}

function timeoutValue(value) {
  return Number.isInteger(value) && value >= 1 ? value : DEFAULT_TIMEOUT_SECONDS;
}

function unavailableMessage(profile) {
  return `connection unavailable for profile "${profile}"; run \"pi-remote start --profile ${profile}\" in an interactive terminal, then retry. This tool does not start or reconnect sessions.`;
}

function formatResult({ profile, code, stdout, stderr, stdoutTruncated, stderrTruncated, interrupted, timedOut, spawnError }) {
  const status = interrupted || timedOut ? "indeterminate" : code === 0 ? "ok" : "failed";
  const exit = status === "indeterminate" ? "none" : code === null ? "none" : String(code);
  const stdoutText = stdout || "(empty)";
  const stderrText = stderr || "(empty)";
  const lines = [`[target: ${profile}] status=${status} exit=${exit}`, "--- stdout ---", stdoutText];
  if (stdoutTruncated) lines.push(`[stdout truncated: kept the last ${MAX_PRESENTATION_BYTES} bytes]`);
  lines.push("--- stderr ---", stderrText);
  if (stderrTruncated) lines.push(`[stderr truncated: kept the last ${MAX_PRESENTATION_BYTES} bytes]`);

  if (timedOut) {
    lines.push("note: the local wait timed out; the remote command's outcome is unknown and nothing was retried.");
  } else if (interrupted) {
    lines.push("note: the local MCP process was interrupted; the remote command's outcome is unknown and nothing was retried.");
  } else if (spawnError) {
    lines.push(`note: pi-remote could not be started: ${spawnError}`);
  } else if (code !== 0) {
    if (/no live master|no channel|no session|not connected|not running|connection unavailable/i.test(stderr)) {
      lines.push(`note: ${unavailableMessage(profile)}`);
    } else {
      lines.push("note: pi-remote returned a non-zero status; the command was not retried because its outcome may be ambiguous.");
    }
  }
  return { text: lines.join("\n"), isError: status !== "ok", status, exitCode: status === "indeterminate" ? null : code };
}

function terminateProcessTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === "win32" && Number.isInteger(child.pid)) {
    let killer;
    try {
      killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
        shell: false,
        windowsHide: true,
        stdio: "ignore",
      });
      const fallback = () => {
        if (child.exitCode === null) child.kill();
      };
      killer.once("error", fallback);
      killer.once("close", fallback);
      return;
    } catch {
      // Fall through to Node's direct termination if taskkill is unavailable.
    }
  }
  child.kill("SIGTERM");
}

function executeRemote({ profile, command, timeoutSeconds, register }) {
  const invocation = buildCliInvocation({ profile, command });
  const state = { child: null, interrupted: false, timedOut: false, killTimer: null };
  register(state);

  return new Promise((resolve) => {
    const stdout = new TailCapture();
    const stderr = new TailCapture();
    let settled = false;
    let timeoutHandle;
    const finish = (code, spawnError = null) => {
      if (settled) return;
      settled = true;
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (state.killTimer) clearTimeout(state.killTimer);
      resolve(
        formatResult({
          profile,
          code,
          stdout: stdout.toString(),
          stderr: stderr.toString(),
          stdoutTruncated: stdout.truncated,
          stderrTruncated: stderr.truncated,
          interrupted: state.interrupted,
          timedOut: state.timedOut,
          spawnError: spawnError?.message ?? null,
        }),
      );
    };

    state.interrupt = (timedOut = false) => {
      if (settled) return;
      state.interrupted = true;
      state.timedOut ||= timedOut;
      if (!state.child) return;
      terminateProcessTree(state.child);
      state.killTimer = setTimeout(() => {
        if (!settled) terminateProcessTree(state.child);
      }, INTERRUPT_GRACE_MS);
    };

    try {
      state.child = spawn(invocation.command, invocation.args, {
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      finish(null, error);
      return;
    }
    state.child.stdout.on("data", (chunk) => stdout.append(chunk));
    state.child.stderr.on("data", (chunk) => stderr.append(chunk));
    state.child.stdin.on("error", () => {});
    state.child.stdin.end();
    state.child.once("error", (error) => finish(null, error));
    state.child.once("close", (code) => finish(code));

    timeoutHandle = setTimeout(() => state.interrupt(true), timeoutSeconds * 1000);
  });
}

function response(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function errorResponse(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

export function createMcpServer({ profile, input = process.stdin, output = process.stdout } = {}) {
  const active = new Set();
  let stopping = false;
  let inputClosed = false;
  const pending = new Set();
  let finishWaiter;

  const write = (message) => {
    if (!inputClosed) output.write(`${JSON.stringify(message)}\n`);
  };
  const stopChildren = (timedOut = false) => {
    stopping = true;
    for (const state of active) state.interrupt?.(timedOut);
  };
  const register = (state) => {
    active.add(state);
  };
  const maybeFinish = () => {
    if (inputClosed && pending.size === 0) finishWaiter?.();
  };

  async function dispatch(request) {
    if (request?.jsonrpc !== "2.0" || typeof request.method !== "string") {
      if (request && Object.hasOwn(request, "id")) write(errorResponse(request.id, -32600, "invalid request"));
      return;
    }
    const hasId = Object.hasOwn(request, "id");
    if (request.method === "notifications/initialized") return;
    if (request.method === "initialize") {
      if (hasId) {
        write(
          response(request.id, {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: "pi-remote-mcp", version: "0.1.0" },
          }),
        );
      }
      return;
    }
    if (request.method === "tools/list") {
      if (hasId) write(response(request.id, { tools: [REMOTE_EXEC_TOOL] }));
      return;
    }
    if (request.method !== "tools/call") {
      if (hasId) write(errorResponse(request.id, -32601, `method not found: ${request.method}`));
      return;
    }
    if (!hasId || stopping) return;
    const params = request.params;
    const args = params?.arguments;
    if (params?.name !== "remote_exec") {
      write(errorResponse(request.id, -32602, "unknown tool 'remote_exec' is the only available tool"));
      return;
    }
    if (!args || typeof args.command !== "string" || args.command.trim() === "") {
      write(errorResponse(request.id, -32602, "remote_exec requires a non-empty string command"));
      return;
    }
    const timeoutSeconds = timeoutValue(args.timeout_seconds);
    let state;
    const result = executeRemote({
      profile,
      command: args.command,
      timeoutSeconds,
      register: (registered) => {
        state = registered;
        register(registered);
      },
    }).finally(() => {
      if (state) active.delete(state);
      maybeFinish();
    });
    pending.add(result);
    result.then((toolResult) => {
      pending.delete(result);
      if (!inputClosed) {
        const content = [{ type: "text", text: toolResult.text }];
        write(response(request.id, { content, ...(toolResult.isError ? { isError: true } : {}) }));
      }
      maybeFinish();
    });
  }

  async function run() {
    return new Promise((resolve) => {
      finishWaiter = () => resolve();
      const lines = createInterface({ input, crlfDelay: Infinity });
      lines.on("line", (line) => {
        if (stopping || line.trim() === "") return;
        let request;
        try {
          request = JSON.parse(line);
        } catch {
          write(errorResponse(null, -32700, "parse error"));
          return;
        }
        const task = dispatch(request).catch((error) => {
          if (Object.hasOwn(request ?? {}, "id")) write(errorResponse(request.id, -32603, error.message));
        });
        pending.add(task);
        task.finally(() => {
          pending.delete(task);
          maybeFinish();
        });
      });
      lines.on("close", () => {
        inputClosed = true;
        stopChildren();
        maybeFinish();
      });
      process.once("SIGINT", () => {
        process.exitCode = 130;
        stopChildren();
        lines.close();
      });
    });
  }

  return { run, stop: stopChildren };
}

export async function runStdioMcp({ profile } = {}) {
  return createMcpServer({ profile }).run();
}

export { REMOTE_EXEC_TOOL };
