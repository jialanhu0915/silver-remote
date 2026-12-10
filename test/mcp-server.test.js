import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  buildCliInvocation,
  parseProfileArgs,
} from "../adapters/mcp/server.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FIXTURE = `
const args = process.argv.slice(2);
const command = args[args.length - 1];
if (command === "unavailable") {
  process.stderr.write("pi-remote: no live master for this profile\\n");
  process.exit(1);
}
if (command === "failure") {
  process.stdout.write("out\\n");
  process.stderr.write("remote failure\\n");
  process.exit(7);
}
if (command === "big") {
  process.stdout.write("x".repeat(90000));
  process.stderr.write("e".repeat(90000));
  process.exit(0);
}
process.stdout.write("fixture:" + command + "\\n");
`;

function fixtureDir(t, suffix = "") {
  const dir = mkdtempSync(join(ROOT, ".scratch", "mcp-"));
  mkdirSync(join(dir, "adapters", "mcp"), { recursive: true });
  mkdirSync(join(dir, "bin"), { recursive: true });
  copyFileSync(join(ROOT, "adapters", "mcp", "server.js"), join(dir, "adapters", "mcp", "server.js"));
  copyFileSync(join(ROOT, "bin", "pi-remote-mcp"), join(dir, "bin", "pi-remote-mcp"));
  writeFileSync(join(dir, "bin", "pi-remote"), `${FIXTURE}${suffix}`, "utf8");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "bin", "pi-remote-mcp");
}

function startServer(t, entryPath, profile = "work") {
  const child = spawn(process.execPath, [entryPath, "--profile", profile], {
    cwd: ROOT,
    env: { ...process.env },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let output = "";
  let diagnostics = "";
  const messages = [];
  let wake;
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    output += chunk;
    for (const line of output.split("\n").slice(0, -1)) {
      if (line.trim() !== "") messages.push(JSON.parse(line));
    }
    output = output.slice(output.lastIndexOf("\n") + 1);
    wake?.();
    wake = null;
  });
  child.stderr.on("data", (chunk) => {
    diagnostics += chunk;
  });
  t.after(() => {
    if (!child.killed) child.kill();
  });
  return {
    child,
    messages,
    get diagnostics() {
      return diagnostics;
    },
    async nextMessage() {
      while (messages.length === 0) await new Promise((resolve) => (wake = resolve));
      return messages.shift();
    },
  };
}

function send(server, message) {
  server.child.stdin.write(`${JSON.stringify(message)}\n`);
}

 test("profile is required and invocation is shell-free with explicit sh -c argv", () => {
  assert.throws(() => parseProfileArgs([]), /--profile NAME is required/);
  assert.throws(() => parseProfileArgs(["--profile", "work", "--profile", "other"]), /exactly one/);
  assert.throws(() => parseProfileArgs(["--profile", "--other"]), /exactly one/);
  const invocation = buildCliInvocation({ profile: "work", command: "printf 'a b'" });
  assert.equal(invocation.command, process.execPath);
  assert.deepEqual(invocation.args.slice(1), ["exec", "--profile", "work", "--", "sh", "-c", "printf 'a b'"]);
});

test("stdio MCP transcript initializes, lists one tool, and calls the fixture CLI", async (t) => {
  const server = startServer(t, fixtureDir(t));
  send(server, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
  assert.deepEqual((await server.nextMessage()).result.capabilities, { tools: {} });
  send(server, { jsonrpc: "2.0", method: "notifications/initialized" });
  send(server, { jsonrpc: "2.0", id: 2, method: "tools/list" });
  const listed = await server.nextMessage();
  assert.deepEqual(listed.result.tools.map((tool) => tool.name), ["remote_exec"]);
  assert.deepEqual(listed.result.tools[0].inputSchema.required, ["command"]);
  send(server, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "remote_exec", arguments: { command: "hello" } },
  });
  const called = await server.nextMessage();
  assert.equal(called.result.isError, undefined);
  assert.match(called.result.content[0].text, /status=ok exit=0/);
  assert.match(called.result.content[0].text, /fixture:hello/);
  server.child.stdin.end();
  await new Promise((resolve) => server.child.once("close", resolve));
});

test("unavailable sessions are reported without starting or retrying", async (t) => {
  const server = startServer(t, fixtureDir(t), "fixed");
  send(server, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "remote_exec", arguments: { command: "unavailable" } },
  });
  const message = await server.nextMessage();
  assert.equal(message.result.isError, true);
  assert.match(message.result.content[0].text, /connection unavailable/);
  assert.match(message.result.content[0].text, /pi-remote start --profile fixed/);
  server.child.stdin.end();
  await new Promise((resolve) => server.child.once("close", resolve));
});

test("presentation output is capped while the child output is drained", async (t) => {
  const server = startServer(t, fixtureDir(t));
  send(server, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "remote_exec", arguments: { command: "big" } },
  });
  const message = await server.nextMessage();
  const text = message.result.content[0].text;
  assert.ok(Buffer.byteLength(text, "utf8") < 140000);
  assert.match(text, /stdout truncated/);
  assert.match(text, /stderr truncated/);
  server.child.stdin.end();
  await new Promise((resolve) => server.child.once("close", resolve));
});

test("timeout returns unknown status and does not retry", async (t) => {
  const server = startServer(t, fixtureDir(t, "\nsetTimeout(() => {}, 60000);\n"));
  send(server, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "remote_exec", arguments: { command: "hang", timeout_seconds: 1 } },
  });
  const message = await server.nextMessage();
  assert.equal(message.result.isError, true);
  assert.match(message.result.content[0].text, /status=indeterminate exit=none/);
  assert.match(message.result.content[0].text, /outcome is unknown/);
  server.child.stdin.end();
  await new Promise((resolve) => server.child.once("close", resolve));
});

test("clean EOF exits and interrupts an in-flight command", async (t) => {
  const entryPath = fixtureDir(t, "\nsetTimeout(() => {}, 60000);\n");
  const server = startServer(t, entryPath);
  send(server, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "remote_exec", arguments: { command: "hang" } },
  });
  server.child.stdin.end();
  const code = await new Promise((resolve) => server.child.once("close", resolve));
  assert.notEqual(code, null);
});

test("SIGINT interrupts an in-flight call without starting a second one", async (t) => {
  const entryPath = fixtureDir(t, "\nsetTimeout(() => {}, 60000);\n");
  const server = startServer(t, entryPath);
  send(server, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "remote_exec", arguments: { command: "hang" } },
  });
  server.child.kill("SIGINT");
  const code = await new Promise((resolve) => server.child.once("close", resolve));
  // On POSIX Node reports a signal-killed child as null; Windows reports the
  // explicit process.exitCode set by the SIGINT handler.
  assert.ok(code === null || code === 130, `unexpected interrupt exit ${code}`);
});
