import { normalizeSlug } from "./gomodel-contract.mjs";

const maxRedactionChars = 16_384;

// Omit a field with a labeled credential. Values can be quoted, multiline,
// or compound (for example a Cookie header). Mask common standalone tokens.
const secretMarker = /\b[\w-]{0,64}(?:authorization|cookie|password|passwd|secret|(?:api|access|master|private)[ _-]?key|token|credential)s?["']?\s*[:=]|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|:\/\/[^:/\s@]+:[^/\s@]+@/i;
const standaloneToken = /\b(?:(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+|(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[A-Za-z0-9_-]{6,}|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/gi;

export function preview(text, limit) {
  if (typeof text !== "string") throw new TypeError("Expected decision ledger text");
  if (text.length > maxRedactionChars) return "[omitted oversized text]";
  // Match the UTF-8 SQLite stores and avoid a NUL truncating the text on read.
  text = text.replace(/\0/g, " ").toWellFormed();
  if (secretMarker.test(text)) return "[redacted]";
  return text.replace(standaloneToken, "[redacted]").slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
}

export function ledgerLabel(text) {
  const normalized = normalizeSlug(text);
  if (preview(text, 64) !== text) throw new TypeError("Credential-like decision ledger identifier");
  return normalized;
}
