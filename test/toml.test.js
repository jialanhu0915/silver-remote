import assert from "node:assert/strict";
import test from "node:test";

import { parseToml, TomlError } from "../src/toml.js";

test("parses profiles, literal Windows paths and trailing comments", () => {
  const parsed = parseToml(`
# leading comment
default_profile = "work"        # inline comment

[profiles.work]
wsl_distribution = "Some Distro"
user = "tester"
host = "host.example"
port = 2222
known_hosts = 'C:\\Users\\tester\\.ssh\\known_hosts'   # literal string keeps backslashes
persist = "30m"
`);
  assert.equal(parsed.default_profile, "work");
  assert.deepEqual({ ...parsed.profiles.work }, {
    wsl_distribution: "Some Distro",
    user: "tester",
    host: "host.example",
    port: 2222,
    known_hosts: "C:\\Users\\tester\\.ssh\\known_hosts",
    persist: "30m",
  });
});

test("tables have no prototype so user keys stay own entries", () => {
  const parsed = parseToml(`
__proto__ = "top"
[profiles.__proto__]
user = "u"
constructor = "c"
[profiles.work]
user = "w"
`);
  assert.equal(Object.getPrototypeOf(parsed), null);
  assert.equal(Object.getPrototypeOf(parsed.profiles), null);
  assert.equal(Object.getPrototypeOf(parsed.profiles.__proto__), null);
  // Own properties, not inherited lookups and not Object.prototype writes.
  assert.ok(Object.hasOwn(parsed, "__proto__"));
  assert.ok(Object.hasOwn(parsed.profiles, "__proto__"));
  assert.equal(parsed.profiles.__proto__.constructor, "c");
  assert.equal(parsed.profiles.work.user, "w");
  assert.equal(Object.getPrototypeOf({}), Object.prototype);
  assert.equal(Object.prototype.user, undefined);
  assert.equal(Object.prototype.polluted, undefined);
});

test("basic strings decode escapes, literal strings do not", () => {
  const parsed = parseToml(`a = "x\\ty\\n\\"q\\"\\\\"\nb = 'x\\ty'\nc = true\nd = -7\n`);
  assert.equal(parsed.a, 'x\ty\n"q"\\');
  assert.equal(parsed.b, "x\\ty");
  assert.equal(parsed.c, true);
  assert.equal(parsed.d, -7);
});

test("hash inside a string is not a comment and quoted keys are accepted", () => {
  const parsed = parseToml(`"weird key" = "a # b"\n[profiles."quoted name"]\nuser = "u"\n`);
  assert.equal(parsed["weird key"], "a # b");
  assert.equal(parsed.profiles["quoted name"].user, "u");
});

test("rejects unsupported or malformed input with a line number", () => {
  const cases = [
    ["a = [1, 2]", /arrays|unsupported value/],
    ["a = 1979-05-27", /unsupported value/],
    ["a = \"unterminated", /unterminated basic string/],
    ["a = 'unterminated", /unterminated literal string/],
    ["a = \"x\" junk", /trailing characters/],
    ["a = \"x\"\na = \"y\"", /duplicate key/],
    ["[profiles.a\n", /unterminated table header/],
    ["[[profiles]]\n", /arrays of tables/],
    ["a = 1\n[a]\n", /already a value/],
    ["just-a-key", /expected 'key = value'/],
    ["a = ", /missing value/],
    ["a = \"\\q\"", /unknown escape/],
  ];
  for (const [text, pattern] of cases) {
    assert.throws(
      () => parseToml(text),
      (err) => err instanceof TomlError && pattern.test(err.message) && /\bline \d+:/.test(err.message),
      `expected rejection for ${JSON.stringify(text)}`,
    );
  }
});
