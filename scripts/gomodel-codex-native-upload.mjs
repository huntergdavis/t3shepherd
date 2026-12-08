import { randomUUID } from "node:crypto";
import { open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { addAbortSignal } from "node:stream";
import { directoryAnchor } from "../lib/gomodel-stage-supervision.mjs";

export const codexUploadChunkBytes = 64 * 1024;
const refuse = () => new Error("Native Codex request refused");
const whitespace = value => value === " " || value === "\n" || value === "\r" || value === "\t";
const digit = value => value >= "0" && value <= "9";
const numberEnd = new Set(["zero", "int", "fraction", "exponent"]);
const literal = { t: "true", f: "false", n: "null" };
const numberEdges = {
  minus: { "0": "zero", digit: "int" },
  zero: { ".": "point", e: "marker" },
  int: { "0": "int", digit: "int", ".": "point", e: "marker" },
  point: { "0": "fraction", digit: "fraction" },
  fraction: { "0": "fraction", digit: "fraction", e: "marker" },
  marker: { sign: "sign", "0": "exponent", digit: "exponent" },
  sign: { "0": "exponent", digit: "exponent" },
  exponent: { "0": "exponent", digit: "exponent" },
};

function numberInput(ch) {
  if (ch === "e" || ch === "E") return "e";
  if (ch === "+" || ch === "-") return "sign";
  if (ch !== "0" && digit(ch)) return "digit";
  return ch;
}

// Keep ordinary JSON members streaming. The three scoped values use JSON's
// last-member semantics and are emitted once, so duplicate spellings cannot
// change the model, storage, or streaming policy at the provider.
function responseBodyFilter(model) {
  const fixed = new Map(Object.entries({ model, stream: true, store: false }));
  const forbidden = new Set(["previous_response_id", "conversation"]);
  const seen = new Map();
  const keyProbeLength = 2 + 6 * Math.max(...[...fixed.keys(), ...forbidden].map(key => key.length));
  const stack = [];
  let opened = false, copying = false, key, token, output;

  function write(ch) { if (copying) output += ch; }

  function string(ch, current) {
    if (current.rootKey || current.field === "model") {
      if (current.prefix !== undefined) {
        current.prefix += ch;
        if (current.prefix.length > (current.rootKey ? keyProbeLength : 2 + 6 * model.length)) {
          if (current.rootKey) {
            output += "," + current.prefix;
            copying = true;
          }
          current.prefix = undefined;
        }
      } else write(ch);
    } else write(ch);

    if (current.unicode) {
      if (!/^[0-9a-f]$/iu.test(ch)) throw refuse();
      current.unicode--;
    } else if (current.escape) {
      if (!'"\\/bfnrtu'.includes(ch)) throw refuse();
      current.unicode = ch === "u" ? 4 : 0;
      current.escape = false;
    } else if (ch === "\\") current.escape = true;
    else if (ch === '"') {
      token = undefined;
      if (current.rootKey && current.prefix !== undefined) {
        key = JSON.parse(current.prefix);
        if (forbidden.has(key)) throw refuse();
        if (!fixed.has(key)) {
          output += "," + current.prefix;
          copying = true;
        }
      }
      if (current.field === "model" && current.prefix !== undefined) {
        seen.set("model", JSON.parse(current.prefix) === model);
      }
    } else if (ch.charCodeAt(0) < 32) throw refuse();
  }

  function beginValue(ch, field) {
    if (fixed.has(field)) seen.set(field, false);
    write(ch);
    if (ch === "{" || ch === "[") stack.push({ object: ch === "{", next: ch === "{" ? "key-or-end" : "value-or-end" });
    else if (ch === '"') token = { kind: "string", field, prefix: '"' };
    else if (literal[ch]) token = { kind: "literal", field, expected: literal[ch], index: 1 };
    else if (ch === "-" || digit(ch)) token = { kind: "number", state: ch === "-" ? "minus" : ch === "0" ? "zero" : "int" };
    else throw refuse();
  }

  function endContainer(ch) {
    if (stack.length === 1) {
      if ([...fixed.keys()].some(field => seen.get(field) !== true)) throw refuse();
      output += "}";
      copying = false;
    } else write(ch);
    stack.pop();
  }

  function consume(ch) {
    if (token?.kind === "string") return string(ch, token);
    if (token?.kind === "literal") {
      if (ch !== token.expected[token.index++]) throw refuse();
      write(ch);
      if (token.index === token.expected.length) {
        if (token.field === "stream" || token.field === "store") {
          seen.set(token.field, token.expected === String(fixed.get(token.field)));
        }
        token = undefined;
      }
      return;
    }
    if (token?.kind === "number") {
      const next = numberEdges[token.state][numberInput(ch)];
      if (next) {
        token.state = next;
        write(ch);
        return;
      }
      if (!numberEnd.has(token.state)) throw refuse();
      token = undefined;
    }
    if (whitespace(ch)) return write(ch);
    if (!stack.length) {
      if (opened || ch !== "{") throw refuse();
      opened = true;
      stack.push({ object: true, next: "key-or-end" });
      output += JSON.stringify(Object.fromEntries(fixed)).slice(0, -1);
      return;
    }
    const current = stack.at(-1);
    const root = stack.length === 1;
    const close = current.object ? "}" : "]";
    switch (current.next) {
      case "key-or-end":
        if (ch === close) return endContainer(ch);
        // The first key follows the same rules as the keys after commas.
      case "key":
        if (ch !== '"') throw refuse();
        if (root) {
          copying = false;
          key = undefined;
        }
        write(ch);
        current.next = "colon";
        token = { kind: "string", rootKey: root, prefix: '"' };
        return;
      case "colon":
        if (ch !== ":") throw refuse();
        write(ch);
        current.next = "value";
        return;
      case "value-or-end":
        if (ch === close) return endContainer(ch);
      case "value":
        current.next = "delimiter";
        beginValue(ch, root ? key : undefined);
        return;
      case "delimiter":
        if (ch === close) return endContainer(ch);
        if (ch !== ",") throw refuse();
        if (root) copying = false;
        else write(ch);
        current.next = current.object ? "key" : "value";
        return;
      default:
        throw refuse();
    }
  }

  return {
    write(text) {
      output = "";
      for (const ch of text) consume(ch);
      return output;
    },
    finish() { if (!opened || token || stack.length) throw refuse(); },
  };
}

export async function spoolCodexUpload(directory, chunks) {
  const path = join(directoryAnchor(directory), ".codex-upload-" + randomUUID());
  const spool = await open(path, "wx+", 0o600);
  try {
    // No named request file survives a cancelled turn or a process exit.
    await unlink(path);
    for await (const chunk of chunks) await spool.writeFile(chunk);
    const { size } = await spool.stat();
    return {
      size,
      async read(offset) {
        const bytes = Buffer.alloc(Math.min(codexUploadChunkBytes, size - offset));
        const { bytesRead } = await spool.read(bytes, 0, bytes.length, offset);
        return bytes.subarray(0, bytesRead);
      },
      stream: () => spool.createReadStream({ start: 0, autoClose: false }),
      close: () => spool.close(),
    };
  } catch (error) {
    await spool.close();
    throw error;
  }
}

export function stageNativeCodexUpload(source, directory, model, signal) {
  async function* normalize() {
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    const filter = responseBodyFilter(model);
    for await (const chunk of addAbortSignal(signal, source)) {
      yield filter.write(decoder.decode(chunk, { stream: true }));
    }
    const tail = filter.write(decoder.decode());
    filter.finish();
    yield tail;
  }
  return spoolCodexUpload(directory, normalize());
}
