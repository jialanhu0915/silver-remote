// Stage 3: --remote full. read, write, edit, bash and the user's ! / !! run on
// the remote host, through the public Windows CLI and nothing else.
//
// This module owns three things and nothing more:
//
//   1. the remote path model - POSIX, absolute after resolution, resolved
//      against the session's remote working directory;
//   2. the operations that Pi's own tool factories call, each one a single CLI
//      invocation with the path as a data argument and file content on stdin;
//   3. the tool wrappers that hand those operations to Pi's real read / write /
//      edit / bash implementations, so their semantics (streaming text reads,
//      binary image reads, edit matching and diffs, bash output accumulation)
//      are the real ones instead of a second implementation.
//
// It never reads a profile, never starts, stops or retries a connection, and
// never falls back to a local file tool: a failure is a failure.

import { posix as posixPath } from "node:path";

import { buildCliInvocation, defaultSpawn, runCli, startCli } from "./cli-transport.js";

export const FULL_TIER = "full";

// Pi resolves every tool path with the host's own path rules. On Windows that
// turns a POSIX path into a drive path ("/srv/app/x" -> "B:\srv\app\x") and even
// rewrites "/mnt/c/x" to "C:\x", so the remote path would be gone by the time an
// operation sees it. The wrapper therefore resolves the remote path itself and
// hands Pi a token path under a drive letter that is never opened locally: the
// drive keeps Pi's resolver from touching the path at all, and every path an
// operation receives is decoded and checked against the path that was
// requested. A path that does not decode to the requested file (a Windows path,
// a different file, a rewritten variant) is refused instead of being read.
export const TOKEN_DRIVE = "R:";

// sh is the remote shell. Every remote step is a fixed script; the path and the
// user's command are positional parameters, so no path is ever spliced into
// shell code.
const REMOTE_SHELL = "sh";
const REMOTE_ARGV0 = "pi-remote";

export const REMOTE_SCRIPTS = Object.freeze({
  checkReadable:
    'if [ -r "$1" ]; then exit 0; fi; if [ -e "$1" ]; then printf "permission denied: %s\\n" "$1" >&2; else printf "no such file or directory: %s\\n" "$1" >&2; fi; exit 1',
  checkReadableAndWritable:
    'if [ -r "$1" ] && [ -w "$1" ]; then exit 0; fi; if [ -e "$1" ]; then printf "not readable and writable: %s\\n" "$1" >&2; else printf "no such file or directory: %s\\n" "$1" >&2; fi; exit 1',
  readFile: 'exec cat "$1"',
  writeFile: 'cat > "$1"',
  makeDirectory: 'exec mkdir -p "$1"',
  runCommand:
    'cd "$1" || { printf "remote working directory is not usable: %s\\n" "$1" >&2; exit 1; }; exec sh -c "$2"',
});

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/;
const DRIVE_LETTER = /^[A-Za-z]:/;

export class RemotePathError extends Error {}

function rejectPath(value, reason) {
  throw new RemotePathError(`${reason} (got ${JSON.stringify(value)})`);
}

// Shared checks for a path that the model or the user typed. A backslash, a
// drive letter, a UNC prefix or a "~" is a local path or an unstated host: in
// remote mode it is refused loudly instead of being translated by guesswork.
function assertRemotePathSyntax(value, label) {
  if (typeof value !== "string") rejectPath(String(value), `${label} must be a string`);
  if (value === "") rejectPath(value, `${label} is empty`);
  if (value.includes("\0")) rejectPath(value, `${label} contains a NUL byte`);
  if (value.includes("\\")) {
    rejectPath(
      value,
      `${label} contains a backslash: remote paths are POSIX, so a Windows path is refused rather than translated`,
    );
  }
  if (DRIVE_LETTER.test(value)) {
    rejectPath(value, `${label} starts with a drive letter, which is a Windows path, not a remote one`);
  }
  if (value.startsWith("~")) {
    rejectPath(
      value,
      `${label} is home-relative ('~'), which is not expanded: use an absolute remote path or a path relative to the remote working directory`,
    );
  }
  if (UNICODE_SPACES.test(value)) {
    rejectPath(value, `${label} contains a unicode space, which the host's path layer would rewrite`);
  }
}

// --remote-cwd. Required and absolute: the remote working directory is never
// inferred from the local one, from a probe or from the profile.
export function resolveRemoteCwd(value) {
  assertRemotePathSyntax(value, "--remote-cwd");
  if (!value.startsWith("/")) {
    rejectPath(value, "--remote-cwd must be an absolute POSIX directory (/...)");
  }
  // posix.resolve clamps ".." at the root and drops "." segments and a trailing
  // separator; it is pure string work and touches no filesystem.
  return posixPath.resolve("/", value);
}

// Resolves a tool path to an absolute remote POSIX path: absolute input is kept
// (normalized), relative input is resolved from the remote working directory.
// The local working directory plays no part in this.
export function resolveRemotePath(value, remoteCwd) {
  assertRemotePathSyntax(value, "path");
  const base = resolveRemoteCwd(remoteCwd);
  if (value.startsWith("/")) return posixPath.resolve("/", value);
  return posixPath.resolve(base, value);
}

// The form Pi's tool implementations see. `piPath` stays POSIX so messages keep
// reading like the path the model asked for, and `piCwd` carries the token
// drive that keeps the host path layer out of the way.
export function toTokenPaths(remoteAbsolutePath, remoteCwd) {
  const relative = posixPath.relative(remoteCwd, remoteAbsolutePath);
  const portable = relative === "" ? "." : relative;
  // Pi's resolver expands a leading "~" and strips a leading "@"; "./" keeps a
  // remote file name that starts with either character a plain file name.
  const piPath =
    portable.startsWith("~") || portable.startsWith("@") ? `./${portable}` : portable;
  return {
    remoteAbsolutePath,
    piPath,
    piCwd: `${TOKEN_DRIVE}${remoteCwd.replaceAll("/", "\\")}`,
  };
}

function isSameOrInside(candidate, root) {
  if (candidate === root) return true;
  return candidate.startsWith(root === "/" ? "/" : `${root}/`);
}

// Turns a path an operation received back into the remote path, and refuses
// anything that is not the requested path or one of its parent directories
// (the write tool asks for the directory it creates). This is what makes a
// Windows path, a host-rewritten path or any other path fail instead of
// silently addressing something else.
export function fromTokenPath(tokenPath, allowedRemotePaths) {
  if (typeof tokenPath !== "string" || tokenPath.slice(0, 2).toUpperCase() !== TOKEN_DRIVE) {
    throw new RemotePathError(
      `refusing to use a path that is not in this session's remote namespace: ${JSON.stringify(tokenPath)}`,
    );
  }
  const rest = tokenPath.slice(TOKEN_DRIVE.length).replaceAll("\\", "/");
  const decoded = posixPath.resolve("/", rest.startsWith("/") ? rest : `/${rest}`);
  const allowed = allowedRemotePaths.some(
    (remotePath) => decoded === remotePath || isSameOrInside(remotePath, decoded),
  );
  if (!allowed) {
    throw new RemotePathError(
      `refusing to use ${JSON.stringify(tokenPath)}: it resolves to ${decoded}, outside the requested remote path ${allowedRemotePaths[0]}`,
    );
  }
  return decoded;
}

// Remote file type is decided by extension. The remote host is not assumed to
// have `file(1)`, and reading bytes twice to sniff them would double the
// transfer; an image without a known extension is read as text, like Pi does
// for a local file whose type it cannot detect.
const IMAGE_MIME_TYPES = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".bmp", "image/bmp"],
]);

export function imageMimeTypeForPath(remoteAbsolutePath) {
  const dot = remoteAbsolutePath.lastIndexOf(".");
  const slash = remoteAbsolutePath.lastIndexOf("/");
  if (dot <= slash) return null;
  return IMAGE_MIME_TYPES.get(remoteAbsolutePath.slice(dot).toLowerCase()) ?? null;
}

function describeFailure(what, outcome) {
  const code = outcome.code === null ? "no exit code" : `exit code ${outcome.code}`;
  const stderr = outcome.stderr.toString("utf8").trim();
  return [
    `${what} failed through pi-remote (${code}).`,
    stderr === "" ? "(nothing on stderr)" : stderr,
    "Nothing was executed locally and nothing is retried; over ssh a failure also does not say whether the remote step already took effect.",
  ].join("\n");
}

// Every operation goes through here: one CLI process, and every non-zero way it
// can end is an error, never an empty result a caller could mistake for success.
function assertSucceeded(what, outcome) {
  if (outcome.spawnError) {
    throw new Error(
      `${what}: could not start pi-remote (${outcome.spawnError.message}). Nothing ran, locally or remotely.`,
    );
  }
  if (outcome.truncated) {
    throw new Error(
      `${what}: the transfer exceeded the adapter's local limit, so what arrived is incomplete and the remote side may have succeeded. Nothing is retried.`,
    );
  }
  if (outcome.timedOut) {
    throw new Error(
      `${what}: the local wait was cancelled, so the remote outcome is unknown and the remote side may still be running. Nothing is retried.`,
    );
  }
  if (outcome.aborted) throw new Error("Operation aborted");
  if (outcome.code !== 0) throw new Error(describeFailure(what, outcome));
  return outcome;
}

function remoteArgv(script, args) {
  return [REMOTE_SHELL, "-c", script, REMOTE_ARGV0, ...args];
}

// The operations' view of the CLI. `cliPath` and `nodePath` come from the
// extension entry so tests can inject their own, and `spawn` defaults to the
// real child-process spawn; the target profile is the one this session was
// started with and no tool argument can change it.
export function createCliIo({ state, deps }) {
  const spawn = deps.spawn ?? defaultSpawn;
  const invocationFor = (script, args) =>
    buildCliInvocation({
      profile: state.profile,
      remoteArgv: remoteArgv(script, args),
      cliPath: deps.cliPath,
      nodePath: deps.nodePath,
    });
  return {
    spawn,
    invocationFor,
    run(script, args, options = {}) {
      return runCli(spawn, invocationFor(script, args), options);
    },
    async *stream(script, args, options = {}) {
      const cli = startCli(spawn, invocationFor(script, args), {
        stdin: options.stdin,
        signal: options.signal,
      });
      try {
        for await (const chunk of cli.stdout) yield chunk;
      } finally {
        // Leaving the loop early (an aborted read) closes the child.
        await cli.stdout.return?.();
      }
      const outcome = await cli.done;
      if (outcome.aborted || options.signal?.aborted) throw new Error("Operation aborted");
      assertSucceeded(`reading ${JSON.stringify(args[0])}`, outcome);
    },
  };
}

export function createRemoteReadOperations({ target, io }) {
  const resolve = (tokenPath) => fromTokenPath(tokenPath, [target.remoteAbsolutePath]);
  return {
    async access(tokenPath) {
      const remotePath = resolve(tokenPath);
      const outcome = await io.run(REMOTE_SCRIPTS.checkReadable, [remotePath]);
      assertSucceeded(`reading ${JSON.stringify(remotePath)}`, outcome);
    },
    async readFile(tokenPath) {
      const remotePath = resolve(tokenPath);
      const outcome = await io.run(REMOTE_SCRIPTS.readFile, [remotePath]);
      assertSucceeded(`reading ${JSON.stringify(remotePath)}`, outcome);
      return outcome.stdout;
    },
    async detectImageMimeType(tokenPath) {
      return imageMimeTypeForPath(resolve(tokenPath));
    },
    async *createReadStream(tokenPath, options = {}) {
      const remotePath = resolve(tokenPath);
      yield* io.stream(REMOTE_SCRIPTS.readFile, [remotePath], { signal: options.signal });
    },
  };
}

export function createRemoteWriteOperations({ target, io }) {
  const resolve = (tokenPath) => fromTokenPath(tokenPath, [target.remoteAbsolutePath]);
  return {
    async mkdir(tokenPath) {
      const remotePath = resolve(tokenPath);
      const outcome = await io.run(REMOTE_SCRIPTS.makeDirectory, [remotePath]);
      assertSucceeded(`creating ${JSON.stringify(remotePath)}`, outcome);
    },
    async writeFile(tokenPath, content) {
      const remotePath = resolve(tokenPath);
      const outcome = await io.run(REMOTE_SCRIPTS.writeFile, [remotePath], {
        stdin: Buffer.from(content, "utf8"),
      });
      assertSucceeded(`writing ${JSON.stringify(remotePath)}`, outcome);
    },
  };
}

export function createRemoteEditOperations({ target, io }) {
  const read = createRemoteReadOperations({ target, io });
  const write = createRemoteWriteOperations({ target, io });
  return {
    access: async (tokenPath) => {
      const remotePath = fromTokenPath(tokenPath, [target.remoteAbsolutePath]);
      const outcome = await io.run(REMOTE_SCRIPTS.checkReadableAndWritable, [remotePath]);
      assertSucceeded(`editing ${JSON.stringify(remotePath)}`, outcome);
    },
    readFile: read.readFile,
    writeFile: write.writeFile,
  };
}

// bash and ! / !! share this. The working directory is the session's remote
// directory: the local one that Pi passes in is ignored, and the remote command
// text is a positional parameter, so it is never spliced into the script.
export function createRemoteBashOperations({ state, io }) {
  return {
    async exec(command, _localCwd, options = {}) {
      if (typeof command !== "string" || command === "") {
        throw new Error("the bash tool needs a command");
      }
      if (options.signal?.aborted) throw new Error("aborted");

      const cli = startCli(
        io.spawn,
        io.invocationFor(REMOTE_SCRIPTS.runCommand, [state.remoteCwd, command]),
        {
          signal: options.signal,
          timeoutMs: typeof options.timeout === "number" ? options.timeout * 1000 : undefined,
          onStderr: (chunk) => options.onData(chunk),
        },
      );
      for await (const chunk of cli.stdout) options.onData(chunk);
      const outcome = await cli.done;

      if (outcome.timedOut) {
        options.onData(
          Buffer.from(
            `\n[pi-remote: only the local wait was cancelled after ${options.timeout}s; the remote command may still be running. Nothing was retried and nothing ran locally.]\n`,
            "utf8",
          ),
        );
        throw new Error(`timeout:${options.timeout}`);
      }
      if (outcome.aborted) {
        options.onData(
          Buffer.from(
            "\n[pi-remote: the turn was cancelled; the remote command may still be running. Nothing was retried and nothing ran locally.]\n",
            "utf8",
          ),
        );
        throw new Error("aborted");
      }
      if (outcome.spawnError) {
        throw new Error(
          `could not start pi-remote (${outcome.spawnError.message}). Nothing ran, locally or remotely.`,
        );
      }
      if (outcome.code === null) {
        throw new Error("pi-remote ended without an exit code; the remote outcome is unknown.");
      }
      return { exitCode: outcome.code };
    },
  };
}

function withTokenCwd(ctx, cwd) {
  // Inherit every getter and helper of the real context and override only cwd,
  // so the tool implementation sees the token path instead of the local one.
  const shim = Object.create(ctx ?? Object.prototype);
  Object.defineProperty(shim, "cwd", { value: cwd, writable: false, enumerable: true });
  return shim;
}

function noteFor(state, result) {
  const outcome = result?.isError ? "this call failed" : "done";
  return `\n\n[pi-remote full · profile "${state.profile}" · remote cwd ${state.remoteCwd} · ${outcome}]`;
}

function appendNote(result, state) {
  const content = Array.isArray(result?.content) ? result.content : null;
  if (!content) return result;
  const index = content.findIndex((block) => block?.type === "text");
  if (index === -1) return result;
  const note = noteFor(state, result);
  const next = content.map((block, i) =>
    i === index ? { ...block, text: `${block.text}${note}` } : block,
  );
  return { ...result, content: next };
}

function remoteParameterSchema(parameters, state) {
  const clone = structuredClone(parameters);
  if (clone?.properties?.path) {
    clone.properties.path = {
      ...clone.properties.path,
      description: `Path on the remote host (POSIX). A relative path resolves against the remote working directory ${state.remoteCwd}; an absolute path starts with "/". Windows paths (backslashes, "C:"), "~" and unicode spaces are refused.`,
    };
  }
  if (clone?.properties?.command) {
    clone.properties.command = {
      ...clone.properties.command,
      description: `Command to run on the remote host, in the remote working directory ${state.remoteCwd}, as \`sh -c <command>\`.`,
    };
  }
  return clone;
}

function remoteFileDescription(description, state) {
  return `${description} This tool acts on the remote host of the pi-remote profile "${state.profile}", in the remote working directory ${state.remoteCwd}; nothing is read from or written to the local disk.`;
}

export const FULL_TOOL_NAMES = ["read", "write", "edit", "bash"];

// Local-scope tools this stage does not proxy. Left active they would answer
// from the local disk while everything around them is remote, so full mode
// takes them out of the active set instead. Remote searching is `bash` with
// grep/find on the remote host.
export const NOT_PROXIED_LOCAL_TOOLS = ["grep", "find", "ls", "powershell"];

function failClosed(state) {
  if (!state.failure) return;
  throw new Error(state.failure);
}

// Registers read/write/edit/bash against Pi's own tool definitions and
// intercepts ! / !! . With a configuration error the same tools are registered
// but every call and every ! fails: the routing is fixed before anything is
// checked, so a broken session cannot quietly answer from the local disk.
export function registerFullRemote(pi, deps, state) {
  const io = createCliIo({ state, deps });

  const readTemplate = deps.createReadToolDefinition(state.remoteCwd ?? "/");
  const writeTemplate = deps.createWriteToolDefinition(state.remoteCwd ?? "/");
  const editTemplate = deps.createEditToolDefinition(state.remoteCwd ?? "/");
  const bashTemplate = deps.createBashToolDefinition(state.remoteCwd ?? "/", {
    exposeSessionEnvironment: false,
  });

  pi.registerTool({
    ...readTemplate,
    description: remoteFileDescription(readTemplate.description, state),
    parameters: remoteParameterSchema(readTemplate.parameters, state),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      failClosed(state);
      const target = resolveToolTarget(state, params?.path);
      const definition = deps.createReadToolDefinition(state.remoteCwd, {
        operations: createRemoteReadOperations({ target, io }),
      });
      const result = await definition.execute(
        toolCallId,
        { ...params, path: target.piPath },
        signal,
        onUpdate,
        withTokenCwd(ctx, target.piCwd),
      );
      // A successful read result is file content: no note is appended, so the
      // model can use it verbatim. Failures carry no file content.
      return result?.isError ? appendNote(result, state) : result;
    },
  });

  pi.registerTool({
    ...writeTemplate,
    description: remoteFileDescription(writeTemplate.description, state),
    parameters: remoteParameterSchema(writeTemplate.parameters, state),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      failClosed(state);
      const target = resolveToolTarget(state, params?.path);
      const definition = deps.createWriteToolDefinition(state.remoteCwd, {
        operations: createRemoteWriteOperations({ target, io }),
      });
      const result = await definition.execute(
        toolCallId,
        { ...params, path: target.piPath },
        signal,
        onUpdate,
        withTokenCwd(ctx, target.piCwd),
      );
      return appendNote(result, state);
    },
  });

  pi.registerTool({
    ...editTemplate,
    description: remoteFileDescription(editTemplate.description, state),
    parameters: remoteParameterSchema(editTemplate.parameters, state),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      failClosed(state);
      const target = resolveToolTarget(state, params?.path);
      const definition = deps.createEditToolDefinition(state.remoteCwd, {
        operations: createRemoteEditOperations({ target, io }),
      });
      const result = await definition.execute(
        toolCallId,
        { ...params, path: target.piPath },
        signal,
        onUpdate,
        withTokenCwd(ctx, target.piCwd),
      );
      return appendNote(result, state);
    },
  });

  pi.registerTool({
    ...bashTemplate,
    description: remoteFileDescription(bashTemplate.description, state),
    parameters: remoteParameterSchema(bashTemplate.parameters, state),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      failClosed(state);
      const definition = deps.createBashToolDefinition(state.remoteCwd, {
        operations: createRemoteBashOperations({ state, io }),
        exposeSessionEnvironment: false,
      });
      const result = await definition.execute(toolCallId, params, signal, onUpdate, ctx);
      return appendNote(result, state);
    },
  });

  pi.on("user_bash", () => {
    if (state.failure) {
      return {
        result: {
          output: `${state.failure}\n`,
          exitCode: 1,
          cancelled: false,
          truncated: false,
        },
      };
    }
    return { operations: createRemoteBashOperations({ state, io }) };
  });
}

function resolveToolTarget(state, rawPath) {
  const remoteAbsolutePath = resolveRemotePath(rawPath, state.remoteCwd);
  return toTokenPaths(remoteAbsolutePath, state.remoteCwd);
}

// The model-facing declaration of what this session does and does not cover.
export function fullSystemPromptSection(state) {
  const paragraphs = [
    `silver-pi-remote --remote ${FULL_TIER} (profile "${state.profile}").`,
    `read, write, edit, bash and your own ! / !! commands act on the remote host of that pi-remote profile, never on the local machine. The remote working directory is ${state.remoteCwd}; relative paths resolve against it and absolute paths are POSIX ("/..."). Windows paths, "~" and paths the local host would reinterpret are refused instead of being guessed at.`,
    `The local-scope tools ${NOT_PROXIED_LOCAL_TOOLS.join(", ")} are disabled in this session because they are not proxied; run remote searches through bash (grep, find, ... on the remote host). Any other tool you have (MCP servers, third-party extensions) is not proxied by this mode and may still act locally.`,
    "Nothing here starts, stops, reconnects or retries the connection: if it is gone, a human runs 'pi-remote start --profile <name>' in an interactive terminal. A failure, a non-zero exit and 255 are reported as they are and not retried, because they do not say whether the remote step already took effect.",
    "The profile name is a configuration alias, not a fixed connection identity: it points wherever that profile points now. Exposed tools are not a permission boundary, and this mode is not a sandbox: commands run with the full rights of the SSH account behind the profile.",
  ];
  if (state.failure) paragraphs.push(`This session is NOT active: ${state.failure}`);
  return paragraphs.join("\n");
}

export function fullStatusText(state, theme) {
  const label = state.failure
    ? `pi-remote:full "${state.profile ?? "?"}" failed`
    : `pi-remote:full "${state.profile}" ${state.remoteCwd}`;
  return theme?.fg ? theme.fg("accent", label) : label;
}

export function summarizeFullSession(state) {
  if (state.failure) return `silver-pi-remote: ${state.failure}`;
  return `silver-pi-remote: --remote full for profile "${state.profile}" -> remote cwd ${state.remoteCwd}; read/write/edit/bash and ! / !! run remotely (${NOT_PROXIED_LOCAL_TOOLS.join("/")} stay inactive)`;
}
