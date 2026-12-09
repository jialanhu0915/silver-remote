// Stage 3 acceptance for --remote full: read, write, edit, bash and the user's
// ! / !! act on the remote host through the public CLI, and only there.
//
// These cases do not need a model. Pi's own tool implementations are the real
// ones from the installed Pi (createReadToolDefinition, createWriteToolDefinition,
// createEditToolDefinition, createBashToolDefinition), the extension entry is
// loaded for real, and every operation goes through the real Windows CLI
// (bin/pi-remote) with the real wsl.exe bridge. Only the WSL kernel is replaced,
// through the existing PI_REMOTE_CORE_SCRIPT seam, by
// test/fixtures/fake-remote-kernel.sh: instead of opening an ssh session it runs
// the remote command inside WSL. That makes the "remote host" a directory of
// this suite's own .scratch/<unique>/remote/.
//
// The trap is a second directory, .scratch/<unique>/local/, holding files with
// the same names and different content; it is also the session's working
// directory. Every case checks that the local copy was neither read nor
// modified: a fallback to the local machine would be visible as local content in
// a result, or as a changed local file.
//
// scratch data: <project>/.scratch/<unique>/{local,remote,config.toml}
// skips: wsl.exe with a working default distribution, and an installed Pi.

import assert from "node:assert/strict";
import { spawn as nodeSpawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  FULL_TOOL_NAMES,
  NOT_PROXIED_LOCAL_TOOLS,
  RemotePathError,
  TOKEN_DRIVE,
  createCliIo,
  createRemoteReadOperations,
  fromTokenPath,
  imageMimeTypeForPath,
  registerFullRemote,
  resolveRemoteCwd,
  resolveRemotePath,
  toTokenPaths,
} from "../adapters/pi/remote-full.js";
import { registerSilverPiRemote } from "../adapters/pi/remote-exec.js";
import { findInstalledPi, makeTempDir, wslUsable } from "./helpers.js";

const PROJECT_ROOT = fileURLToPath(new URL("..", import.meta.url));
const FAKE_KERNEL = fileURLToPath(new URL("./fixtures/fake-remote-kernel.sh", import.meta.url));

const CONFIG_TOML = `default_profile = "work"

[profiles.work]
user = "full-user"
host = "full-host.invalid"
port = 2222
`;

const installedPi = findInstalledPi();
const piApi = installedPi
  ? await import(pathToFileURL(join(installedPi.packageDir, "dist", "index.js")).href)
  : null;

const WSLENV_VARS = [
  "FAKE_REMOTE_DISCONNECT",
  "FAKE_REMOTE_DISCONNECT_RC",
  "FAKE_REMOTE_FAIL_AFTER",
  "FAKE_REMOTE_FAIL_AFTER_RC",
].join(":");

function skipWithoutWsl(t) {
  if (wslUsable()) return false;
  t.skip("wsl.exe with a working default distribution is required");
  return true;
}

function skipWithoutPi(t) {
  if (piApi) return false;
  t.skip("an installed pi is required: its own read/write/edit/bash implementations are the ones under test");
  return true;
}

// The "remote host" of one test: a WSL-visible directory with the same file
// names as the local trap directory, and a private config file.
function makeRemoteHost(t) {
  const scratch = makeTempDir(t);
  const localDir = join(scratch, "local");
  const remoteDir = join(scratch, "remote");
  mkdirSync(localDir, { recursive: true });
  mkdirSync(remoteDir, { recursive: true });
  const configPath = join(scratch, "config.toml");
  writeFileSync(configPath, CONFIG_TOML, "utf8");
  const converted = spawnSync("wsl.exe", ["--exec", "wslpath", "-u", remoteDir], {
    encoding: "utf8",
    timeout: 120000,
  });
  assert.equal(converted.status, 0, `wslpath failed: ${converted.stderr}`);
  const remoteCwd = converted.stdout.trim();
  assert.ok(remoteCwd.startsWith("/"), `expected a POSIX remote cwd, got ${remoteCwd}`);
  return { scratch, localDir, remoteDir, configPath, remoteCwd };
}

// The real child-process spawn, with this test's CLI configuration added to the
// environment. `calls` records every process the adapter started, so a case can
// assert that nothing was invoked at all.
function cliSpawn(host, extraEnv = {}) {
  const calls = [];
  const spawn = (command, args, options = {}) => {
    calls.push({ command, args });
    return nodeSpawn(command, args, {
      ...options,
      env: {
        ...process.env,
        PI_REMOTE_CONFIG: host.configPath,
        PI_REMOTE_CORE_SCRIPT: FAKE_KERNEL,
        WSLENV: WSLENV_VARS,
        ...extraEnv,
      },
    });
  };
  spawn.calls = calls;
  return spawn;
}

// Minimal stand-in for the part of Pi's ExtensionAPI this extension touches.
function createFakePi({ activeTools = [...FULL_TOOL_NAMES, ...NOT_PROXIED_LOCAL_TOOLS] } = {}) {
  const tools = new Map();
  const handlers = new Map();
  const activeToolCalls = [];
  const flags = [];
  let active = [...activeTools];
  const api = {
    registerFlag(name, options) {
      flags.push({ name, ...options });
    },
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    on(event, handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    getFlag: () => undefined,
    getActiveTools: () => [...active],
    setActiveTools(names) {
      activeToolCalls.push(names);
      active = [...names];
    },
  };
  return { api, tools, handlers, activeToolCalls, flags, getActive: () => [...active] };
}

function piDeps(spawn) {
  return {
    exec: () => {
      throw new Error("the full tier must not use pi.exec");
    },
    spawn,
    truncateTail: piApi.truncateTail,
    maxBytes: piApi.DEFAULT_MAX_BYTES,
    maxLines: piApi.DEFAULT_MAX_LINES,
    createReadToolDefinition: piApi.createReadToolDefinition,
    createWriteToolDefinition: piApi.createWriteToolDefinition,
    createEditToolDefinition: piApi.createEditToolDefinition,
    createBashToolDefinition: piApi.createBashToolDefinition,
  };
}

// A real tool context: Pi passes the session's working directory, which is the
// local trap directory here.
function toolContext(host) {
  return { cwd: host.localDir, model: undefined, hasUI: false, ui: { notify() {} } };
}

function installFull(host, { spawn, state = {} } = {}) {
  const fake = createFakePi();
  const sessionState = {
    profile: "work",
    remoteCwd: host.remoteCwd,
    failure: null,
    ...state,
  };
  registerFullRemote(fake.api, piDeps(spawn), sessionState);
  return { ...fake, state: sessionState };
}

function spawnCount(spawn) {
  return spawn.calls.length;
}

test("the remote path model is POSIX, explicit, and refuses local-looking paths", () => {
  assert.equal(resolveRemoteCwd("/srv/app/"), "/srv/app");
  assert.equal(resolveRemoteCwd("/srv/app/../other"), "/srv/other");
  assert.equal(resolveRemoteCwd("/"), "/");
  for (const bad of ["relative/dir", "", "C:\\srv", "\\\\server\\share", "~/app", "a\u00a0b"]) {
    assert.throws(() => resolveRemoteCwd(bad), RemotePathError, `--remote-cwd ${bad}`);
  }

  assert.equal(resolveRemotePath("src/x.js", "/srv/app"), "/srv/app/src/x.js");
  assert.equal(resolveRemotePath("./src/../y.js", "/srv/app"), "/srv/app/y.js");
  assert.equal(resolveRemotePath("/etc/hosts", "/srv/app"), "/etc/hosts");
  assert.equal(resolveRemotePath("../sibling/x", "/srv/app"), "/srv/sibling/x");
  // A relative escape past the root stays at the root: POSIX resolution, not the
  // host's idea of a path.
  assert.equal(resolveRemotePath("../../../../etc/passwd", "/srv/app"), "/etc/passwd");
  for (const bad of ["C:\\Users\\me\\x", "C:/Users/me/x", "..\\x", "~/.ssh/id_rsa", "", "a\u202fb"]) {
    assert.throws(() => resolveRemotePath(bad, "/srv/app"), RemotePathError, `path ${bad}`);
  }

  // The token form only exists to keep the host path layer from rewriting the
  // remote path; it decodes back exactly.
  const token = toTokenPaths("/srv/app/src/x.js", "/srv/app");
  assert.equal(token.piPath, "src/x.js");
  assert.match(token.piCwd, /^R:/);
  assert.equal(fromTokenPath("R:\\srv\\app\\src\\x.js", ["/srv/app/src/x.js"]), "/srv/app/src/x.js");
  // The write tool asks for the directory as well.
  assert.equal(fromTokenPath("R:\\srv\\app\\src", ["/srv/app/src/x.js"]), "/srv/app/src");
  // Anything else - a host-rewritten path, another file - is refused.
  assert.throws(() => fromTokenPath("B:\\srv\\app\\src\\x.js", ["/srv/app/src/x.js"]), RemotePathError);
  assert.throws(() => fromTokenPath("R:\\srv\\app\\other.js", ["/srv/app/src/x.js"]), RemotePathError);

  assert.equal(imageMimeTypeForPath("/srv/app/photo.PNG"), "image/png");
  assert.equal(imageMimeTypeForPath("/srv/app/notes.txt"), null);
  assert.equal(imageMimeTypeForPath("/srv/app/dir.png/notes"), null);
});

test("read reads the remote file, and the same-named local file is never read", async (t) => {
  if (skipWithoutPi(t) || skipWithoutWsl(t)) return;
  const host = makeRemoteHost(t);
  writeFileSync(join(host.remoteDir, "note.txt"), "remote line 1\nremote line 2\nremote line 3\n");
  writeFileSync(join(host.localDir, "note.txt"), "LOCAL line 1\nLOCAL line 2\nLOCAL line 3\n");
  const spawn = cliSpawn(host);
  const { tools } = installFull(host, { spawn });

  const result = await tools.get("read").execute(
    "call-read",
    { path: "note.txt" },
    undefined,
    undefined,
    toolContext(host),
  );
  const text = result.content[0].text;

  assert.equal(text, "remote line 1\nremote line 2\nremote line 3\n");
  assert.ok(!text.includes("LOCAL"), "a local read would have shown the local content");
  assert.equal(readFileSync(join(host.localDir, "note.txt"), "utf8"), "LOCAL line 1\nLOCAL line 2\nLOCAL line 3\n");
  // Two CLI calls: the readable check Pi's read performs first, then the read
  // itself. One attempt each, no retry.
  assert.equal(spawnCount(spawn), 2, "one existence check and one read, no retry");
  assert.equal(spawn.calls[0].command, process.execPath);
  assert.equal(spawn.calls[0].args[0], join(PROJECT_ROOT, "bin", "pi-remote"));
  assert.deepEqual(spawn.calls[0].args.slice(1, 5), ["exec", "--profile", "work", "--"]);
  assert.deepEqual(spawn.calls[1].args.slice(1, 5), ["exec", "--profile", "work", "--"]);
  // The remote path is handed over as one data argument, not as shell code.
  assert.deepEqual(spawn.calls[1].args.slice(5), [
    "sh",
    "-c",
    'exec cat "$1"',
    "pi-remote",
    `${host.remoteCwd}/note.txt`,
  ]);
});

test("read streams with offset/limit and follows an absolute remote path", async (t) => {
  if (skipWithoutPi(t) || skipWithoutWsl(t)) return;
  const host = makeRemoteHost(t);
  const lines = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`);
  writeFileSync(join(host.remoteDir, "long.txt"), `${lines.join("\n")}\n`);
  mkdirSync(join(host.remoteDir, "sub"), { recursive: true });
  writeFileSync(join(host.remoteDir, "sub", "abs.txt"), "absolute remote file\n");
  const spawn = cliSpawn(host);
  const { tools } = installFull(host, { spawn });
  const ctx = toolContext(host);

  const windowed = await tools.get("read").execute("c1", { path: "long.txt", offset: 3, limit: 2 }, undefined, undefined, ctx);
  assert.match(windowed.content[0].text, /^line 3\nline 4\n/);
  assert.ok(!windowed.content[0].text.includes("line 5"), "limit must win over the stream");
  assert.match(windowed.content[0].text, /more lines in file/);

  const absolute = await tools
    .get("read")
    .execute("c2", { path: `${host.remoteCwd}/sub/abs.txt` }, undefined, undefined, ctx);
  assert.equal(absolute.content[0].text, "absolute remote file\n");
  // An absolute path outside the remote working directory resolves as written.
  const outside = await tools.get("read").execute("c3", { path: "/etc/hostname" }, undefined, undefined, ctx);
  assert.ok(outside.content[0].text.length > 0, "the remote host's /etc/hostname must be readable");
});

test("write sends the exact bytes on stdin to the remote file only", async (t) => {
  if (skipWithoutPi(t) || skipWithoutWsl(t)) return;
  const host = makeRemoteHost(t);
  const spawn = cliSpawn(host);
  const { tools } = installFull(host, { spawn });

  const content = "nul:\u0000 utf8:äöü\nsecond line\r\n";
  const result = await tools.get("write").execute(
    "call-write",
    { path: "made.txt", content },
    undefined,
    undefined,
    toolContext(host),
  );

  assert.equal(readFileSync(join(host.remoteDir, "made.txt"), "utf8"), content);
  assert.throws(() => readFileSync(join(host.localDir, "made.txt"), "utf8"), /ENOENT/);
  assert.match(result.content[0].text, /Successfully wrote to made\.txt/);
  assert.match(result.content[0].text, /pi-remote full · profile "work"/);
  // Content travels on stdin, never as an argument.
  assert.ok(
    spawn.calls.every((call) => !call.args.some((arg) => arg.includes("\u0000"))),
    "file content must not appear in argv",
  );
});

test("raw bytes survive the transfer: readFile returns the file's bytes", async (t) => {
  if (skipWithoutWsl(t)) return;
  const host = makeRemoteHost(t);
  const bytes = Buffer.from([0x00, 0xff, 0xfe, 0x41, 0x0a, 0x80]);
  writeFileSync(join(host.remoteDir, "raw.bin"), bytes);
  const spawn = cliSpawn(host);
  const target = toTokenPaths(`${host.remoteCwd}/raw.bin`, host.remoteCwd);
  const tokenFile = `${TOKEN_DRIVE}${`${host.remoteCwd}/raw.bin`.replaceAll("/", "\\")}`;

  const operations = createRemoteReadOperations({
    target,
    io: createCliIo({
      state: { profile: "work", remoteCwd: host.remoteCwd, failure: null },
      deps: { spawn },
    }),
  });

  assert.deepEqual(await operations.readFile(tokenFile), bytes);
  await operations.access(tokenFile);
  // A different path in the same directory is refused, not silently addressed.
  const absent = `${TOKEN_DRIVE}${`${host.remoteCwd}/absent.bin`.replaceAll("/", "\\")}`;
  await assert.rejects(operations.access(absent), /outside the requested remote path/);
});

test("edit changes the remote file, keeps the local one, and reports its diff", async (t) => {
  if (skipWithoutPi(t) || skipWithoutWsl(t)) return;
  const host = makeRemoteHost(t);
  writeFileSync(join(host.remoteDir, "app.js"), "const a = 1;\nconst b = 2;\n");
  writeFileSync(join(host.localDir, "app.js"), "LOCAL a = 1;\nLOCAL b = 2;\n");
  const spawn = cliSpawn(host);
  const { tools } = installFull(host, { spawn });

  const result = await tools.get("edit").execute(
    "call-edit",
    { path: "app.js", edits: [{ oldText: "const b = 2;", newText: "const b = 42;" }] },
    undefined,
    undefined,
    toolContext(host),
  );

  assert.equal(readFileSync(join(host.remoteDir, "app.js"), "utf8"), "const a = 1;\nconst b = 42;\n");
  assert.equal(readFileSync(join(host.localDir, "app.js"), "utf8"), "LOCAL a = 1;\nLOCAL b = 2;\n");
  assert.match(result.content[0].text, /Successfully replaced 1 block\(s\) in app\.js/);
  assert.match(result.details.diff, /\+2 const b = 42;/);
  // Three steps: Pi's edit checks access, reads, then writes. One attempt each.
  assert.equal(spawnCount(spawn), 3, "no retry and no extra round trip");
});

test("bash runs in the remote working directory and keeps stdout/stderr apart from local", async (t) => {
  if (skipWithoutPi(t) || skipWithoutWsl(t)) return;
  const host = makeRemoteHost(t);
  writeFileSync(join(host.remoteDir, "marker.txt"), "remote marker\n");
  writeFileSync(join(host.localDir, "marker.txt"), "LOCAL marker\n");
  const spawn = cliSpawn(host);
  const { tools } = installFull(host, { spawn });

  const result = await tools.get("bash").execute(
    "call-bash",
    { command: "pwd; cat marker.txt; echo diagnostic >&2" },
    undefined,
    undefined,
    toolContext(host),
  );
  const text = result.content[0].text;

  assert.match(text, new RegExp(`^[\\s\\S]*${host.remoteCwd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n`));
  assert.match(text, /remote marker/);
  assert.match(text, /diagnostic/);
  assert.ok(!text.includes("LOCAL marker"), "the local directory must not be the command's cwd");
  assert.match(text, /pi-remote full · profile "work"/);
  assert.ok(!result.isError, "a zero exit code must not be reported as an error");
});

test("the user's ! / !! command is intercepted and runs remotely, never locally", async (t) => {
  if (skipWithoutPi(t) || skipWithoutWsl(t)) return;
  const host = makeRemoteHost(t);
  writeFileSync(join(host.remoteDir, "who.txt"), "remote who\n");
  writeFileSync(join(host.localDir, "who.txt"), "LOCAL who\n");
  const spawn = cliSpawn(host);
  const { handlers } = installFull(host, { spawn });
  const ctx = toolContext(host);

  const event = { type: "user_bash", command: "cat who.txt; echo second", excludeFromContext: false, cwd: host.localDir };
  const answer = await handlers.get("user_bash")[0](event, ctx);
  assert.ok(answer && answer.operations, "the event must be intercepted with operations, not left to the local shell");

  const chunks = [];
  const result = await answer.operations.exec(event.command, host.localDir, {
    onData: (chunk) => chunks.push(chunk),
  });
  const output = Buffer.concat(chunks).toString("utf8");

  assert.equal(result.exitCode, 0);
  assert.match(output, /remote who/);
  assert.match(output, /second/);
  assert.ok(!output.includes("LOCAL who"), "! must not run in the local directory");
  assert.ok(spawn.calls.length >= 1);
});

test("a broken channel fails visibly and never touches the local side", async (t) => {
  if (skipWithoutPi(t) || skipWithoutWsl(t)) return;
  const host = makeRemoteHost(t);
  writeFileSync(join(host.remoteDir, "gone.txt"), "remote gone\n");
  writeFileSync(join(host.localDir, "gone.txt"), "LOCAL gone\n");
  const spawn = cliSpawn(host, { FAKE_REMOTE_DISCONNECT: "1" });
  const { tools, handlers } = installFull(host, { spawn });
  const ctx = toolContext(host);

  await assert.rejects(
    tools.get("read").execute("c1", { path: "gone.txt" }, undefined, undefined, ctx),
    /no live master for this profile/,
  );
  await assert.rejects(
    tools.get("write").execute("c2", { path: "gone.txt", content: "clobbered\n" }, undefined, undefined, ctx),
    /no live master for this profile/,
  );

  // ! must report the failure instead of falling back to the local shell.
  const answer = await handlers.get("user_bash")[0](
    { type: "user_bash", command: "cat gone.txt", excludeFromContext: false, cwd: host.localDir },
    ctx,
  );
  const chunks = [];
  const result = await answer.operations.exec("cat gone.txt", host.localDir, {
    onData: (chunk) => chunks.push(chunk),
  });
  assert.notEqual(result.exitCode, 0);
  assert.match(Buffer.concat(chunks).toString("utf8"), /no live master for this profile/);

  assert.equal(readFileSync(join(host.localDir, "gone.txt"), "utf8"), "LOCAL gone\n");
  assert.equal(readFileSync(join(host.remoteDir, "gone.txt"), "utf8"), "remote gone\n");
});

test("a write that fails after the remote side already changed is reported as unknown, not retried", async (t) => {
  if (skipWithoutPi(t) || skipWithoutWsl(t)) return;
  const host = makeRemoteHost(t);
  const spawn = cliSpawn(host, { FAKE_REMOTE_FAIL_AFTER: '> "$1"' });
  const { tools } = installFull(host, { spawn });

  await assert.rejects(
    tools.get("write").execute("c1", { path: "half.txt", content: "written anyway\n" }, undefined, undefined, toolContext(host)),
    (error) => {
      assert.match(error.message, /exit code 7/);
      assert.match(error.message, /does not say whether the remote step already took effect/);
      return true;
    },
  );

  // The file is there: the failure came after the change, which is exactly why
  // the result must not be turned into a retry.
  assert.equal(readFileSync(join(host.remoteDir, "half.txt"), "utf8"), "written anyway\n");
  assert.throws(() => readFileSync(join(host.localDir, "half.txt"), "utf8"), /ENOENT/);
  // Two attempts in the sense of two steps - the directory and the file - and
  // each one happens once: the failed write is not repeated.
  assert.equal(spawnCount(spawn), 2, "one directory step and one write, no retry");
});

test("paths the local host would reinterpret are refused before anything runs", async (t) => {
  if (skipWithoutPi(t) || skipWithoutWsl(t)) return;
  const host = makeRemoteHost(t);
  writeFileSync(join(host.localDir, "secret.txt"), "LOCAL secret\n");
  const spawn = cliSpawn(host);
  const { tools } = installFull(host, { spawn });
  const ctx = toolContext(host);

  for (const path of [`${host.localDir}\\secret.txt`, host.configPath, "~/secret.txt"]) {
    await assert.rejects(
      tools.get("read").execute("c1", { path }, undefined, undefined, ctx),
      RemotePathError,
      `path ${path} must be refused`,
    );
  }
  assert.equal(spawnCount(spawn), 0, "a refused path must not start a process");
});

test("--remote full fixes its routing first: a broken configuration fails every call closed", async (t) => {
  if (skipWithoutPi(t)) return;
  const fake = createFakePi();
  const spawn = cliSpawn({ configPath: "unused", remoteCwd: "/srv/app" });
  const flags = {
    remote: "full",
    "remote-profile": "work",
    "remote-cwd": "/srv/app",
  };
  const api = {
    ...fake.api,
    getFlag: (name) => flags[name],
  };
  delete flags["remote-cwd"];
  registerSilverPiRemote(api, piDeps(spawn));

  const notes = [];
  const statuses = [];
  const ctx = {
    hasUI: true,
    ui: {
      notify: (message, kind) => notes.push({ message, kind }),
      setStatus: (key, text) => statuses.push({ key, text }),
      theme: { fg: (_color, text) => text },
    },
  };
  // No exception: Pi may swallow a session_start error, and the built-in tools
  // would then answer for the remote ones.
  await fake.handlers.get("session_start")[0]({ reason: "startup" }, ctx);

  assert.deepEqual([...fake.tools.keys()].sort(), [...FULL_TOOL_NAMES].sort());
  assert.deepEqual(fake.activeToolCalls, [
    fake.getActive().filter((name) => !NOT_PROXIED_LOCAL_TOOLS.includes(name)),
  ]);
  for (const name of NOT_PROXIED_LOCAL_TOOLS) {
    if (fake.getActive().includes(name)) {
      assert.fail(`${name} must not stay active in full mode`);
    }
  }
  assert.ok(
    notes.some((note) => note.kind === "error" && /--remote-cwd/.test(note.message)),
    `expected the configuration error as a notification, got ${JSON.stringify(notes)}`,
  );
  assert.match(statuses[0].text, /failed/);

  for (const name of FULL_TOOL_NAMES) {
    await assert.rejects(
      fake.tools.get(name).execute("c1", { path: "x.txt", content: "", command: "ls", edits: [] }, undefined, undefined, toolContext({ localDir: "." })),
      /full mode is not active: --remote full needs --remote-cwd/,
      `${name} must fail closed`,
    );
  }
  const userBash = await fake.handlers.get("user_bash")[0](
    { type: "user_bash", command: "ls", excludeFromContext: false, cwd: "." },
    ctx,
  );
  assert.equal(userBash.operations, undefined, "! must not fall back to a local backend");
  assert.notEqual(userBash.result.exitCode, 0);
  assert.match(userBash.result.output, /full mode is not active/);
  assert.equal(spawn.calls.length, 0, "a broken configuration must not start a process");
});

test("--remote full wires the tools, the footer and the system prompt", async (t) => {
  if (skipWithoutPi(t) || skipWithoutWsl(t)) return;
  const host = makeRemoteHost(t);
  writeFileSync(join(host.remoteDir, "wired.txt"), "remote wired\n");
  writeFileSync(join(host.localDir, "wired.txt"), "LOCAL wired\n");
  const spawn = cliSpawn(host);
  const fake = createFakePi();
  const flags = { remote: "full", "remote-profile": "work", "remote-cwd": host.remoteCwd };
  const api = { ...fake.api, getFlag: (name) => flags[name] };
  registerSilverPiRemote(api, piDeps(spawn));

  const notes = [];
  const statuses = [];
  const ctx = {
    cwd: host.localDir,
    hasUI: true,
    ui: {
      notify: (message, kind) => notes.push({ message, kind }),
      setStatus: (key, text) => statuses.push({ key, text }),
      theme: { fg: (_color, text) => text },
    },
  };
  await fake.handlers.get("session_start")[0]({ reason: "startup" }, ctx);

  assert.deepEqual([...fake.tools.keys()].sort(), [...FULL_TOOL_NAMES].sort());
  assert.equal(notes.length, 1, JSON.stringify(notes));
  assert.equal(notes[0].kind, "info");
  assert.match(notes[0].message, /--remote full for profile "work"/);
  assert.match(notes[0].message, new RegExp(host.remoteCwd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.ok(
    !/@/.test(notes[0].message),
    "the notification names the alias only, never an account or a host",
  );
  assert.equal(statuses[0].key, "silver-pi-remote");
  assert.match(statuses[0].text, /"work"/);
  assert.match(statuses[0].text, /remote/);
  assert.equal(spawn.calls.length, 0, "starting a session must not touch the remote side");

  // The prompt: the model's working directory is the remote one, and the scope
  // of the mode is spelled out.
  const systemPromptOptions = {
    cwd: host.localDir,
    sections: { preamble: "base" },
  };
  await fake.handlers.get("before_agent_start")[0](
    { type: "before_agent_start", systemPromptOptions },
    ctx,
  );
  assert.equal(systemPromptOptions.cwd, host.remoteCwd);
  const section = systemPromptOptions.sections.piRemoteFull;
  assert.match(section, /remote host/);
  assert.match(section, /read, write, edit, bash and your own ! \/ !!/);
  assert.match(section, /not a permission boundary|full rights of the SSH account/);
  assert.match(section, /not proxied/);
  assert.match(section, /configuration alias/);

  // And the registered read really is the remote one.
  const read = await fake.tools
    .get("read")
    .execute("c1", { path: "wired.txt" }, undefined, undefined, ctx);
  assert.equal(read.content[0].text, "remote wired\n");
  assert.equal(readFileSync(join(host.localDir, "wired.txt"), "utf8"), "LOCAL wired\n");
});

test("a cancelled turn starts nothing and the failure is not retried", async (t) => {
  if (skipWithoutPi(t) || skipWithoutWsl(t)) return;
  const host = makeRemoteHost(t);
  writeFileSync(join(host.remoteDir, "cancel.txt"), "remote cancel\n");
  const spawn = cliSpawn(host);
  const { tools } = installFull(host, { spawn });
  const controller = new AbortController();
  controller.abort();

  const result = await tools
    .get("bash")
    .execute("c1", { command: "echo hi" }, controller.signal, undefined, toolContext(host))
    .then(
      () => ({ failed: false }),
      (error) => ({ failed: true, message: error.message }),
    );

  assert.equal(result.failed, true);
  assert.match(result.message, /aborted/);
  assert.equal(spawnCount(spawn), 0, "an already-cancelled turn must not launch anything");
});

test("a bash timeout cancels the local wait only and says the remote side may still run", async (t) => {
  if (skipWithoutPi(t) || skipWithoutWsl(t)) return;
  const host = makeRemoteHost(t);
  const spawn = cliSpawn(host);
  const { tools } = installFull(host, { spawn });

  const startedAt = Date.now();
  const failure = await tools
    .get("bash")
    .execute("c1", { command: "sleep 20", timeout: 1 }, undefined, undefined, toolContext(host))
    .then(
      () => ({ failed: false }),
      (error) => ({ failed: true, message: error.message }),
    );
  const elapsed = Date.now() - startedAt;

  assert.equal(failure.failed, true);
  assert.match(failure.message, /timed out after 1 seconds/);
  assert.match(failure.message, /may still be running/);
  assert.match(failure.message, /Nothing was retried and nothing ran locally/);
  assert.ok(
    !/terminated|killed/i.test(failure.message),
    "the adapter must not claim the remote command ended",
  );
  assert.ok(elapsed < 30000, `waited about one second, not ${elapsed}ms`);
});

test("clean up scratch: nothing of this suite escapes .scratch", (t) => {
  const dir = makeTempDir(t);
  assert.match(dir.replaceAll("\\", "/"), /\/\.scratch\/test-/);
  rmSync(dir, { recursive: true, force: true });
});
