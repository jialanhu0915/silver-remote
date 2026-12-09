// Runs test/core.bash inside WSL. The suite itself replaces ssh with a stub, so
// no connection is attempted for any target; it only exercises the kernel's
// guards, flags, socket naming, quoting and exit-code behaviour.
//
// Scratch data lives in the project's own .scratch/. The suite needs real 0700
// modes, so if that filesystem cannot store them it reports itself blocked
// (exit 3) and this test skips with the reason instead of weakening assertions.
//
// Skips when wsl.exe or the WSL default distribution is unavailable.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildWslArgs } from "../src/wsl.js";
import { wslUsable } from "./helpers.js";

const PROJECT_ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRATCH = join(PROJECT_ROOT, ".scratch");

const CORE = fileURLToPath(new URL("../wsl/pi-remote-core", import.meta.url));
const CORE_SUITE = fileURLToPath(new URL("./core.bash", import.meta.url));

test("WSL kernel suite passes inside the WSL default distribution", (t) => {
  if (!wslUsable()) {
    t.skip("wsl.exe with a working default distribution is required");
    return;
  }

  const args = buildWslArgs({
    distribution: null,
    coreScriptWinPath: CORE_SUITE,
    coreArgs: [CORE],
  });
  const result = spawnSync("wsl.exe", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 300000,
  });

  assert.equal(result.error, undefined, `spawn failed: ${result.error && result.error.message}`);
  const output = result.stdout ?? "";

  if (result.status === 3) {
    const blocked = output
      .split(/\r?\n/)
      .find((line) => line.startsWith("# blocked:")) ?? "kernel suite reported itself blocked";
    t.skip(blocked.replace(/^# blocked:\s*/, ""));
    return;
  }

  const failing = output
    .split(/\r?\n/)
    .filter((line) => line.startsWith("not ok"))
    .join("\n");
  assert.equal(failing, "", `failing kernel assertions:\n${failing}`);
  assert.match(output, /# \d+ passed, 0 failed/, `suite summary missing:\n${output}`);
  assert.equal(result.status, 0, `kernel suite failed:\n${output}\n${result.stderr}`);

  // The suite must keep its scratch data inside the project and clean it up.
  const leftovers = existsSync(SCRATCH)
    ? readdirSync(SCRATCH, { withFileTypes: true })
        .filter((entry) => entry.name.startsWith("core-suite."))
        .map((entry) => entry.name)
    : [];
  assert.deepEqual(leftovers, [], "the kernel suite must remove its .scratch work dir");
});

test("the kernel script parses as bash", (t) => {
  if (!wslUsable()) {
    t.skip("wsl.exe with a working default distribution is required");
    return;
  }
  const check = spawnSync(
    "wsl.exe",
    ["--exec", "bash", "-c", 'exec bash -n "$(wslpath -u "$1")"', "x", CORE],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120000 },
  );
  assert.equal(check.status, 0, `bash -n failed: ${check.stderr}`);
});
