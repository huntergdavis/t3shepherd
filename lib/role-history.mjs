// Replaced VP/Coordinator bindings (the bindings table keeps a replaced row with `until` set). The Questions audit
// reads these threads too, so a question asked in a thread that is no longer bound is not lost to a role change.
// Newest 500 for one environment; the caller is the owner-only bootstrap, like the active roles.
export const ROLE_HISTORY_LIMIT = 500;
export const prepareRoleHistory = (db) => db.prepare(`SELECT project,role,thread,since,until FROM bindings
  WHERE environment_id=? AND until IS NOT NULL AND lower(role) IN ('vp','coordinator') ORDER BY until DESC, id DESC LIMIT ${ROLE_HISTORY_LIMIT}`);
