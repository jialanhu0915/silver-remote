import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";

import { CliError } from "../src/errors.js";
import {
  CONFIG_PATH_ENV,
  DEFAULT_CONFIG_PATH,
  DEFAULT_PERSIST,
  DEFAULT_PORT,
  configPath,
  loadConfig,
  resolveProfile,
  selectProfileName,
} from "../src/config.js";
import { PROFILE_TOML, writeConfig } from "./helpers.js";

const TWO_PROFILES = `[profiles.a]
user = "ua"
host = "ha"
known_hosts = 'C:\\kh'

[profiles.b]
user = "ub"
host = "hb"
known_hosts = 'C:\\kh'
`;

test("config path defaults beside the package and can be overridden", () => {
  assert.equal(configPath({}), DEFAULT_CONFIG_PATH);
  assert.equal(configPath({ APPDATA: "C:\\ignored" }), DEFAULT_CONFIG_PATH);
  assert.equal(configPath({ [CONFIG_PATH_ENV]: "D:\\cfg\\config.toml" }), "D:\\cfg\\config.toml");
});

test("a missing config file is an error that names the path", (t) => {
  const path = join(writeConfig(t, "x = 1\n"), "..", "does-not-exist.toml");
  assert.throws(
    () => loadConfig({ [CONFIG_PATH_ENV]: path }),
    (err) => err instanceof CliError && err.message.includes("no profile config") && err.message.includes(path),
  );
});

test("a malformed config file is an error that names the file and line", (t) => {
  const path = writeConfig(t, "[profiles.a]\nuser = [1]\n");
  assert.throws(
    () => loadConfig({ [CONFIG_PATH_ENV]: path }),
    (err) => err instanceof CliError && err.message.includes(path) && /line 2:/.test(err.message),
  );
});

test("profile selection: explicit, default_profile, single profile", (t) => {
  const config = loadConfig({ [CONFIG_PATH_ENV]: writeConfig(t, PROFILE_TOML) });
  assert.equal(selectProfileName(config, "work"), "work");
  assert.equal(selectProfileName(config, null), "work");

  const single = loadConfig({ [CONFIG_PATH_ENV]: writeConfig(t, TWO_PROFILES.replace(/\[profiles\.b\][\s\S]*/, "")) });
  assert.equal(selectProfileName(single, null), "a");

  const two = loadConfig({ [CONFIG_PATH_ENV]: writeConfig(t, TWO_PROFILES) });
  assert.throws(
    () => selectProfileName(two, null),
    (err) => err instanceof CliError && /available: a, b/.test(err.message),
  );
  assert.throws(
    () => selectProfileName(two, "nope"),
    (err) => err instanceof CliError && /profile 'nope' is not defined/.test(err.message),
  );
});

test("profile resolution applies defaults and keeps literal Windows paths", (t) => {
  const config = loadConfig({ [CONFIG_PATH_ENV]: writeConfig(t, PROFILE_TOML) });
  const profile = resolveProfile(config, "work");
  assert.deepEqual(profile, {
    name: "work",
    backend: "wsl",
    user: "test-user",
    host: "test-host",
    port: 2222,
    knownHosts: "C:\\Users\\tester\\.ssh\\known_hosts",
    persist: "45m",
    wslDistribution: "Other",
  });

  const bare = loadConfig({
    [CONFIG_PATH_ENV]: writeConfig(t, `[profiles.p]\nuser = "u"\nhost = "h"\nknown_hosts = 'C:\\kh'\n`),
  });
  const defaults = resolveProfile(bare, "p");
  assert.equal(defaults.port, DEFAULT_PORT);
  assert.equal(defaults.persist, DEFAULT_PERSIST);
  assert.equal(defaults.wslDistribution, null);
});

test("backend accepts exactly wsl or native when set", (t) => {
  for (const value of ['"wsl"', '"native"', '"Native"', '""', '"wsl "', '"other"', 'false', '1']) {
    const config = loadConfig({
      [CONFIG_PATH_ENV]: writeConfig(t, PROFILE_TOML + `backend = ${value}\n`),
    });
    if (value === '"wsl"' || value === '"native"') {
      assert.equal(resolveProfile(config, "work").backend, JSON.parse(value));
    } else {
      assert.throws(() => resolveProfile(config, "work"), /'backend' must be 'wsl' or 'native'/);
    }
  }
});

test("profile validation rejects unsafe or unusable values", (t) => {
  const cases = [
    [`[profiles.p]\nhost = "h"\nknown_hosts = 'C:\\kh'\n`, /'user' is required/],
    [`[profiles.p]\nuser = "u"\nknown_hosts = 'C:\\kh'\n`, /'host' is required/],
    [`[profiles.p]\nuser = "u"\nhost = "h"\n`, /'known_hosts' is required to create a master/],
    [`[profiles.p]\nuser = "-oProxyCommand=evil"\nhost = "h"\nknown_hosts = 'C:\\kh'\n`, /must not be empty, contain whitespace or start with '-'/],
    [`[profiles.p]\nuser = "u"\nhost = "h h"\nknown_hosts = 'C:\\kh'\n`, /must not be empty, contain whitespace or start with '-'/],
    [`[profiles.p]\nuser = "u"\nhost = "h"\nport = 0\nknown_hosts = 'C:\\kh'\n`, /'port' must be an integer/],
    [`[profiles.p]\nuser = "u"\nhost = "h"\nport = 70000\nknown_hosts = 'C:\\kh'\n`, /'port' must be an integer/],
    [`[profiles.p]\nuser = "u"\nhost = "h"\npersist = "30 m"\nknown_hosts = 'C:\\kh'\n`, /'persist' must be an ssh time value/],
    [`[profiles.p]\nuser = "u"\nhost = "h"\nwsl_distribution = ""\nknown_hosts = 'C:\\kh'\n`, /'wsl_distribution' must be a non-empty string/],
  ];
  for (const [text, pattern] of cases) {
    const config = loadConfig({ [CONFIG_PATH_ENV]: writeConfig(t, text) });
    assert.throws(
      () => resolveProfile(config, "p"),
      (err) => err instanceof CliError && pattern.test(err.message),
      `expected rejection for ${JSON.stringify(text)}`,
    );
  }
});

test("persist accepts ssh time formats and rejects everything else", (t) => {
  const profile = (value) =>
    `[profiles.p]\nuser = "u"\nhost = "h"\npersist = "${value}"\nknown_hosts = 'C:\\kh'\n`;

  for (const value of ["30", "30s", "1h30m", "1d", "2w", "1H30M", "1h30", "yes", "no"]) {
    const config = loadConfig({ [CONFIG_PATH_ENV]: writeConfig(t, profile(value)) });
    assert.equal(resolveProfile(config, "p").persist, value, `expected ${value} to be accepted`);
  }
  for (const value of ["", "h", "1x", "-1", "1.5h", "1h 30m", "yes please", "1h30m!"]) {
    const config = loadConfig({ [CONFIG_PATH_ENV]: writeConfig(t, profile(value)) });
    assert.throws(
      () => resolveProfile(config, "p"),
      (err) => err instanceof CliError && /'persist' must be an ssh time value/.test(err.message),
      `expected rejection for ${JSON.stringify(value)}`,
    );
  }
});

test("known_hosts is only required when creating a master", (t) => {
  const config = loadConfig({
    [CONFIG_PATH_ENV]: writeConfig(t, `[profiles.p]\nuser = "u"\nhost = "h"\n`),
  });
  assert.equal(resolveProfile(config, "p", { requireKnownHosts: false }).knownHosts, null);
  assert.throws(
    () => resolveProfile(config, "p", { requireKnownHosts: true }),
    (err) => err instanceof CliError && /'known_hosts' is required to create a master/.test(err.message),
  );
  // An empty value is a config error even for reuse: the key exists but is unusable.
  const empty = loadConfig({
    [CONFIG_PATH_ENV]: writeConfig(t, `[profiles.p]\nuser = "u"\nhost = "h"\nknown_hosts = ""\n`),
  });
  assert.throws(
    () => resolveProfile(empty, "p", { requireKnownHosts: false }),
    (err) => err instanceof CliError && /'known_hosts' is required/.test(err.message),
  );
});
