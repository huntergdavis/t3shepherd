#!/usr/bin/env python3
"""Scratch-only SQLite/WAL fixtures and independent userdata fingerprints."""
import hashlib
from http.cookies import SimpleCookie
import json
import os
from pathlib import Path
import sqlite3
import stat
import subprocess
import sys
from urllib.request import build_opener, ProxyHandler, Request


MAIN = "statev2.sqlite"
SHARED = {Path("providers/antigravity-acp"), Path("usage-home")}


def seed(root):
    """One original row in main; the other 16 live only in an uncheckpointed WAL."""
    db = sqlite3.connect(root / MAIN)
    db.executescript("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;"
                     "CREATE TABLE IF NOT EXISTS rehearsal_marker(x);"
                     "DELETE FROM rehearsal_marker; INSERT INTO rehearsal_marker VALUES (1);")
    assert db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0] == 0
    db.executemany("INSERT INTO rehearsal_marker VALUES (?)", [(i,) for i in range(2, 18)])
    db.commit()
    assert (root / (MAIN + "-wal")).stat().st_size > 0
    assert (root / (MAIN + "-shm")).is_file()
    os._exit(0)  # leave the committed WAL, without closing/checkpointing SQLite


def fingerprint(root):
    records = {}
    for path in sorted(root.rglob("*")):
        rel = path.relative_to(root)
        # These two deliberately shared scopes are tested separately by refreshing a
        # synthetic token through the candidate and observing it after rollback.
        if any(rel == shared or shared in rel.parents for shared in SHARED):
            continue
        st = path.lstat()
        data = [st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns]
        if stat.S_ISREG(st.st_mode):
            with path.open("rb") as stream:
                data.append(hashlib.file_digest(stream, "sha256").hexdigest())
        elif path.is_symlink():
            data.append(os.readlink(path))
        records[str(rel)] = data
    print(json.dumps(records, sort_keys=True))


def cookie_probe(root, jar, pair):
    # Loopback-only synthetic browser authorization. Store the cookie out of logs,
    # never pass it on argv, and use the same origin for all three probes.
    base = str(root / "home")
    origin = "http://127.0.0.1:3796"
    opener = build_opener(ProxyHandler({}))

    def request(path, cookie=None, body=None):
        headers = {"Origin": origin}
        if cookie:
            headers["Cookie"] = cookie
        if body is not None:
            headers["Content-Type"] = "application/json"
        data = json.dumps(body).encode() if body is not None else None
        return opener.open(Request(origin + path, data=data, headers=headers), timeout=30)

    with request("/.well-known/t3/environment") as response:
        identity = json.load(response)["environmentId"]
    if pair:
        cli = root / "bin/t3"
        result = subprocess.run([str(cli), "auth", "pairing", "create", "--base-dir", base,
                                 "--label", "synthetic-0118-rehearsal", "--json"], check=True, timeout=45,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, cwd=base,
                                env={"HOME": base, "PATH": "/usr/bin:/bin", "T3CODE_HOME": base})
        credential = json.loads(result.stdout)["credential"]
        with request("/api/auth/browser-session", body={"credential": credential}) as response:
            assert json.load(response).get("authenticated") is True
            cookies = SimpleCookie()
            for header in response.headers.get_all("Set-Cookie", []):
                cookies.load(header)
            usable = [item for item in cookies.values() if item.value]
            assert len(usable) == 1
            with jar.open("x") as stream:
                stream.write(usable[0].OutputString(attrs=[]))
            jar.with_suffix(".identity").write_text(identity)
    cookie = jar.read_text()
    assert jar.with_suffix(".identity").read_text() == identity
    with request("/api/auth/session", cookie=cookie) as response:
        assert json.load(response).get("authenticated") is True
    with request("/api/projects", cookie=cookie) as response:
        assert response.status == 200


command, *args = sys.argv[1:]
if command == "seed":
    seed(Path(args[0]))
elif command == "fingerprint":
    fingerprint(Path(args[0]))
elif command == "registry":
    # Real team_directory, but do not open the host's registry or bind a real role.
    db = sqlite3.connect(args[0])
    db.executescript("CREATE TABLE bindings(environment_id TEXT, project TEXT, role TEXT, thread TEXT, until TEXT);"
                     "CREATE TABLE scoped_project_names(id TEXT, environment_id TEXT, title TEXT, repository TEXT, canonical TEXT);")
    db.close()
elif command == "cookie":
    cookie_probe(Path(args[0]), Path(args[1]), args[2] == "pair")
elif command == "serve":
    root = Path(args[0])
    assert args[1] == "--base-dir" and args[3:6] == ["--host", "127.0.0.1", "--port"]
    home, port = args[2], args[6]
    assert home == str(root / "home") == os.environ.get("T3CODE_HOME")
    cli = str(root / "bin/t3")
    # Don't inherit the user's service environment, provider credentials, login shell or bus.
    os.execve(cli, [cli, "serve", "--host", "127.0.0.1", "--port", port, "--base-dir", home, "--no-browser"], {
        "HOME": home, "SHELL": "/bin/sh", "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8",
        "XDG_DATA_HOME": home, "XDG_CONFIG_HOME": str(root / "config"), "XDG_CACHE_HOME": str(root / "cache"),
        "XDG_RUNTIME_DIR": str(root / "run"), "DBUS_SESSION_BUS_ADDRESS": f"unix:path={root}/run/bus",
        "T3CODE_HOME": home, "T3CODE_ENVIRONMENT_LABEL": "T3 upgrade rehearsal", "T3CODE_INSTALL_BIN_DIR": str(root / "bin"),
        "T3CODE_TELEMETRY_ENABLED": "false", "T3CODE_OTEL_SDK_DISABLED": "true",
    })
else:
    raise ValueError(command)