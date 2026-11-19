// The single definition of "T3 confirmed the command": a Success reply must carry
// a non-negative safe-integer sequence. The server uses this before it writes an
// `accepted` audit row and the desk uses it before it may show success, so the
// two cannot drift into disagreeing about what counts as a confirmation.
export function confirmationSequence(result) {
  const sequence = result?.sequence;
  return Number.isSafeInteger(sequence) && sequence >= 0 ? sequence : null;
}
