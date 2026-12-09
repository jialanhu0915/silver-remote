// End-to-end probes through real wsl.exe. They prove the parts only the real
// bridge can prove: argv boundaries for spaces/quotes/newlines/UTF-8, byte-exact
// stdin and stdout, exit-code passthrough, and how a wrong `wsl_distribution`
// fails. No SSH connection is made: the probe is a small bash script, and the
// distribution failure happens before any profile runs.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { main } from "../src/cli.js";
import { buildWslArgs } from "../src/wsl.js";
import { captureStream, makeTempDir, wslUsable } from "./helpers.js";

const PROBE = fileURLToPath(new URL("./fixtures/argv-probe.sh", import.meta.url));

function runProbe(argv, { input = Buffer.alloc(0) } = {}) {
  const args = buildWslArgs({
    distribution: null,
    coreScriptWinPath: PROBE,
    coreArgs: argv,
  });
  return spawnSync("wsl.exe", args, {
    input,
    timeout: 120000,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

test("argv boundaries survive Windows -> wsl.exe -> bash", (t) => {
  if (!wslUsable()) {
    t.skip("wsl.exe with a working default distribution is required");
    return;
  }
  const argv = ["exec", "--", "ls -l", `a'b"c`, "tab\there", "new\nline", "emoji😀", "--flag"];
  const result = runProbe(argv);
  assert.equal(result.status, 0, `probe failed: ${result.stderr}`);

  const expected =
    `argc=${argv.length}\n` + argv.map((arg) => `arg=${arg}\n`).join("") + "stdin-begin\nstdin-end\n";
  assert.equal(result.stdout.toString("utf8"), expected);
});

test("stdin payload bytes and exit code pass through unchanged", (t) => {
  if (!wslUsable()) {
    t.skip("wsl.exe with a working default distribution is required");
    return;
  }
  const payload = Buffer.from([0x00, 0x01, 0x02, 0xff, 0x0d, 0x0a, 0x62, 0x69, 0x6e, 0x00, 0xfe]);
  const argv = ["exec", "--", "cat"];
  const echo = runProbe(argv, { input: payload });
  assert.equal(echo.status, 0, `echo probe failed: ${echo.stderr}`);
  const head = Buffer.from(
    `argc=${argv.length}\n` + argv.map((arg) => `arg=${arg}\n`).join("") + "stdin-begin\n",
    "utf8",
  );
  const tail = Buffer.from("stdin-end\n", "utf8");
  const body = echo.stdout.subarray(head.length, echo.stdout.length - tail.length);
  assert.deepEqual(body, payload, "stdin bytes must reach the script untouched");

  const failing = runProbe(["--exit", "42"]);
  assert.equal(failing.status, 42, "exit code must be passed through to Windows");
});

test("a wsl_distribution that does not exist fails without falling back", async (t) => {
  if (!wslUsable()) {
    t.skip("wsl.exe with a working default distribution is required");
    return;
  }
  const dir = makeTempDir(t);
  const configPath = join(dir, "config.toml");
  writeFileSync(
    configPath,
    `[profiles.work]
wsl_distribution = "pi-remote-no-such-distribution"
user = "tester"
host = "host.example"
known_hosts = 'C:\\\\Users\\\\tester\\\\.ssh\\\\known_hosts'
`,
    "utf8",
  );

  const stderr = captureStream();
  const code = await main(["status"], {
    env: { PI_REMOTE_CONFIG: configPath, APPDATA: dir },
    spawn,
    stdout: captureStream(),
    stderr,
    wslStdio: ["ignore", "ignore", "ignore"],
  });

  assert.equal(code, 1);
  assert.match(stderr.text, /wsl\.exe failed \(exit 4294967295\)/);
  assert.match(stderr.text, /--distribution "pi-remote-no-such-distribution"/);
  assert.match(stderr.text, /wsl\.exe --list --quiet/);
  assert.match(stderr.text, /no other distribution was tried/);
});
