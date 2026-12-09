// Shared test helpers: a controllable spawn stand-in and temp config files.
// Nothing here touches AppData, ~/.ssh, the OS temp dir or the network: scratch
// data lives in a unique subdirectory of the project's own .scratch/.

import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT_ROOT = fileURLToPath(new URL("..", import.meta.url));

// Suites that need a real WSL bridge skip with this check instead of failing on
// machines without wsl.exe or a working default distribution.
export function wslUsable() {
  const probe = spawnSync("wsl.exe", ["--exec", "true"], { stdio: "ignore", timeout: 120000 });
  return !probe.error && probe.status === 0;
}

export function fakeSpawn({ code = 0, signal = null, error = null } = {}) {
  const calls = [];
  const spawn = (command, args, options) => {
    const child = new EventEmitter();
    calls.push({ command, args, options, child });
    setImmediate(() => {
      if (error !== null) {
        const err = typeof error === "string" ? Object.assign(new Error(error), { code: error }) : error;
        child.emit("error", err);
        return;
      }
      child.emit("exit", code, signal);
    });
    return child;
  };
  spawn.calls = calls;
  return spawn;
}

export function captureStream() {
  const chunks = [];
  return {
    write(chunk) {
      chunks.push(String(chunk));
      return true;
    },
    get text() {
      return chunks.join("");
    },
  };
}

export function makeTempDir(t) {
  const scratch = join(PROJECT_ROOT, ".scratch");
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, "test-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

export function writeConfig(t, contents) {
  const dir = makeTempDir(t);
  const path = join(dir, "config.toml");
  writeFileSync(path, contents, "utf8");
  return path;
}

export const PROFILE_TOML = `default_profile = "work"

[profiles.work]
wsl_distribution = "Other"
user = "test-user"
host = "test-host"
port = 2222
known_hosts = 'C:\\Users\\tester\\.ssh\\known_hosts'
persist = "45m"
`;

// Locates the Pi installation that is actually on PATH, without installing or
// downloading anything: npm-global layout puts the launchers next to
// node_modules/<scope>/<package>. Returns null when Pi is not installed, so the
// suites that need it skip instead of failing.
export function findInstalledPi() {
  const locator = process.platform === "win32" ? "where.exe" : "which";
  const probe = spawnSync(locator, ["pi"], { encoding: "utf8", timeout: 60000 });
  if (probe.error || probe.status !== 0) return null;
  for (const line of probe.stdout.split(/\r?\n/)) {
    const launcher = line.trim();
    if (launcher === "") continue;
    const packageDir = join(dirname(launcher), "node_modules", "@earendil-works", "pi-coding-agent");
    const cliPath = join(packageDir, "dist", "bundle", "cli.js");
    if (existsSync(cliPath)) return { launcher, packageDir, cliPath };
  }
  return null;
}
