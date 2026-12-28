// Parses JSON with exactly the two named members, or returns null.
function exactTwoMembers(text, names) {
  let manifest;
  try { manifest = JSON.parse(text); }
  catch { return null; }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest) ||
      !names.every(name => Object.hasOwn(manifest, name))) return null;

  // JSON.parse collapses duplicate names, including names written with escapes.
  // Count member tokens in the validated JSON before trusting the parsed values.
  const members = [...text.matchAll(/"(?:[^"\\]|\\.)*"([ \t\r\n]*:)?/g)].filter(match => match[1]);
  return members.length === 2 ? manifest : null;
}

// docs/re/progress.json: merged C callables (the function report, scripts/reports.mjs).
export function parseProgress(text) {
  const manifest = exactTwoMembers(text, ["merged_c_callables", "locked_denominator"]);
  if (!manifest) return null;
  const { merged_c_callables: merged, locked_denominator: total } = manifest;
  return Number.isInteger(total) && total >= 1 && total <= 10_000 &&
    Number.isInteger(merged) && merged >= 0 && merged <= total
    ? manifest : null;
}
