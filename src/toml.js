// Minimal TOML reader for the pi-remote profile file.
//
// Supported subset: comments, `[table.path]` headers, bare or quoted keys, and
// values that are basic strings ("..." with \b \t \n \f \r \" \\ \uXXXX
// \UXXXXXXXX), literal strings ('...', backslashes kept), integers and
// booleans. Arrays, inline tables and multi-line strings are rejected with an
// error instead of being silently misread.

export class TomlError extends Error {
  constructor(message, line) {
    super(line == null ? message : `line ${line}: ${message}`);
    this.name = "TomlError";
    this.line = line;
  }
}

const BARE_KEY = /^[A-Za-z0-9_-]+$/;

// Tables are created without a prototype: config keys are user-supplied, and a
// plain object would let a key such as `__proto__` or `constructor` walk into
// Object.prototype instead of staying an own entry.
function newTable() {
  return Object.create(null);
}

export function parseToml(text) {
  const root = newTable();
  let table = root;
  const lines = text.split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const lineNo = index + 1;
    const line = stripComment(lines[index]);
    if (line === "") continue;

    if (line.startsWith("[")) {
      if (line.startsWith("[[")) {
        throw new TomlError("arrays of tables are not supported", lineNo);
      }
      if (!line.endsWith("]")) {
        throw new TomlError("unterminated table header", lineNo);
      }
      table = descend(root, parseKeyPath(line.slice(1, -1), lineNo), lineNo);
      continue;
    }

    const split = indexOfUnquoted(line, "=");
    if (split < 0) {
      throw new TomlError(`expected 'key = value', got ${JSON.stringify(line)}`, lineNo);
    }
    const key = parseKey(line.slice(0, split).trim(), lineNo);
    const valueText = line.slice(split + 1).trim();
    if (valueText === "") {
      throw new TomlError(`missing value for key '${key}'`, lineNo);
    }
    if (Object.hasOwn(table, key)) {
      throw new TomlError(`duplicate key '${key}'`, lineNo);
    }
    table[key] = parseValue(valueText, lineNo);
  }

  return root;
}

function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === '"') {
      if (ch === "\\") {
        i += 1;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#") return line.slice(0, i).trim();
  }
  return line.trim();
}

function indexOfUnquoted(line, needle) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === '"') {
      if (ch === "\\") {
        i += 1;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === needle) return i;
  }
  return -1;
}

function splitKeyPath(text, lineNo) {
  const parts = [];
  let current = "";
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote === null && (ch === '"' || ch === "'")) {
      quote = ch;
      current += ch;
      continue;
    }
    if (quote !== null) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === ".") {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);
  for (const part of parts) {
    if (part.trim() === "") {
      throw new TomlError("empty key in table path", lineNo);
    }
  }
  void lineNo;
  return parts;
}

function parseKeyPath(text, lineNo) {
  return splitKeyPath(text, lineNo).map((part) => parseKey(part.trim(), lineNo));
}

function parseKey(text, lineNo) {
  if (BARE_KEY.test(text)) return text;
  if (text.startsWith('"') || text.startsWith("'")) {
    const value = parseValue(text, lineNo);
    if (typeof value === "string") return value;
  }
  throw new TomlError(`invalid key ${JSON.stringify(text)}`, lineNo);
}

function descend(root, path, lineNo) {
  let node = root;
  for (const key of path) {
    if (!Object.hasOwn(node, key)) {
      node[key] = newTable();
    } else {
      const existing = node[key];
      if (existing === null || typeof existing !== "object" || Array.isArray(existing)) {
        throw new TomlError(`key '${key}' is already a value, not a table`, lineNo);
      }
    }
    node = node[key];
  }
  return node;
}

function parseValue(text, lineNo) {
  if (text.startsWith('"')) return parseBasicString(text, lineNo);
  if (text.startsWith("'")) return parseLiteralString(text, lineNo);
  if (text === "true") return true;
  if (text === "false") return false;
  if (/^[+-]?[0-9]+$/.test(text)) return Number(text);
  throw new TomlError(
    `unsupported value ${JSON.stringify(text)} (only strings, integers and booleans are accepted)`,
    lineNo,
  );
}

function parseBasicString(text, lineNo) {
  let out = "";
  let i = 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      const next = text[i + 1];
      i += 2;
      switch (next) {
        case "b": out += "\b"; break;
        case "t": out += "\t"; break;
        case "n": out += "\n"; break;
        case "f": out += "\f"; break;
        case "r": out += "\r"; break;
        case '"': out += '"'; break;
        case "\\": out += "\\"; break;
        case "u": {
          const hex = text.slice(i, i + 4);
          if (!/^[0-9A-Fa-f]{4}$/.test(hex)) {
            throw new TomlError("invalid \\u escape in basic string", lineNo);
          }
          out += String.fromCodePoint(Number.parseInt(hex, 16));
          i += 4;
          break;
        }
        case "U": {
          const hex = text.slice(i, i + 8);
          if (!/^[0-9A-Fa-f]{8}$/.test(hex)) {
            throw new TomlError("invalid \\U escape in basic string", lineNo);
          }
          out += String.fromCodePoint(Number.parseInt(hex, 16));
          i += 8;
          break;
        }
        default:
          throw new TomlError(`unknown escape \\${next ?? ""} in basic string`, lineNo);
      }
      continue;
    }
    if (ch === '"') {
      const rest = text.slice(i + 1).trim();
      if (rest !== "") {
        throw new TomlError(`trailing characters after string: ${JSON.stringify(rest)}`, lineNo);
      }
      return out;
    }
    out += ch;
    i += 1;
  }
  throw new TomlError("unterminated basic string", lineNo);
}

function parseLiteralString(text, lineNo) {
  const end = text.indexOf("'", 1);
  if (end < 0) throw new TomlError("unterminated literal string", lineNo);
  const rest = text.slice(end + 1).trim();
  if (rest !== "") {
    throw new TomlError(`trailing characters after string: ${JSON.stringify(rest)}`, lineNo);
  }
  return text.slice(1, end);
}
