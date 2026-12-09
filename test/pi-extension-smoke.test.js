// Offline smoke against the Pi that is actually installed (Pi 1.8.x). It proves
// that this checkout's extension entry, not a copy, is what Pi loads, and what
// the adapter does during a real session start.
//
// Everything runs offline: PI_OFFLINE=1 and the version check are set, the
// agent directory and the session directory are redirected into this suite's
// .scratch/<unique>/ directory, the working directory is that same directory (so
// no project configuration or context file is picked up), no prompt is ever
// sent, and no model is called. --help and --mode rpc with a get_state command
// are the only Pi invocations.
//
// Coverage boundary: a session is started, so session_start runs for real, but
// remote_exec is never *called* here - that needs a model. The tool's argv,
// exit codes, timeout and output bound are covered by test/pi-adapter.test.js
// through the real CLI and the argv probe.
//
// skips: an installed pi on PATH.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { findInstalledPi, makeTempDir } from "./helpers.js";

const PROJECT_ROOT = fileURLToPath(new URL("..", import.meta.url));
const ENTRY = join(PROJECT_ROOT, "adapters", "pi", "index.js");
const installedPi = findInstalledPi();

function skipWithoutPi(t) {
  if (installedPi) return false;
  t.skip("no installed pi on PATH: locates pi via where.exe/which, installs nothing");
  return true;
}

// One isolated corner per test: config dir, session dir and working directory.
function isolate(t) {
  const dir = makeTempDir(t);
  return {
    cwd: dir,
    env: {
      PI_CODING_AGENT_DIR: join(dir, "agent"),
      PI_CODING_AGENT_SESSION_DIR: join(dir, "sessions"),
      PI_OFFLINE: "1",
      PI_SKIP_VERSION_CHECK: "1",
    },
    sessionsDir: join(dir, "sessions"),
  };
}

function runPi({ cwd, env }, args, { input = "" } = {}) {
  const result = spawnSync(process.execPath, [installedPi.cliPath, ...args], {
    cwd,
    input,
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 180000,
    windowsHide: true,
  });
  assert.equal(result.error, undefined, `pi did not run: ${result.error && result.error.message}`);
  return result;
}

function records(stdout) {
  return stdout
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "")
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        throw new Error(`RPC stdout must be JSON lines, got: ${line}`);
      }
    });
}

function startRpcSession(t, flags) {
  const sandbox = isolate(t);
  const result = runPi(sandbox, ["--mode", "rpc", "-e", ENTRY, ...flags], {
    input: '{"type":"get_state"}\n',
  });
  return { sandbox, result, records: records(result.stdout) };
}

test("the installed Pi is the 1.8 line this adapter targets", (t) => {
  if (skipWithoutPi(t)) return;
  const sandbox = isolate(t);
  const result = runPi(sandbox, ["--version"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout.trim(), /^1\.8\./, `installed pi reports ${result.stdout.trim()}`);
});

test("pi loads the extension entry and lists its two flags", (t) => {
  if (skipWithoutPi(t)) return;
  const sandbox = isolate(t);

  const withExtension = runPi(sandbox, ["-e", ENTRY, "--help"]);
  assert.equal(withExtension.status, 0, withExtension.stderr);
  assert.equal(withExtension.stderr, "", "loading the extension must not write to stderr");
  assert.match(withExtension.stdout, /--remote <value>/);
  assert.match(withExtension.stdout, /--remote-profile <value>/);
  assert.match(withExtension.stdout, /--remote-cwd <value>/);

  const withoutExtension = runPi(sandbox, ["--help"]);
  assert.equal(withoutExtension.status, 0, withoutExtension.stderr);
  assert.ok(
    !withoutExtension.stdout.includes("--remote-profile"),
    "the flags come from this extension, not from pi itself",
  );
});

test("a session without --remote starts normally and enables nothing", (t) => {
  if (skipWithoutPi(t)) return;
  const { sandbox, result, records } = startRpcSession(t, []);

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    records.filter((record) => record.type === "extension_error"),
    [],
    "no mode must not fail",
  );
  assert.deepEqual(
    records.filter((record) => record.type === "extension_ui_request"),
    [],
    "no mode must stay silent: no remote path was requested",
  );
  const state = records.find((record) => record.type === "response" && record.command === "get_state");
  assert.equal(state.success, true);
  assert.ok(
    state.data.sessionFile.startsWith(sandbox.sessionsDir),
    `the session must stay in the isolated directory, got ${state.data.sessionFile}`,
  );
});

test("--remote exec --remote-profile <name> enables remote_exec for that alias", (t) => {
  if (skipWithoutPi(t)) return;
  const { result, records } = startRpcSession(t, [
    "--remote",
    "exec",
    "--remote-profile",
    "work",
  ]);

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    records.filter((record) => record.type === "extension_error"),
    [],
    "registering remote_exec must not report an extension error",
  );
  const notify = records.find(
    (record) => record.type === "extension_ui_request" && record.method === "notify",
  );
  assert.ok(notify, `expected the enable notification, got: ${result.stdout}`);
  assert.match(notify.message, /remote_exec enabled for profile "work"/);
  assert.equal(notify.notifyType, "info");
  assert.ok(
    !/@/.test(notify.message),
    "the notification names the alias only, never an account or a host",
  );
});

for (const [flags, expected] of [
  [["--remote", "browse", "--remote-profile", "work"], /not implemented in this stage/],
  [["--remote", "exec"], /needs an explicit profile name/],
  [["--remote", "exec", "--remote-profile", "work", "--remote-cwd", "/srv/app"], /only valid for --remote full/],
  [["--remote-profile", "work"], /needs --remote exec/],
]) {
  test(`[${flags.join(" ")}] is refused with a clear error`, (t) => {
    if (skipWithoutPi(t)) return;
    const { result, records } = startRpcSession(t, flags);

    const errors = records.filter((record) => record.type === "extension_error");
    assert.equal(errors.length, 1, `expected one extension error, got: ${result.stdout}`);
    assert.equal(errors[0].event, "session_start");
    assert.match(errors[0].error, expected);
    assert.deepEqual(
      records.filter(
        (record) => record.type === "extension_ui_request" && record.notifyType === "info",
      ),
      [],
      "a refused request must not claim remote_exec is enabled",
    );
    assert.match(
      records.find((record) => record.notifyType === "error").message,
      expected,
      "the refusal must also reach the user as an error notification",
    );
  });
}

// --remote full takes over read/write/edit/bash. Pi cannot be asked for its tool
// list over RPC, so what is checked here is the session-level contract: the
// mode starts without an extension error, states its target and mode through the
// notification and the footer, and touches nothing remote while starting.
test("--remote full --remote-profile <name> --remote-cwd <dir> states its target and stays offline", (t) => {
  if (skipWithoutPi(t)) return;
  const { sandbox, result, records } = startRpcSession(t, [
    "--remote",
    "full",
    "--remote-profile",
    "work",
    "--remote-cwd",
    "/srv/app",
  ]);

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    records.filter((record) => record.type === "extension_error"),
    [],
    "full must not report an extension error",
  );
  const notify = records.find(
    (record) => record.type === "extension_ui_request" && record.method === "notify",
  );
  assert.ok(notify, `expected the enable notification, got: ${result.stdout}`);
  assert.equal(notify.notifyType, "info");
  assert.match(notify.message, /--remote full for profile "work"/);
  assert.match(notify.message, /\/srv\/app/);
  assert.ok(!/@/.test(notify.message), "the notification names the alias only");

  const status = records.find(
    (record) => record.type === "extension_ui_request" && record.method === "setStatus",
  );
  assert.ok(status, `expected a footer status, got: ${result.stdout}`);
  assert.equal(status.statusKey, "silver-pi-remote");
  assert.match(status.statusText, /"work"/);
  assert.match(status.statusText, /\/srv\/app/);

  const state = records.find((record) => record.type === "response" && record.command === "get_state");
  assert.equal(state.success, true);
  assert.ok(state.data.sessionFile.startsWith(sandbox.sessionsDir));
});

// A requested full session whose configuration is incomplete still has to fail
// closed: it must not throw from session_start (Pi may swallow that and leave the
// local tools answering) and it must not claim to be enabled.
test("--remote full without --remote-cwd fails closed instead of falling back to local tools", (t) => {
  if (skipWithoutPi(t)) return;
  const { result, records } = startRpcSession(t, ["--remote", "full", "--remote-profile", "work"]);

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    records.filter((record) => record.type === "extension_error"),
    [],
    "full must not throw from session_start: the routing has to stay in place",
  );
  const error = records.find(
    (record) => record.type === "extension_ui_request" && record.notifyType === "error",
  );
  assert.ok(error, `expected an error notification, got: ${result.stdout}`);
  assert.match(error.message, /--remote-cwd/);
  const status = records.find(
    (record) => record.type === "extension_ui_request" && record.method === "setStatus",
  );
  assert.ok(status, `expected a footer status, got: ${result.stdout}`);
  assert.match(status.statusText, /failed/);
  assert.deepEqual(
    records.filter(
      (record) => record.type === "extension_ui_request" && record.notifyType === "info",
    ),
    [],
    "a broken full session must not claim to be enabled",
  );
});
