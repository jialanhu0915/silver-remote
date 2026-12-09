// Stage 2B acceptance for the Pi adapter (adapters/pi/): the --remote /
// --remote-profile decision, the argv handed to the public CLI, one attempt per
// call, and the bounded text the model sees.
//
// Nothing here needs a model, Pi or a real remote host. The cases that go
// through bin/pi-remote replace the WSL kernel through the existing
// PI_REMOTE_CORE_SCRIPT seam with test/fixtures/argv-probe.sh, exactly as
// test/subprocess.test.js does, so they exercise the real CLI process and the
// real probe without opening a connection. Cases that need Pi's own
// truncateTail load it from the installed Pi; without an installed Pi a minimal
// double with the same contract is used, and the "output is bounded" case is
// skipped because only the real API can prove it.
//
// scratch data: <project>/.scratch/<unique>/ (config.toml only)
// skips: wsl.exe with a working default distribution for the CLI cases;
//        an installed Pi for the truncation case.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { isAbsolute, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  DEFAULT_TIMEOUT_SECONDS,
  PI_REMOTE_CLI_PATH,
  buildExecInvocation,
  createRemoteExecTool,
  formatRemoteExecResult,
  registerSilverPiRemote,
  resolveRemoteSelection,
  resolveTimeoutSeconds,
  runRemoteExec,
} from "../adapters/pi/remote-exec.js";
import { findInstalledPi, makeTempDir, wslUsable } from "./helpers.js";

const PROJECT_ROOT = fileURLToPath(new URL("..", import.meta.url));
const PROBE = fileURLToPath(new URL("./fixtures/argv-probe.sh", import.meta.url));
const ADAPTER_FILES = ["remote-exec.js", "remote-full.js", "cli-transport.js", "index.js"].map((name) =>
  join(PROJECT_ROOT, "adapters", "pi", name),
);

const CONFIG_TOML = `default_profile = "work"

[profiles.work]
user = "adapter-user"
host = "adapter-host.invalid"
port = 2222

[profiles.other]
user = "other-user"
host = "other-host.invalid"
`;

const installedPi = findInstalledPi();
const piApi = installedPi
  ? await import(pathToFileURL(join(installedPi.packageDir, "dist", "index.js")).href)
  : null;

// Keep-last-N-lines/bytes double used only when no installed Pi is available to
// supply the real API. ASCII test data only, so byte slicing is exact.
function tailTruncateDouble(content, { maxBytes = 51200, maxLines = 2000 } = {}) {
  const all = content.split("\n");
  let kept = all.length > maxLines ? all.slice(-maxLines) : all;
  let truncated = kept.length !== all.length;
  let text = kept.join("\n");
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    text = Buffer.from(text, "utf8").subarray(-maxBytes).toString("utf8");
    kept = text.split("\n");
    truncated = true;
  }
  return {
    content: text,
    truncated,
    outputLines: kept.length,
    totalLines: all.length,
    outputBytes: Buffer.byteLength(text, "utf8"),
    totalBytes: Buffer.byteLength(content, "utf8"),
  };
}

const truncateTail = piApi?.truncateTail ?? tailTruncateDouble;
const maxBytes = piApi?.DEFAULT_MAX_BYTES ?? 51200;
const maxLines = piApi?.DEFAULT_MAX_LINES ?? 2000;

// Minimal stand-in for the documented ExtensionAPI surface the adapter uses.
function createFakePi({ flags = {}, exec } = {}) {
  const registeredFlags = [];
  const registeredTools = new Map();
  const notes = [];
  const activeToolCalls = [];
  const handlers = new Map();
  const readFlags = [];

  const api = {
    registerFlag(name, options) {
      registeredFlags.push({ name, ...options });
    },
    registerTool(tool) {
      registeredTools.set(tool.name, tool);
    },
    setActiveTools(names) {
      activeToolCalls.push(names);
    },
    on(event, handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    getFlag(name) {
      readFlags.push(name);
      return flags[name];
    },
    exec,
  };

  const ctx = {
    hasUI: true,
    ui: { notify: (message, kind) => notes.push({ message, kind }) },
  };

  return {
    api,
    registeredFlags,
    registeredTools,
    notes,
    activeToolCalls,
    readFlags,
    async startSession() {
      for (const handler of handlers.get("session_start") ?? []) {
        await handler({ reason: "startup" }, ctx);
      }
    },
  };
}

// Mirrors pi's exec contract (shell:false, no stdin, code 128+signal on kill).
// `env` is how these cases point the CLI at a scratch config and the probe.
function spawnExec({ env = {} } = {}) {
  const calls = [];
  const exec = (command, args, options = {}) =>
    new Promise((resolve) => {
      calls.push({ command, args, options });
      const child = spawn(command, args, {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, ...env },
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      options.signal?.addEventListener("abort", () => child.kill("SIGTERM"), { once: true });
      child.on("close", (code, signal) => {
        const exitCode = code ?? (signal ? 128 + (osConstants.signals[signal] ?? 0) : 1);
        resolve({ stdout, stderr, code: exitCode, killed: false, truncated: false });
      });
    });
  exec.calls = calls;
  return exec;
}

// Resolves only when the caller aborts, i.e. a command that never finishes.
function hangingExec() {
  const calls = [];
  const exec = (command, args, options = {}) =>
    new Promise((resolve) => {
      calls.push({ command, args });
      options.signal?.addEventListener(
        "abort",
        () => resolve({ stdout: "partial", stderr: "", code: 143, killed: true, truncated: false }),
        { once: true },
      );
    });
  exec.calls = calls;
  return exec;
}

function fixedExec({ stdout = "", stderr = "", code = 0, truncated = false } = {}) {
  const calls = [];
  const exec = (command, args) => {
    calls.push({ command, args });
    return Promise.resolve({ stdout, stderr, code, killed: false, truncated });
  };
  exec.calls = calls;
  return exec;
}

function toolArgsFromText(text) {
  return text
    .split("\n")
    .filter((line) => line.startsWith("arg="))
    .map((line) => line.slice("arg=".length));
}

test("the adapter imports no project code, and only the transport starts a process", () => {
  const allowed = {
    "remote-exec.js": ["./cli-transport.js", "./remote-full.js"],
    "remote-full.js": ["node:path", "./cli-transport.js"],
    // The one module allowed to start a process: raw bytes on stdin/stdout need
    // a real child process, which pi.exec cannot give (no stdin, UTF-8 text).
    "cli-transport.js": ["node:child_process", "node:os", "node:url"],
    "index.js": ["@earendil-works/pi-coding-agent", "./remote-exec.js"],
  };
  for (const path of ADAPTER_FILES) {
    const name = path.replace(/\\/g, "/").split("/").pop();
    const source = readFileSync(path, "utf8");
    const specifiers = [...source.matchAll(/(?:from|import)\s*"([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(
      specifiers.sort(),
      [...allowed[name]].sort(),
      `${name} must only import ${allowed[name].join(", ")}`,
    );
    assert.ok(
      !/from\s+"[^."]*src\//.test(source),
      `${name} must not import the project's own src/: the extension is a caller of the public CLI`,
    );
    const spawns = /\bspawn\(|\bexecFile\(/.test(source);
    assert.equal(
      spawns,
      name === "cli-transport.js",
      `${name}: only cli-transport.js may start a process`,
    );
    // No filesystem API anywhere: file access goes through the CLI, and the
    // local disk is never an operand of these tools. Nothing here can import
    // node:fs (see the allowlist), so the synchronous helpers are the only way
    // it could happen.
    assert.ok(
      !/\breadFileSync\(|\bwriteFileSync\(|\bmkdirSync\(|\bopenSync\(/.test(source),
      `${name} must not read or write files itself`,
    );
  }
});

test("package.json declares the extension entry Pi should load", () => {
  const manifest = JSON.parse(readFileSync(join(PROJECT_ROOT, "package.json"), "utf8"));
  assert.deepEqual(manifest.pi?.extensions, ["./adapters/pi/index.js"]);
  assert.ok(readFileSync(join(PROJECT_ROOT, "adapters", "pi", "index.js"), "utf8").includes("export default"));
});

test("no mode means no takeover, and a lone --remote-profile is refused", async () => {
  const exec = fixedExec();
  const fake = createFakePi({ exec });
  registerSilverPiRemote(fake.api, { exec, truncateTail, maxBytes, maxLines });

  await fake.startSession();

  assert.deepEqual(
    fake.registeredFlags.map((flag) => [flag.name, flag.type]),
    [
      ["remote", "string"],
      ["remote-profile", "string"],
      ["remote-cwd", "string"],
    ],
  );
  assert.equal(fake.registeredTools.size, 0, "no remote tool without --remote");
  assert.deepEqual(fake.activeToolCalls, [], "the local tool set must not be touched");
  assert.equal(exec.calls.length, 0, "no CLI call without a mode");
  assert.deepEqual(fake.notes, [], "silent: nothing was requested");
});

test("resolveRemoteSelection: exec needs a profile, full needs a profile and an absolute cwd", () => {
  const cases = [
    { tier: undefined, profile: undefined, expected: "disabled" },
    { tier: undefined, profile: "work", expected: "error" },
    { tier: undefined, profile: undefined, remoteCwd: "/srv/app", expected: "error" },
    { tier: "exec", profile: "work", expected: "enabled", enabledTier: "exec" },
    { tier: "exec", profile: "other", expected: "enabled", enabledTier: "exec" },
    { tier: "exec", profile: undefined, expected: "error" },
    { tier: "exec", profile: "", expected: "error" },
    { tier: "exec", profile: "   ", expected: "error" },
    { tier: "exec", profile: "work", remoteCwd: "/srv/app", expected: "error" },
    { tier: "browse", profile: "work", expected: "error" },
    { tier: "off", profile: "work", expected: "error" },
    { tier: "", profile: "work", expected: "error" },
    // full: never without an explicit absolute POSIX remote directory
    { tier: "full", profile: "work", expected: "error", message: /--remote-cwd/ },
    { tier: "full", profile: "work", remoteCwd: "relative", expected: "error", message: /absolute POSIX/ },
    { tier: "full", profile: "work", remoteCwd: "C:\\srv", expected: "error", message: /backslash|drive letter/ },
    { tier: "full", profile: undefined, remoteCwd: "/srv/app", expected: "error" },
    {
      tier: "full",
      profile: "work",
      remoteCwd: "/srv/app/",
      expected: "enabled",
      enabledTier: "full",
      enabledCwd: "/srv/app",
    },
  ];
  for (const { tier, profile, remoteCwd, expected, enabledTier, enabledCwd, message } of cases) {
    const selection = resolveRemoteSelection({ tier, profile, remoteCwd });
    assert.equal(selection.kind, expected, `tier=${tier} profile=${profile} cwd=${remoteCwd}`);
    if (selection.kind === "error") {
      assert.ok(selection.message.length > 0);
      if (message) assert.match(selection.message, message);
    }
    if (selection.kind === "enabled") {
      assert.equal(selection.profile, profile);
      assert.equal(selection.tier, enabledTier);
      assert.equal(selection.remoteCwd, enabledCwd);
    }
  }
});

test("--remote exec registers remote_exec and nothing else", async () => {
  const exec = fixedExec();
  const fake = createFakePi({ flags: { remote: "exec", "remote-profile": "other" }, exec });
  registerSilverPiRemote(fake.api, { exec, truncateTail, maxBytes, maxLines });

  await fake.startSession();

  assert.deepEqual([...fake.registeredTools.keys()], ["remote_exec"], "exactly one new tool");
  const tool = fake.registeredTools.get("remote_exec");
  assert.deepEqual(fake.activeToolCalls, [], "registering the tool never rewrites the active set");
  assert.deepEqual(Object.keys(tool.parameters.properties), ["command", "timeout_seconds"]);
  assert.deepEqual(tool.parameters.required, ["command"]);
  assert.match(fake.notes[0].message, /remote_exec enabled for profile "other"/);
  assert.ok(
    !/adapter-user|adapter-host/.test(tool.description),
    "fixed metadata must not name a host or account",
  );
});

test("tiers this stage does not implement are refused instead of approximated", async () => {
  for (const tier of ["browse", "off"]) {
    const exec = fixedExec();
    const fake = createFakePi({ flags: { remote: tier, "remote-profile": "work" }, exec });
    registerSilverPiRemote(fake.api, { exec, truncateTail, maxBytes, maxLines });

    await assert.rejects(fake.startSession(), /not implemented in this stage/);
    assert.equal(fake.registeredTools.size, 0, `${tier} must not register a tool`);
    assert.equal(exec.calls.length, 0, `${tier} must not call the CLI`);
    assert.equal(fake.notes[0].kind, "error");
  }
});

test("argv is node + the absolute CLI + exec --profile NAME -- sh -c COMMAND", () => {
  assert.ok(isAbsolute(PI_REMOTE_CLI_PATH), PI_REMOTE_CLI_PATH);
  assert.match(PI_REMOTE_CLI_PATH, /[\\/]bin[\\/]pi-remote$/);
  assert.ok(readFileSync(PI_REMOTE_CLI_PATH, "utf8").includes("src/cli.js"), "the CLI entry exists");

  const command = `printf 'a b'\t"c"; echo $HOME`;
  const invocation = buildExecInvocation({ profile: "work", command });
  assert.equal(invocation.command, process.execPath);
  assert.deepEqual(invocation.args, [
    PI_REMOTE_CLI_PATH,
    "exec",
    "--profile",
    "work",
    "--",
    "sh",
    "-c",
    command,
  ]);
});

test("remote_exec reaches the probe through the real CLI with the profile and the command as argv", (t) => {
  if (!wslUsable()) {
    t.skip("wsl.exe with a working default distribution is required");
    return;
  }
  return (async () => {
    const dir = makeTempDir(t);
    const configPath = join(dir, "config.toml");
    writeFileSync(configPath, CONFIG_TOML, "utf8");
    const exec = spawnExec({
      env: {
        PI_REMOTE_CONFIG: configPath,
        PI_REMOTE_CORE_SCRIPT: PROBE,
        WSLENV: "PROBE_STDERR:PROBE_RC",
        PROBE_STDERR: "",
        PROBE_RC: "0",
      },
    });
    const tool = createRemoteExecTool({
      profile: "other",
      exec,
      truncateTail,
      maxBytes,
      maxLines,
    });

    const command = "printf 'hello world' | tr a-z A-Z";
    const result = await tool.execute("call-1", { command });

    assert.equal(result.isError, undefined, result.content[0].text);
    assert.equal(result.details.status, "ok");
    assert.equal(result.details.exitCode, 0);
    assert.equal(exec.calls.length, 1, "one call, no retry");
    assert.equal(exec.calls[0].command, process.execPath);
    assert.equal(exec.calls[0].args[0], PI_REMOTE_CLI_PATH);
    assert.match(result.content[0].text, /^\[target: other\] status=ok exit=0\n/);
    assert.match(result.content[0].text, /--- stdout ---\nargc=/);
    assert.match(result.content[0].text, /--- stderr ---\n/);

    // What the CLI handed to the kernel: the selected alias, the identity the
    // CLI resolved from its own config file (the adapter never read it), and
    // the command split into separate argv words.
    const args = toolArgsFromText(result.content[0].text);
    assert.deepEqual(args.slice(args.indexOf("--")), ["--", "sh", "-c", command]);
    assert.equal(args[args.indexOf("--profile") + 1], "other");
    assert.equal(args[args.indexOf("--user") + 1], "other-user");
    assert.equal(args[args.indexOf("--host") + 1], "other-host.invalid");
  })();
});

test("a non-zero remote exit is reported, kept apart, and never retried", async (t) => {
  if (!wslUsable()) {
    t.skip("wsl.exe with a working default distribution is required");
    return;
  }
  const dir = makeTempDir(t);
  const configPath = join(dir, "config.toml");
  writeFileSync(configPath, CONFIG_TOML, "utf8");
  const exec = spawnExec({
    env: {
      PI_REMOTE_CONFIG: configPath,
      PI_REMOTE_CORE_SCRIPT: PROBE,
      WSLENV: "PROBE_STDERR:PROBE_RC",
      PROBE_STDERR: "remote-side-diagnostic",
      PROBE_RC: "7",
    },
  });
  const tool = createRemoteExecTool({ profile: "work", exec, truncateTail, maxBytes, maxLines });

  const result = await tool.execute("call-1", { command: "true" });
  const text = result.content[0].text;

  assert.equal(result.isError, true);
  assert.equal(result.details.status, "failed");
  assert.equal(result.details.exitCode, 7);
  assert.match(text, /^\[target: work\] status=failed exit=7\n/);
  const [stdoutSection, stderrSection] = text.split("--- stderr ---");
  assert.ok(!stdoutSection.includes("remote-side-diagnostic"), "stderr must not leak into stdout");
  assert.match(stderrSection, /remote-side-diagnostic/);
  assert.equal((text.match(/stderr-begin/g) ?? []).length, 1, "exactly one execution");
  assert.equal(exec.calls.length, 1, "the adapter must not invoke the CLI twice");
});

test("255 is passed through as ambiguous, without a retry", async (t) => {
  if (!wslUsable()) {
    t.skip("wsl.exe with a working default distribution is required");
    return;
  }
  const dir = makeTempDir(t);
  const configPath = join(dir, "config.toml");
  writeFileSync(configPath, CONFIG_TOML, "utf8");
  const exec = spawnExec({
    env: {
      PI_REMOTE_CONFIG: configPath,
      PI_REMOTE_CORE_SCRIPT: PROBE,
      WSLENV: "PROBE_STDERR:PROBE_RC",
      PROBE_STDERR: "",
      PROBE_RC: "255",
    },
  });
  const tool = createRemoteExecTool({ profile: "work", exec, truncateTail, maxBytes, maxLines });

  const result = await tool.execute("call-1", { command: "true" });

  assert.equal(result.details.status, "failed");
  assert.equal(result.details.exitCode, 255);
  assert.match(result.content[0].text, /status=failed exit=255/);
  assert.match(result.content[0].text, /255 is ambiguous over ssh/);
  assert.equal(exec.calls.length, 1);
  assert.equal((result.content[0].text.match(/stdin-begin/g) ?? []).length, 1);
});

test("a missing channel is surfaced as exit 1 with the runtime-failure note", () => {
  // The CLI's own runtime failures and a remote exit 1 share the code, so the
  // adapter must not claim the command ran or did not run.
  const outcome = {
    started: true,
    timedOut: false,
    aborted: false,
    exitCode: 1,
    stdout: "",
    stderr: "pi-remote: no live master ...",
    outputCapReached: false,
  };
  const { text, details } = formatRemoteExecResult(outcome, {
    profile: "work",
    timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
    truncateTail,
    maxBytes,
    maxLines,
  });
  assert.equal(details.status, "failed");
  assert.match(text, /exit=1/);
  assert.match(text, /cannot tell them apart/);
});

test("a timeout cancels the local wait only and says the remote outcome is unknown", async () => {
  const exec = hangingExec();
  const tool = createRemoteExecTool({ profile: "work", exec, truncateTail, maxBytes, maxLines });

  const startedAt = Date.now();
  const result = await tool.execute("call-1", { command: "sleep 60", timeout_seconds: 1 });
  const elapsed = Date.now() - startedAt;
  const text = result.content[0].text;

  assert.equal(result.details.status, "indeterminate");
  assert.equal(result.details.timedOut, true);
  assert.equal(result.details.exitCode, null);
  assert.match(text, /^\[target: work\] status=indeterminate exit=none\n/);
  assert.match(text, /cancelled after 1s/);
  assert.match(text, /may still be running/);
  assert.ok(
    !/remote command (was )?(terminated|killed|stopped)|command exited with code/i.test(text),
    "must not claim the remote command ended",
  );
  assert.ok(elapsed >= 900 && elapsed < 30000, `waited about one second, not ${elapsed}ms`);
  assert.equal(exec.calls.length, 1, "nothing is retried after a timeout");
  assert.deepEqual(exec.calls[0].args.slice(1, 4), ["exec", "--profile", "work"]);
});

test("a cancelled turn reports that nothing ran, and calls nothing", async () => {
  const exec = fixedExec();
  const tool = createRemoteExecTool({ profile: "work", exec, truncateTail, maxBytes, maxLines });
  const controller = new AbortController();
  controller.abort();

  const result = await tool.execute("call-1", { command: "rm -rf /srv/x" }, controller.signal);

  assert.equal(result.details.status, "indeterminate");
  assert.equal(result.details.aborted, true);
  assert.equal(result.details.started, false);
  assert.equal(exec.calls.length, 0, "an already-cancelled turn must not launch anything");
  assert.match(result.content[0].text, /cancelled before the command started, so nothing ran/);
});

test("runRemoteExec reports an abort after start as unknown, not as a failure", async () => {
  const exec = hangingExec();
  const controller = new AbortController();
  const invocation = buildExecInvocation({ profile: "work", command: "sleep 60" });

  const running = runRemoteExec({ exec, invocation, timeoutSeconds: 30, signal: controller.signal });
  controller.abort();
  const outcome = await running;

  assert.equal(outcome.started, true);
  assert.equal(outcome.aborted, true);
  assert.equal(outcome.timedOut, false);
  const { details, text } = formatRemoteExecResult(outcome, {
    profile: "work",
    timeoutSeconds: 30,
    truncateTail,
    maxBytes,
    maxLines,
  });
  assert.equal(details.status, "indeterminate");
  assert.match(text, /the turn was cancelled/);
  assert.match(text, /Nothing was started or stopped/);
});

test("the default timeout is 300s and only positive integers override it", () => {
  assert.equal(DEFAULT_TIMEOUT_SECONDS, 300);
  assert.equal(resolveTimeoutSeconds(undefined), 300);
  assert.equal(resolveTimeoutSeconds(7), 7);
  assert.equal(resolveTimeoutSeconds(0), 300);
  assert.equal(resolveTimeoutSeconds(-5), 300);
  assert.equal(resolveTimeoutSeconds(1.5), 300);
  assert.equal(resolveTimeoutSeconds("30"), 300);
});

test("output is bounded with Pi's own truncateTail", async (t) => {
  if (!piApi) {
    t.skip("an installed pi is required to run pi's real truncateTail");
    return;
  }
  const stdout = Array.from({ length: 12000 }, (_, i) => `stdout line ${i} ${"x".repeat(40)}`).join("\n");
  const stderr = Array.from({ length: 6000 }, (_, i) => `stderr line ${i}`).join("\n");
  const exec = fixedExec({ stdout, stderr });
  const tool = createRemoteExecTool({
    profile: "work",
    exec,
    truncateTail: piApi.truncateTail,
    maxBytes: piApi.DEFAULT_MAX_BYTES,
    maxLines: piApi.DEFAULT_MAX_LINES,
  });

  const result = await tool.execute("call-1", { command: "big" });
  const text = result.content[0].text;
  const stdoutSection = text.slice(text.indexOf("--- stdout ---"), text.indexOf("--- stderr ---"));
  const stderrSection = text.slice(text.indexOf("--- stderr ---"));

  assert.ok(
    Buffer.byteLength(stdoutSection, "utf8") <= piApi.DEFAULT_MAX_BYTES + 200,
    `stdout section is bounded, got ${Buffer.byteLength(stdoutSection, "utf8")} bytes`,
  );
  assert.ok(stdoutSection.split("\n").length <= piApi.DEFAULT_MAX_LINES + 3);
  assert.ok(stderrSection.split("\n").length <= piApi.DEFAULT_MAX_LINES + 3);
  assert.match(stdoutSection, /\[stdout truncated: kept the last \d+\/12000 lines/);
  assert.match(stdoutSection, /stdout line 11999/, "the tail is what survives");
  assert.ok(!stdoutSection.includes("stdout line 0 "), "the head is dropped");
  assert.match(text, /^\[target: work\] status=ok exit=0\n/);
});

test("an exhausted capture buffer is reported as indeterminate", () => {
  const outcome = {
    started: true,
    timedOut: false,
    aborted: false,
    exitCode: 1,
    stdout: "partial",
    stderr: "",
    outputCapReached: true,
  };
  const { details, text } = formatRemoteExecResult(outcome, {
    profile: "work",
    timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
    truncateTail,
    maxBytes,
    maxLines,
  });
  assert.equal(details.status, "indeterminate");
  assert.match(text, /exceeded the adapter's buffer/);
});
