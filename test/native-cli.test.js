import assert from "node:assert/strict";
import { relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { main } from "../src/cli.js";
import { captureStream, fakeSpawn, PROFILE_TOML, writeConfig } from "./helpers.js";

const EXE = fileURLToPath(new URL("../bin/win32-x64/pi-remote-native.exe", import.meta.url));
const VERSION = "pi-remote-native 0.1.0";
const CONFIG = PROFILE_TOML + `backend = "native"

[profiles.old]
user = "legacy"
host = "legacy.invalid"
`;

function harness(t, { config = CONFIG, version = { status: 0, stdout: VERSION + "\r\n" }, code = 0 } = {}) {
  const path = writeConfig(t, config);
  const probes = [];
  const deps = {
    env: { PI_REMOTE_CONFIG: relative(process.cwd(), path) },
    platform: "win32",
    arch: "x64",
    spawn: fakeSpawn({ code }),
    nativeProbe(exe, args, options) {
      probes.push({ exe, args, options });
      return version;
    },
    stdout: captureStream(),
    stderr: captureStream(),
  };
  return { path, probes, deps };
}

test("only native profiles run the packaged helper with the resolved config and literal argv", async (t) => {
  const remote = ["-program", "", "--profile", "x y", `a'b\"`, "x\\", "☃\n&%"];
  for (const [argv, expected, code] of [
    [["start"], ["start", "--profile", "work"], 0],
    [["start", "--persist", "1h30m"], ["start", "--profile", "work", "--persist", "1h30m"], 0],
    [["status"], ["status", "--profile", "work"], 1],
    [["watch"], ["watch", "--profile", "work"], 0],
    [["stop"], ["stop", "--profile", "work"], 0],
    [["exec", "--profile", "work", "--", ...remote], ["exec", "--profile", "work", "--", ...remote], 255],
  ]) {
    const { deps, probes, path } = harness(t, { code });
    assert.equal(await main(argv, deps), code);
    assert.equal(probes.length, 1);
    assert.equal(probes[0].exe, EXE);
    assert.deepEqual(probes[0].args, ["--version"]);
    assert.equal(probes[0].options.stdio[0], "ignore");
    assert.equal(deps.spawn.calls.length, 1);
    const [call] = deps.spawn.calls;
    assert.equal(call.command, EXE);
    assert.deepEqual(call.args, expected);
    assert.equal(call.options.env.PI_REMOTE_CONFIG, path);
    assert.equal(call.options.stdio, "inherit");
    assert.equal(call.options.shell, false);
    assert.equal(deps.stderr.text + deps.stdout.text, "");
  }
  const { deps, probes } = harness(t);
  assert.equal(await main(["status", "--profile", "old"], deps), 0);
  assert.equal(probes.length, 0);
  assert.equal(deps.spawn.calls.length, 1);
  assert.equal(deps.spawn.calls[0].command, "wsl.exe");
});

test("helper --version accepts the exact line and stops on launch failure or incompatibility", async (t) => {
  const { deps } = harness(t);
  for (const stdout of [VERSION, VERSION + "\n", VERSION + "\r\n"]) {
    deps.nativeProbe = () => ({ status: 0, stdout });
    assert.equal(await main(["status"], deps), 0);
  }
  for (const [version, diagnostic] of [
    [{ error: Object.assign(new Error("ENOENT"), { code: "ENOENT" }) }, /cannot run native helper.*ENOENT/],
    [{ status: 1, stdout: VERSION }, /incompatible native helper/],
    ...["", "0.1.0", "pi-remote-native 0.1.1", VERSION + " ", VERSION + "\n\n"].map((stdout) => [
      { status: 0, stdout }, /incompatible native helper/,
    ]),
  ]) {
    const h = harness(t, { version });
    assert.equal(await main(["exec", "--", "cmd"], h.deps), 1);
    assert.equal(h.probes.length, 1);
    assert.equal(h.deps.spawn.calls.length, 0);
    assert.match(h.deps.stderr.text, diagnostic);
  }
});

test("unsupported native platform or backend value fails before any probe or launch", async (t) => {
  for (const [platform, arch, config, diagnostic] of [
    ["linux", "x64", CONFIG, /requires Windows x64/],
    ["win32", "arm64", CONFIG, /requires Windows x64/],
    ["win32", "x64", CONFIG.replace('backend = "native"', 'backend = "auto"'), /'backend' must be/],
  ]) {
    const { deps, probes } = harness(t, { config });
    assert.equal(await main(["status"], { ...deps, platform, arch }), 1);
    assert.match(deps.stderr.text, diagnostic);
    assert.equal(probes.length, 0);
    assert.equal(deps.spawn.calls.length, 0);
  }
});

test("watch keeps the parent SIGINT handler until helper exit and cleans it up on launch error", async (t) => {
  const before = process.listenerCount("SIGINT");
  const { deps } = harness(t);
  const result = main(["watch"], deps);
  assert.equal(process.listenerCount("SIGINT"), before + 1);
  process.emit("SIGINT");
  assert.equal(await result, 0);
  assert.equal(process.listenerCount("SIGINT"), before);

  deps.spawn = fakeSpawn({ error: "ENOENT" });
  assert.equal(await main(["watch"], deps), 1);
  assert.equal(process.listenerCount("SIGINT"), before);
  assert.equal(deps.spawn.calls.length, 1);
  assert.match(deps.stderr.text, /cannot run native helper.*ENOENT/);
});
