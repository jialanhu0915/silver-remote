import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildCoreArgs, main, parseInvocation } from "../src/cli.js";
import { CONFIG_PATH_ENV } from "../src/config.js";
import { CORE_INVOKE_SCRIPT } from "../src/wsl.js";
import { PROFILE_TOML, captureStream, fakeSpawn, makeTempDir, writeConfig } from "./helpers.js";

const PROJECT_ROOT = fileURLToPath(new URL("..", import.meta.url));
const CORE = "C:\\repo\\wsl\\pi-remote-core";

const NO_DISTRO_TOML = `[profiles.work]
user = "test-user"
host = "test-host"
port = 2222
known_hosts = 'C:\\Users\\tester\\.ssh\\known_hosts'
`;

function deps(t, { spawn, toml = PROFILE_TOML }) {
  const path = writeConfig(t, toml);
  const stdout = captureStream();
  const stderr = captureStream();
  return {
    env: { [CONFIG_PATH_ENV]: path },
    spawn,
    stdout,
    stderr,
    coreScriptPath: CORE,
    path,
  };
}

test("parseInvocation handles help, unknown commands and missing arguments", () => {
  assert.deepEqual(parseInvocation(["--help"]), { help: true });
  assert.deepEqual(parseInvocation(["help"]), { help: true });
  assert.deepEqual(parseInvocation(["start", "--help"]), { help: true });
  assert.throws(() => parseInvocation([]), /missing command/);
  assert.throws(() => parseInvocation(["bogus"]), /unknown command 'bogus'/);
  assert.throws(() => parseInvocation(["exec", "--profile", "p"]), /exec requires a command/);
  assert.throws(() => parseInvocation(["status", "--persist", "30m"]), /--persist is only valid for 'start'/);
  assert.throws(() => parseInvocation(["status", "--bogus"]), /unknown option '--bogus'/);
  assert.throws(() => parseInvocation(["start", "extra"]), /unexpected argument 'extra'/);
  assert.throws(() => parseInvocation(["start", "--profile"]), /--profile requires a value/);
});

test("parseInvocation keeps the command argv of exec verbatim", () => {
  const parsed = parseInvocation(["exec", "--profile", "p", "printf", "%s\n", "a b", "--profile", "x"]);
  assert.equal(parsed.command, "exec");
  assert.equal(parsed.profile, "p");
  assert.deepEqual(parsed.execArgv, ["printf", "%s\n", "a b", "--profile", "x"]);

  const terminated = parseInvocation(["exec", "--profile", "p", "--", "-leading-dash", "it's"]);
  assert.deepEqual(terminated.execArgv, ["-leading-dash", "it's"]);

  const dashOnly = parseInvocation(["exec", "--", "--profile"]);
  assert.deepEqual(dashOnly.execArgv, ["--profile"]);
});

test("buildCoreArgs passes resolved parameters as argv, never as a shell string", () => {
  const profile = {
    name: "work",
    user: "test-user",
    host: "test host with space",
    port: 2222,
    knownHosts: "C:\\Users\\te ster\\.ssh\\known_hosts",
    persist: "45m",
    wslDistribution: "Some Distro",
  };
  assert.deepEqual(buildCoreArgs({ command: "exec", execArgv: ["echo", "a b"] }, profile), [
    "exec",
    "--profile",
    "work",
    "--user",
    "test-user",
    "--host",
    "test host with space",
    "--port",
    "2222",
    "--known-hosts-win",
    "C:\\Users\\te ster\\.ssh\\known_hosts",
    "--expect-distribution",
    "Some Distro",
    "--",
    "echo",
    "a b",
  ]);
  assert.deepEqual(buildCoreArgs({ command: "start", persist: "30s" }, profile).slice(-2), ["--persist", "30s"]);

  // A reuse command must not carry an unknown known_hosts path.
  const reuse = buildCoreArgs({ command: "stop" }, { ...profile, knownHosts: null });
  assert.ok(!reuse.includes("--known-hosts-win"), `unexpected known_hosts in ${reuse.join(" ")}`);
  assert.deepEqual(reuse.slice(0, 2), ["stop", "--profile"]);
});

test("status/stop/exec run without a known_hosts entry in the profile", async (t) => {
  const toml = `[profiles.work]\nuser = "test-user"\nhost = "test-host"\nport = 2222\n`;
  for (const argv of [["status"], ["stop"], ["exec", "--", "echo", "hi"]]) {
    const spawn = fakeSpawn({ code: 0 });
    const d = deps(t, { spawn, toml });
    const code = await main(argv, d);
    assert.equal(code, 0, `expected ${argv[0]} to succeed without known_hosts`);
    assert.equal(spawn.calls.length, 1);
    assert.ok(!spawn.calls[0].args.includes("--known-hosts-win"));
  }
  // start still insists on it.
  const spawn = fakeSpawn({ code: 0 });
  const d = deps(t, { spawn, toml });
  const stderr = captureStream();
  assert.equal(await main(["start"], { ...d, stderr }), 1);
  assert.equal(spawn.calls.length, 0);
  assert.match(stderr.text, /'known_hosts' is required to create a master/);
});

test("start without wsl_distribution uses the WSL default and inherits stdio", async (t) => {
  const spawn = fakeSpawn({ code: 0 });
  const d = deps(t, { spawn, toml: NO_DISTRO_TOML });
  const code = await main(["start"], d);

  assert.equal(code, 0);
  assert.equal(spawn.calls.length, 1);
  const [call] = spawn.calls;
  assert.equal(call.command, "wsl.exe");
  assert.equal(call.options.shell, false);
  assert.equal(call.options.stdio, "inherit");
  assert.deepEqual(call.args.slice(0, 6), ["--exec", "bash", "-c", CORE_INVOKE_SCRIPT, "pi-remote-core", CORE]);
  assert.deepEqual(call.args.slice(6), [
    "start",
    "--profile",
    "work",
    "--user",
    "test-user",
    "--host",
    "test-host",
    "--port",
    "2222",
    "--known-hosts-win",
    "C:\\Users\\tester\\.ssh\\known_hosts",
    "--persist",
    "30m",
  ]);
  assert.equal(d.stdout.text, "");
  assert.equal(d.stderr.text, "");
});

test("start with wsl_distribution selects it explicitly and the profile persist", async (t) => {
  const spawn = fakeSpawn({ code: 0 });
  const d = deps(t, { spawn });
  assert.equal(await main(["start", "--profile", "work", "--persist", "30s"], d), 0);

  const [call] = spawn.calls;
  assert.deepEqual(call.args.slice(0, 4), ["--distribution", "Other", "--exec", "bash"]);
  assert.ok(call.args.includes("--expect-distribution"));
  assert.equal(call.args[call.args.indexOf("--expect-distribution") + 1], "Other");
  assert.equal(call.args[call.args.indexOf("--persist") + 1], "30s");
});

test("explicit wsl uses the same kernel and rejects watch before spawning", async (t) => {
  const spawn = fakeSpawn();
  const d = deps(t, { spawn, toml: PROFILE_TOML + 'backend = "wsl"\n' });
  d.nativeProbe = assert.fail;
  assert.equal(await main(["status"], d), 0);
  assert.equal(spawn.calls[0].command, "wsl.exe");
  assert.equal(await main(["watch"], d), 2);
  assert.match(d.stderr.text, /'watch' is only supported by the native backend/);
  assert.equal(spawn.calls.length, 1);
});

test("a missing distribution fails and never falls back to another one", async (t) => {
  const spawn = fakeSpawn({ code: 4294967295 });
  const d = deps(t, { spawn });
  const code = await main(["status"], d);

  assert.equal(code, 1);
  assert.equal(spawn.calls.length, 1, "exactly one wsl.exe attempt");
  const [call] = spawn.calls;
  assert.equal(call.args[call.args.indexOf("--distribution") + 1], "Other");
  assert.match(d.stderr.text, /wsl\.exe failed \(exit 4294967295\)/);
  assert.match(d.stderr.text, /--distribution "Other"/);
  assert.match(d.stderr.text, /wsl\.exe --list --quiet/);
  assert.match(d.stderr.text, /no other distribution was tried/);
});

test("exec passes the command as argv, inherits stdio and returns the remote exit code", async (t) => {
  const spawn = fakeSpawn({ code: 42 });
  const d = deps(t, { spawn, toml: NO_DISTRO_TOML });
  const code = await main(["exec", "--profile", "work", "--", "cat", "a b.txt"], d);

  assert.equal(code, 42);
  const [call] = spawn.calls;
  assert.equal(call.options.stdio, "inherit", "stdin must stay inherited for raw payloads");
  const coreArgs = call.args.slice(6);
  assert.deepEqual(coreArgs.slice(0, 1), ["exec"]);
  assert.ok(!coreArgs.includes("--persist"), "exec must not carry persist");
  assert.deepEqual(coreArgs.slice(coreArgs.indexOf("--")), ["--", "cat", "a b.txt"]);
});

test("missing config, unknown command and absent wsl.exe fail with actionable messages", async (t) => {
  const missing = deps(t, { spawn: fakeSpawn({ code: 0 }) });
  missing.env.PI_REMOTE_CONFIG = join(missing.path, "..", "nope.toml");
  const stderr1 = captureStream();
  assert.equal(await main(["status"], { ...missing, stderr: stderr1 }), 1);
  assert.match(stderr1.text, /no profile config at/);

  const usage = deps(t, { spawn: fakeSpawn({ code: 0 }) });
  const stderr2 = captureStream();
  assert.equal(await main(["bogus"], { ...usage, stderr: stderr2 }), 2);
  assert.match(stderr2.text, /unknown command 'bogus'/);
  assert.match(stderr2.text, /pi-remote --help/);

  const enoent = deps(t, { spawn: fakeSpawn({ error: "ENOENT" }) });
  const stderr3 = captureStream();
  assert.equal(await main(["status"], { ...enoent, stderr: stderr3 }), 1);
  assert.match(stderr3.text, /cannot run wsl\.exe: not found/);
});

test("PI_REMOTE_CORE_SCRIPT swaps the kernel script for the manual TTY probe", async (t) => {
  const spawn = fakeSpawn({ code: 0 });
  const d = deps(t, { spawn, toml: NO_DISTRO_TOML });
  delete d.coreScriptPath;
  d.env.PI_REMOTE_CORE_SCRIPT = "C:\\repo\\test\\fixtures\\tty-probe.sh";
  assert.equal(await main(["start"], d), 0);
  assert.equal(spawn.calls[0].args[5], "C:\\repo\\test\\fixtures\\tty-probe.sh");
});

test("test scratch data stays inside the project", (t) => {
  const dir = makeTempDir(t);
  // Exactly <project>/.scratch/<unique>: not the OS temp dir, not AppData.
  assert.equal(dirname(dir), join(PROJECT_ROOT, ".scratch"));
});

test("--help documents the persist and no-auto-connect semantics", async () => {
  const stdout = captureStream();
  const code = await main(["--help"], { stdout, stderr: captureStream(), env: {} });
  assert.equal(code, 0);
  assert.match(stdout.text, /idle timeout, not a deadline/);
  assert.match(stdout.text, /Requires an interactive terminal/);
  assert.match(stdout.text, /never opens a connection/);
  assert.match(stdout.text, /not a permission boundary/);
  assert.match(stdout.text, /1h30m/);
  assert.match(stdout.text, /Exit 0 when alive, non-zero/);
  assert.match(stdout.text, /only start reads the profile's known_hosts/);
  assert.match(stdout.text, /does not prove which/);
});
