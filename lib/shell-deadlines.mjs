// Server-side T3 read budgets (#578). The full shell snapshot can outlast the
// ordinary 30 s read bound on a large environment, so the Desk routes that must
// see it wait up to FULL_SHELL_READ_TIMEOUT_MS for the snapshot alone. Ticket,
// config, projection and every write/dispatch keep their original bounds.
export const SHELL_READ_TIMEOUT_MS = 30_000;
export const FULL_SHELL_READ_TIMEOUT_MS = 120_000;
export const DESCRIPTOR_TIMEOUT_MS = 4_000;
// lib/t3-socket.mjs default: ticket and the whole socket each get this window
// when a caller passes no timeout (the approval dispatch does not).
export const DISPATCH_TIMEOUT_MS = 8_000;

// Longest each route can run, summed stage by stage; the browser budget in
// public/t3.js must exceed every entry so it never gives up while the server is
// still reading or sending.
export const SERVER_WORST_CASE_MS = Object.freeze({
  // descriptor, ticket, config, full snapshot, descriptor
  status: DESCRIPTOR_TIMEOUT_MS + SHELL_READ_TIMEOUT_MS * 2 + FULL_SHELL_READ_TIMEOUT_MS + DESCRIPTOR_TIMEOUT_MS,
  // the same read as status, then the unchanged dispatch ticket and socket
  approval: DESCRIPTOR_TIMEOUT_MS * 2 + SHELL_READ_TIMEOUT_MS * 2 + FULL_SHELL_READ_TIMEOUT_MS + DISPATCH_TIMEOUT_MS * 2,
  // descriptor, ticket, config and projection, full snapshot, descriptor
  role: DESCRIPTOR_TIMEOUT_MS * 2 + SHELL_READ_TIMEOUT_MS * 2 + FULL_SHELL_READ_TIMEOUT_MS,
  // ticket, config, full snapshot
  identityRefresh: SHELL_READ_TIMEOUT_MS * 2 + FULL_SHELL_READ_TIMEOUT_MS,
  // ticket, config, full snapshot, then projections and the dispatch within the old 30 s window
  approvalActivity: SHELL_READ_TIMEOUT_MS * 3 + FULL_SHELL_READ_TIMEOUT_MS,
});
