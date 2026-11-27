# Play quick-save storage

The js-dos Play panel stores one confirmed DOS file archive per provisioned runtime, media and T3 environment. The desk owns `DESK_DATA/play/jsdos-dos-files.db`, with no group or other access. The earlier EmulatorJS database is separate. Back up both stores privately and use the matching configuration and binary for rollback.

Requests to `/desk/api/play/save` use paired owner cookies and the exact `X-Play-Identity`. The desk checks the configured environment before and after session authorization. Read metadata with HEAD or retrieve the archive with GET. Both return the ETag of the saved revision or 404 for an empty slot. An identity mismatch returns 409. Responses use `Cache-Control: no-store`.

PUT accepts a nonempty binary `application/octet-stream` snapshot with a Content-Length up to 32 MiB. Provide `If-None-Match: *` for a new slot or the precise previous ETag in `If-Match`. Writes require a configured desk Origin. The owner and environment are checked again after the upload. A stale revision returns 412. A 204 and new ETag confirm the SQLite commit with a DELETE rollback journal and `synchronous=EXTRA`. SQLite also synchronizes the directory after unlinking the rollback journal. This depends on storage honoring sync calls.

An interrupted, rejected, or failed write before commit leaves the last stored revision readable. After a lost response, check the current server copy before sending another save. The transport alone cannot distinguish a commit whose acknowledgement was lost.

Save through the game first. Quick Save captures the complete DOS filesystem through the pinned js-dos public API. Quick Load downloads and verifies one exact archive while the current game remains open. The desk transfers the bytes once through a private message port to a staged, disarmed engine frame. The original stays open until the new engine starts and the owner-scoped revision still matches. Save bytes do not enter URLs or browser storage. The replacement DOS session uses the provisioned launch configuration. The guest reads the saved files on launch and through its own save menu. RAM, CPU registers and the current scene are outside this format. Existing emulator snapshots stay with their matching installation.

A failed storage setup disables the Play configuration without taking down the desk. The diagnostic omits paths and credentials. The filesystem checks assume exclusive control of the private directory. SQLite reopens the checked path, so a concurrent process with the desk UID still shares that trust boundary.

The upload body deadline is 15 seconds. Before cutover, check representative archive sizes and confirmed upload times from both owner laptops. A browser fixture on loopback does not establish network latency in the field.
