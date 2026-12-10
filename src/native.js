import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { CONFIG_PATH_ENV } from "./config.js";
import { CliError } from "./errors.js";

const NATIVE_EXE = fileURLToPath(new URL("../bin/win32-x64/pi-remote-native.exe", import.meta.url));
const NATIVE_VERSION = "pi-remote-native 0.1.0";

function verifyNativeHelper(probe, env) {
  const result = probe(NATIVE_EXE, ["--version"], {
    shell: false,
    stdio: ["ignore", "pipe", "ignore"],
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: 4096,
    env,
  });
  if (result.error) {
    throw new CliError(`cannot run native helper ${NATIVE_EXE}: ${result.error.message}`);
  }
  const validLines = [NATIVE_VERSION, `${NATIVE_VERSION}\n`, `${NATIVE_VERSION}\r\n`];
  if (result.status !== 0 || !validLines.includes(result.stdout)) {
    throw new CliError(`incompatible native helper ${NATIVE_EXE}: expected '${NATIVE_VERSION}' from --version`);
  }
}

export async function runNative(invocation, profileName, configPath, {
  env, spawn, probe = spawnSync, platform = process.platform, arch = process.arch,
}) {
  if (platform !== "win32" || arch !== "x64") {
    throw new CliError(`the native backend requires Windows x64 (running ${platform} ${arch})`);
  }
  const childEnv = { ...env };
  // Node enumerates env keys case-sensitively but Windows passes only one
  // spelling of each key. Replace any casing of the caller's relative path.
  for (const key of Object.keys(childEnv)) {
    if (key.toUpperCase() === CONFIG_PATH_ENV) delete childEnv[key];
  }
  childEnv[CONFIG_PATH_ENV] = resolve(configPath);
  verifyNativeHelper(probe, childEnv);

  const args = [invocation.command, "--profile", profileName];
  if (invocation.persist !== null) args.push("--persist", invocation.persist);
  if (invocation.command === "exec") args.push("--", ...invocation.execArgv);

  // Windows delivers console Ctrl+C to both processes. Let the helper send
  // its stop request and report the outcome before this wrapper exits.
  const onInterrupt = () => {};
  if (invocation.command === "watch") process.on("SIGINT", onInterrupt);
  try {
    return await new Promise((resolveExit, reject) => {
      const child = spawn(NATIVE_EXE, args, { shell: false, stdio: "inherit", env: childEnv });
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        if (code !== null) resolveExit(code);
        else reject(new Error(`terminated by signal ${signal}`));
      });
    });
  } catch (err) {
    throw new CliError(`cannot run native helper ${NATIVE_EXE}: ${err.message}`);
  } finally {
    if (invocation.command === "watch") process.removeListener("SIGINT", onInterrupt);
  }
}
