// Profile configuration: config.toml next to this package (overridable).
//
// The file is read-only for this tool. It never contains passwords and is never
// written by the CLI. Shape:
//
//   default_profile = "work"
//
//   [profiles.work]
//   backend = "native"                  # optional: defaults to "wsl"
//   wsl_distribution = "DistroName"     # optional: omit to use the WSL default
//   user   = "remote-user"
//   host   = "remote-host"
//   port   = 22                          # optional, default 22
//   known_hosts = 'C:\Users\me\.ssh\known_hosts'
//   persist = "30m"                       # optional, default 30m
//
// known_hosts is a Windows path. The WSL kernel converts it with wslpath so the
// WSL ssh reads exactly the Windows-side known_hosts file, and never writes to
// ~/.ssh inside WSL.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { CliError } from "./errors.js";
import { parseToml, TomlError } from "./toml.js";

export const CONFIG_PATH_ENV = "PI_REMOTE_CONFIG";
export const DEFAULT_PORT = 22;
export const DEFAULT_PERSIST = "30m";

// ssh's own time format: one or more <number><unit> components, e.g. 30, 30s,
// 1h30m, 1d, 2w. ControlPersist additionally accepts yes/no.
// ssh_config(5): suffixes s|m|h|d|w are case-insensitive.
const PERSIST_PATTERN = /^(?:yes|no|(?:[0-9]+[smhdwSMHDW]?)+)$/;
// A leading dash would be parsed as an ssh option; whitespace cannot be part of
// a user or host name.
const SAFE_TOKEN_PATTERN = /^[^\s-][^\s]*$/;

// The default lives beside the package itself, so a checkout keeps its profiles
// in one place regardless of the caller's working directory or drive layout.
export const DEFAULT_CONFIG_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "config.toml",
);

export function configPath(env) {
  const override = env[CONFIG_PATH_ENV];
  if (override !== undefined && override !== "") return override;
  return DEFAULT_CONFIG_PATH;
}

export function loadConfig(env) {
  const path = configPath(env);
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") {
      throw new CliError(
        `no profile config at ${path}. Create it (see README.md) or set ${CONFIG_PATH_ENV}.`,
      );
    }
    throw new CliError(`cannot read profile config ${path}: ${err.message}`);
  }

  let parsed;
  try {
    parsed = parseToml(text);
  } catch (err) {
    if (err instanceof TomlError) {
      throw new CliError(`invalid profile config ${path}: ${err.message}`);
    }
    throw err;
  }

  const profiles = parsed.profiles ?? Object.create(null);
  if (profiles === null || typeof profiles !== "object" || Array.isArray(profiles)) {
    throw new CliError(`invalid profile config ${path}: 'profiles' must be a table`);
  }
  const defaultProfile = parsed.default_profile;
  if (defaultProfile !== undefined && typeof defaultProfile !== "string") {
    throw new CliError(`invalid profile config ${path}: 'default_profile' must be a string`);
  }

  return { path, profiles, defaultProfile };
}

export function selectProfileName(config, requested) {
  if (requested) {
    if (!Object.hasOwn(config.profiles, requested)) {
      throw new CliError(
        `profile '${requested}' is not defined in ${config.path} (available: ${listNames(config)})`,
      );
    }
    return requested;
  }
  if (config.defaultProfile) {
    if (!Object.hasOwn(config.profiles, config.defaultProfile)) {
      throw new CliError(
        `default_profile '${config.defaultProfile}' is not defined in ${config.path} (available: ${listNames(config)})`,
      );
    }
    return config.defaultProfile;
  }
  const names = Object.keys(config.profiles);
  if (names.length === 1) return names[0];
  if (names.length === 0) {
    throw new CliError(`no profiles defined in ${config.path}`);
  }
  throw new CliError(
    `no profile selected: pass --profile NAME or set default_profile in ${config.path} (available: ${listNames(config)})`,
  );
}

export function resolveProfile(config, requested, { requireKnownHosts = true } = {}) {
  const name = selectProfileName(config, requested);
  const raw = config.profiles[name];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new CliError(`invalid profile config ${config.path}: profile '${name}' must be a table`);
  }

  const where = `profile '${name}' in ${config.path}`;
  const backend = raw.backend === undefined ? "wsl" : raw.backend;
  if (backend !== "wsl" && backend !== "native") {
    throw new CliError(`${where}: 'backend' must be 'wsl' or 'native' (got ${JSON.stringify(backend)})`);
  }
  const user = requireString(raw, "user", where);
  const host = requireString(raw, "host", where);
  // The Windows known_hosts file is only read when a new master is created, so
  // status/stop/exec must keep working when it is missing or unreadable.
  let knownHosts = null;
  if (raw.known_hosts !== undefined) {
    knownHosts = requireString(raw, "known_hosts", where);
  } else if (requireKnownHosts) {
    throw new CliError(`${where}: 'known_hosts' is required to create a master`);
  }

  if (!SAFE_TOKEN_PATTERN.test(user)) {
    throw new CliError(`${where}: 'user' must not be empty, contain whitespace or start with '-'`);
  }
  if (!SAFE_TOKEN_PATTERN.test(host)) {
    throw new CliError(`${where}: 'host' must not be empty, contain whitespace or start with '-'`);
  }

  let port = DEFAULT_PORT;
  if (raw.port !== undefined) {
    if (!Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) {
      throw new CliError(`${where}: 'port' must be an integer between 1 and 65535`);
    }
    port = raw.port;
  }

  let persist = DEFAULT_PERSIST;
  if (raw.persist !== undefined) {
    if (typeof raw.persist !== "string" || !PERSIST_PATTERN.test(raw.persist)) {
      throw new CliError(
        `${where}: 'persist' must be an ssh time value such as '30m', or 'yes'/'no' (got ${JSON.stringify(raw.persist)})`,
      );
    }
    persist = raw.persist;
  }

  let wslDistribution = null;
  if (raw.wsl_distribution !== undefined) {
    if (typeof raw.wsl_distribution !== "string" || raw.wsl_distribution.trim() === "") {
      throw new CliError(`${where}: 'wsl_distribution' must be a non-empty string when set`);
    }
    if (raw.wsl_distribution.startsWith("-")) {
      throw new CliError(`${where}: 'wsl_distribution' must not start with '-'`);
    }
    wslDistribution = raw.wsl_distribution;
  }

  return { name, backend, user, host, port, knownHosts, persist, wslDistribution };
}

function requireString(raw, key, where) {
  const value = raw[key];
  if (typeof value !== "string" || value === "") {
    throw new CliError(`${where}: '${key}' is required and must be a non-empty string`);
  }
  return value;
}

function listNames(config) {
  const names = Object.keys(config.profiles);
  return names.length === 0 ? "none" : names.join(", ");
}
