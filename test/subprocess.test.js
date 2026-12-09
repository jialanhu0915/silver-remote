// Black-box acceptance for the public cross-ecosystem interface documented in
// README.md ("作为子进程调用"): every case starts bin/pi-remote as a real child
// process, from an unrelated cwd (the drive root), and reads the result back
// from argv/stdin/stdout/stderr/exit code. This file imports no module from
// src/ and never calls into the CLI's code, so it can only see what a Python or
// PowerShell caller sees.
//
// Coverage boundary: the WSL kernel is replaced through the existing
// PI_REMOTE_CORE_SCRIPT seam with test/fixtures/argv-probe.sh, which echoes its
// argv and stdin and never connects to anything. So these cases prove the
// Windows CLI -> wsl.exe -> argv/stdio/exit-code plumbing of the public entry
// point, NOT ssh and NOT a real remote host. Kernel behaviour (hardening flags,
// quoting into the remote command string, the 255 diagnostic) is covered by
// test/core.bash against its own ssh stand-in. Nothing here needs Python: the
// README example is documentation, and this suite covers the same contract.
//
// scratch data: <project>/.scratch/<unique>/config.toml; cwd is the drive root
// skips: wsl.exe with a working default distribution is required (except for
// --help, which never reaches WSL).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { isAbsolute, join, parse } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { makeTempDir, wslUsable } from "./helpers.js";

const PROJECT_ROOT = fileURLToPath(new URL("..", import.meta.url));
const BIN = join(PROJECT_ROOT, "bin", "pi-remote");
const PROBE = fileURLToPath(new URL("./fixtures/argv-probe.sh", import.meta.url));

const CONFIG_TOML = `default_profile = "blackbox"

[profiles.blackbox]
user = "bb-user"
host = "bb-host.invalid"
port = 2222
`;

// A private config file in the project's .scratch, plus the drive root as cwd:
// an unrelated existing directory, so anything the CLI resolved relative to a
// repository would fail. The repository's own paths are only ever passed in
// absolute form.
function harness(t) {
  const dir = makeTempDir(t);
  const configPath = join(dir, "config.toml");
  writeFileSync(configPath, CONFIG_TOML, "utf8");
  return { cwd: parse(PROJECT_ROOT).root, configPath };
}

function runCli({ cwd, configPath }, argv, { input = Buffer.alloc(0), env = {} } = {}) {
  assert.ok(isAbsolute(BIN), `the public entry point must be launched by absolute path: ${BIN}`);
  const result = spawnSync(process.execPath, [BIN, ...argv], {
    cwd,
    input,
    env: {
      ...process.env,
      PI_REMOTE_CONFIG: configPath,
      PI_REMOTE_CORE_SCRIPT: PROBE,
      // WSL only forwards variables named here, and the probe needs its
      // stderr/exit-code switches; both default to a silent successful run.
      WSLENV: "PROBE_STDERR:PROBE_RC",
      PROBE_STDERR: "",
      PROBE_RC: "0",
      ...env,
    },
    timeout: 120000,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  assert.equal(result.error, undefined, `spawn failed: ${result.error && result.error.message}`);
  return result;
}

function skipWithoutWsl(t) {
  if (wslUsable()) return false;
  t.skip("wsl.exe with a working default distribution is required");
  return true;
}

function argLines(stdout) {
  return stdout
    .toString("utf8")
    .split("\n")
    .filter((line) => line.startsWith("arg="))
    .map((line) => line.slice("arg=".length));
}

test("the public entry point answers --help from an unrelated cwd", (t) => {
  const { cwd, configPath } = harness(t);
  // No config exists at the default location and none is needed: --help must
  // not depend on a profile, on APPDATA or on the working directory.
  const result = runCli({ cwd, configPath: join(cwd, "absent.toml") }, ["--help"]);

  assert.equal(result.status, 0);
  const stdout = result.stdout.toString("utf8");
  assert.match(stdout, /Usage:\n/);
  assert.match(stdout, /pi-remote exec/);
  assert.equal(result.stderr.length, 0, "help must not write to stderr");
});

test("exec forwards argv with spaces and quotes as separate arguments", (t) => {
  if (skipWithoutWsl(t)) return;
  const h = harness(t);
  // No newline: this case parses the probe's line output. Newline/emoji argv
  // boundaries are covered by test/wsl-probe.test.js.
  const remoteArgv = ["two  spaces", `a'b"c`, "tab\there", "--flag"];
  const result = runCli(h, ["exec", "--profile", "blackbox", "--", ...remoteArgv]);

  assert.equal(result.status, 0, `stderr: ${result.stderr.toString("utf8")}`);
  const stdout = result.stdout.toString("utf8");
  const args = argLines(result.stdout);
  assert.deepEqual(args.slice(-remoteArgv.length), remoteArgv, "remote argv must arrive intact");
  assert.ok(args.length > remoteArgv.length, "the probe also receives the resolved profile options");
  assert.match(stdout, /stdin-begin\nstdin-end\n$/, "an empty stdin must still reach the remote command");
  assert.ok(
    !result.stderr.toString("utf8").includes("arg="),
    "argv echoes must not leak onto stderr",
  );
});

test("exec forwards raw binary stdin and stdout bytes", (t) => {
  if (skipWithoutWsl(t)) return;
  const h = harness(t);
  const payload = Buffer.from([0x00, 0x01, 0xff, 0x0d, 0x0a, 0x62, 0x69, 0x6e, 0x00, 0xfe]);
  const result = runCli(h, ["exec", "--profile", "blackbox", "--", "cat"], { input: payload });

  assert.equal(result.status, 0, `stderr: ${result.stderr.toString("utf8")}`);
  const stdout = result.stdout;
  const begin = Buffer.from("stdin-begin\n", "utf8");
  const end = Buffer.from("stdin-end\n", "utf8");
  const start = stdout.indexOf(begin);
  const stop = stdout.lastIndexOf(end);
  assert.ok(start >= 0 && stop > start, `probe markers missing: ${stdout.toString("utf8")}`);
  assert.deepEqual(
    stdout.subarray(start + begin.length, stop),
    payload,
    "stdin bytes must reach the remote command and come back unchanged",
  );
});

test("exec returns a non-zero exit code and keeps stderr separate", (t) => {
  if (skipWithoutWsl(t)) return;
  const h = harness(t);
  const result = runCli(h, ["exec", "--profile", "blackbox", "--", "true"], {
    env: { PROBE_STDERR: "only-on-stderr", PROBE_RC: "7" },
  });

  assert.equal(result.status, 7, "the command's exit code must be the CLI's exit code");
  const stdout = result.stdout.toString("utf8");
  assert.match(stdout, /stdin-begin\nstdin-end\n$/);
  assert.ok(!stdout.includes("only-on-stderr"), "the stderr line must not appear on stdout");

  const stderr = result.stderr.toString("utf8");
  assert.match(stderr, /stderr-begin\nonly-on-stderr\nstderr-end/, "stderr must reach the caller unchanged");
  assert.ok(!stderr.includes("stdin-begin"), "stdout markers must not appear on stderr");
});

test("exec returns 255 unchanged and does not retry", (t) => {
  if (skipWithoutWsl(t)) return;
  const h = harness(t);
  // The probe exits 255. A caller cannot tell this apart from ssh's own 255, so
  // the contract is: pass it through untouched, do not reinterpret it, do not
  // run the command again.
  const result = runCli(h, ["exec", "--profile", "blackbox", "--", "true"], {
    env: { PROBE_STDERR: "channel-token", PROBE_RC: "255" },
  });

  assert.equal(result.status, 255, "255 must be passed through, not remapped to 0 or 1");
  assert.match(result.stdout.toString("utf8"), /stdin-end\n$/);
  const stderr = result.stderr.toString("utf8");
  assert.match(stderr, /channel-token/);
  assert.equal(
    (stderr.match(/stderr-begin/g) ?? []).length,
    1,
    "exactly one execution: the CLI must not retry a 255 result",
  );
});
