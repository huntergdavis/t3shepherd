#!/usr/bin/env python3
"""Scratch-only fixtures and independent content fingerprints for the 0.1.18 rehearsal."""
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import sys


ENTRIES = (
    "statev2.sqlite", "statev2.sqlite-wal", "statev2.sqlite-shm", "settings.json",
    "server-owner.sqlite", "server-owner.sqlite-journal", "relay-clients", "secrets",
    "keybindings.json", "model-manifest.json",
)
MAIN, WAL, SHM = ENTRIES[:3]


def seed(root):
    for name, content in {"settings.json": "{}", "keybindings.json": "[]", "model-manifest.json": "{}"}.items():
        dest = root / name
        if not dest.exists():
            dest.write_text(content)
    sqlite3.connect(root / "server-owner.sqlite").close()
    (root / "server-owner.sqlite-journal").touch()
    for name in ("relay-clients", "secrets"):
        (root / name).mkdir(exist_ok=True)
        (root / name / "crash-matrix-fixture").write_text(name + " fixture\n")
    assert (root / MAIN).is_file()
    db = sqlite3.connect(root / MAIN)
    db.executescript("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;"
                     "CREATE TABLE IF NOT EXISTS crash_matrix(x);"
                     "DELETE FROM crash_matrix; INSERT INTO crash_matrix VALUES (17);")
    assert (root / WAL).stat().st_size > 0 and (root / SHM).is_file()
    os._exit(0)  # no SQLite close/checkpoint: preserve a real, nonempty original WAL


def fingerprint(root, backup):
    for name in ENTRIES:
        # SQLite can regenerate its WAL index. The rehearsal checks it separately before startup.
        if name == SHM:
            continue
        saved = backup / name if backup else None
        source = saved if saved and saved.exists() else root / name
        if not source.exists():
            continue
        for path in [source, *sorted(source.rglob("*"))]:
            logical = Path(name) / path.relative_to(source)
            if path.is_dir():
                print(f"dir  {logical}")
            else:
                with path.open("rb") as stream:
                    digest = hashlib.file_digest(stream, "sha256").hexdigest()
                print(f"{digest}  {logical}")


def corrupt(case, path):
    if case == "truncated":
        path.write_text('{"originals": [')
        return
    manifest = json.loads(path.read_text())
    if case == "empty":
        manifest["originals"] = []
    elif case == "missing-main":
        manifest["originals"].remove(MAIN)
    elif case == "duplicate":
        manifest["originals"].append(MAIN)
    elif case == "traversal":
        manifest["originals"].append("../" + MAIN)
    elif case in ("stamp", "unit", "link", "oldTarget"):
        manifest[case] = "unrelated"
    elif case == "foreign-inode":
        manifest["identities"][MAIN]["ino"] = "0"
    elif case == "wrong-size":
        manifest["identities"][MAIN]["size"] = "0"
    elif case == "retag":
        manifest["stamp"] = path.parent.name
    elif case == "main-only":
        manifest["originals"] = [MAIN]
        manifest["identities"] = {MAIN: manifest["identities"][MAIN]}
    else:
        raise ValueError(case)
    path.write_text(json.dumps(manifest) + "\n")


command, *args = sys.argv[1:]
if command == "entries":
    print(*ENTRIES)
elif command == "seed":
    seed(Path(args[0]))
elif command == "registry":
    # Exercise real team_directory, but never read the host's registry or bind a real role.
    db = sqlite3.connect(args[0])
    db.executescript("CREATE TABLE bindings(environment_id TEXT, project TEXT, role TEXT, thread TEXT, until TEXT);"
                     "CREATE TABLE scoped_project_names(id TEXT, environment_id TEXT, title TEXT, repository TEXT, canonical TEXT);")
    db.close()
elif command == "serve":
    root, port = Path(args[0]), args[1]
    cli = str(root / "bin/t3")
    home = str(root / "home")
    # Don't inherit the user's service environment, provider credentials, login shell or bus.
    os.execve(cli, [cli, "serve", "--host", "127.0.0.1", "--port", port, "--base-dir", home, "--no-browser"], {
        "HOME": home, "SHELL": "/bin/sh", "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8",
        "XDG_DATA_HOME": home, "XDG_CONFIG_HOME": str(root / "config"), "XDG_CACHE_HOME": str(root / "cache"),
        "XDG_RUNTIME_DIR": str(root / "run"), "DBUS_SESSION_BUS_ADDRESS": f"unix:path={root}/run/bus",
        "T3CODE_HOME": home, "T3CODE_ENVIRONMENT_LABEL": "T3 upgrade rehearsal", "T3CODE_INSTALL_BIN_DIR": str(root / "bin"),
        "T3CODE_TELEMETRY_ENABLED": "false", "T3CODE_OTEL_SDK_DISABLED": "true",
    })
elif command == "fingerprint":
    fingerprint(Path(args[0]), Path(args[1]) if len(args) == 2 else None)
elif command == "corrupt":
    corrupt(args[0], Path(args[1]))
else:
    raise ValueError(command)
