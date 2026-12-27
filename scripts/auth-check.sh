#!/bin/sh
# Read-only continuity check. Never trace, print, or pass a credential as an argument.
set +x
exec python3 -B - "$@" <<'PY'
import argparse
import hashlib
import hmac
import http.client
import json
import os
from pathlib import Path
import re
import stat

p = argparse.ArgumentParser(description="Check T3 identity and optional paired-session continuity without printing values")
p.add_argument("--userdata", required=True, type=Path)
p.add_argument("--reference-userdata", type=Path)
p.add_argument("--port", type=int)
p.add_argument("--cookie-file", type=Path)
p.add_argument("--connect-state", choices=["inspect", "held", "linked"])
a = p.parse_args()
if (a.port is not None and not 0 < a.port < 65536) or ((a.cookie_file or a.connect_state) and a.port is None):
    p.error("use a valid explicit loopback port with --cookie-file")


def read_regular(path, limit, private=False):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= limit:
            raise ValueError("unsafe file type or size")
        if private and (info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600):
            raise ValueError("cookie file must be owner-owned and mode 0600")
        data = stream.read(limit + 1)
        if len(data) != info.st_size:
            raise ValueError("file changed during the check")
        return data


def identify(userdata):
    identity = read_regular(userdata / "environment-id", 512)
    key = read_regular(userdata / "secrets/server-signing-key.bin", 65536)
    return identity, hashlib.sha256(key).digest()


def get(route, cookie=None):
    connection = http.client.HTTPConnection("127.0.0.1", a.port, timeout=5)
    try:
        origin = f"http://127.0.0.1:{a.port}"
        headers = {"Origin": origin}
        if cookie:
            headers["Cookie"] = cookie
        connection.request("GET", route, headers=headers)
        response = connection.getresponse()
        if route == "/api/projects":
            return response.status, {}
        raw = response.read(2_000_001)
        parsed = json.loads(raw) if len(raw) <= 2_000_000 else {}
        return response.status, parsed if isinstance(parsed, dict) else {}
    finally:
        connection.close()


try:
    identity, signer = identify(a.userdata)
    if a.reference_userdata:
        other_id, other_signer = identify(a.reference_userdata)
        same_id = hmac.compare_digest(identity, other_id)
        same_signer = hmac.compare_digest(signer, other_signer)
        print(f"T3 authorization: environment identity unchanged={same_id}; signing key unchanged={same_signer}")
        if not (same_id and same_signer):
            raise SystemExit(1)
    else:
        print("T3 authorization: identity and signing-key files readable")
    if a.port is not None:
        status, desc = get("/.well-known/t3/environment")
        if status != 200 or desc.get("environmentId") != identity.decode("ascii").strip():
            print("T3 authorization: running identity does not match userdata")
            raise SystemExit(1)
        print("T3 authorization: running identity matches userdata")
    cookie = None
    if a.cookie_file:
        cookie = read_regular(a.cookie_file, 16384, private=True).decode("ascii").strip()
        if not re.fullmatch(r"t3_session(?:_[0-9a-f]+){0,2}=[A-Za-z0-9_.~-]+", cookie):
            raise ValueError("unexpected cookie form")
        status, session = get("/api/auth/session", cookie)
        protected, _ = get("/api/projects", cookie)
        control, _ = get("/api/projects")
        accepted = status == protected == 200 and session.get("authenticated") is True and control == 401
        print(f"T3 authorization: same browser session accepted={accepted}; protected API HTTP={protected}")
        if not accepted:
            raise SystemExit(1)
    else:
        print("T3 authorization: browser cookie check skipped (no private cookie file supplied)")
    if a.connect_state:
        status, state = get('/api/connect/link-state', cookie)
        linked = state.get('linked')
        if status != 200 or not isinstance(linked, bool) or state.get('linkRevoked') is not False:
            print('T3 Connect: existing link state could not be verified')
            raise SystemExit(1)
        print('T3 Connect linked: ' + ('YES' if linked else 'NO'))
        tunnel = state.get('managedTunnelActive')
        print('T3 Connect managed tunnel configured: ' + ('YES' if tunnel is True else 'NO' if tunnel is False else 'UNKNOWN'))
        reachability = state.get('reachability')
        status = reachability.get('status') if isinstance(reachability, dict) else None
        print('T3 Connect reported reachability: ' + (status if status in ('reachable', 'unreachable') else 'unknown'))
        if (a.connect_state == 'held' and tunnel is True) or (a.connect_state != 'inspect' and linked != (a.connect_state == 'linked')):
            raise SystemExit(1)
except (OSError, ValueError, UnicodeError, http.client.HTTPException):
    print("T3 authorization: required file or loopback check failed")
    raise SystemExit(1)
PY
