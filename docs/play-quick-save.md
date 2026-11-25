# Play quick-save storage

Stage 1 of #71 adds the storage contract behind the existing owner desk session. It leaves the Play entry and external link in place. The browser runtime, codewheel and game acceptance are separate stages.

With `DESK_PLAY_SAVE_ID` set, `$DESK_DATA/play/quick-save.db` stores up to one snapshot per configured runtime/media identity. Provision the identity from a digest of the exact runtime and private media manifest. A different identity starts with an empty slot and leaves the older slot intact. Use a private, desk-owned data directory. Protect its backups as private game data. An unset identity disables the route.

Requests to `/desk/api/play/save` use the current paired owner cookies and exact `X-Play-Identity`. Responses use `Cache-Control: no-store`. Read metadata with HEAD or retrieve the snapshot with GET. Both return an ETag for that revision or 404 for an empty slot. An identity mismatch returns 409.

PUT accepts a nonempty binary `application/octet-stream` snapshot with a Content-Length up to 32 MiB. Provide `If-None-Match: *` for a new slot or the precise previous ETag in `If-Match`. Writes require a configured desk Origin, and the owner session is checked again after the upload. A stale revision returns 412. A 204 and new ETag confirm the SQLite commit with full synchronization. An invalid, interrupted, rejected or failed write before commit leaves the last stored revision readable. After a lost response, check metadata or load the current save before retrying. A transport error cannot distinguish an uncommitted upload from a commit whose reply did not arrive.

The binary format belongs to the pinned emulator; this stage stores it opaquely. The browser must only upload successful captures for the matching build/media and must report emulator load failure separately. The API does not import DOS files. Use an owner-provided private copy for that acceptance step, preserving the source archive and retained saves.
