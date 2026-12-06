"""Materialize a sealed, approved tar in a private mount before native launch."""
import hashlib
import os
from pathlib import Path, PurePosixPath
import shutil
import sys
import tarfile

root = Path("/tmp/codex-native-release")


def unpack():
    root.mkdir(mode=0o700)
    seen = set()
    with os.fdopen(4, "rb") as archive, tarfile.open(fileobj=archive, mode="r:") as tar:
        for member in tar:
            path = PurePosixPath(member.name)
            if (path.is_absolute() or ".." in path.parts or not path.parts
                    or path.parts[0] not in ("t3", "codex")
                    or (path.parts[0] == "codex" and (path.parts != ("codex",) or not member.isfile()))
                    or path in seen or len(seen) >= 8192):
                raise ValueError("invalid native archive entry")
            seen.add(path)
            target = root / path
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)
            elif member.isfile():
                target.parent.mkdir(parents=True, exist_ok=True)
                with tar.extractfile(member) as source, target.open("xb") as dest:
                    shutil.copyfileobj(source, dest)
                target.chmod(0o500 if member.mode & 0o100 else 0o400)
            else:
                raise ValueError("invalid native archive type")


def verify(t3_name, t3_sha, codex_sha):
    if t3_name in ("", ".", "..") or "/" in t3_name:
        raise ValueError("invalid T3 name")
    for path, expected in ((root / "t3" / t3_name, t3_sha), (root / "codex", codex_sha)):
        if not os.access(path, os.X_OK):
            raise ValueError("native executable permission missing")
        with path.open("rb") as file:
            if hashlib.file_digest(file, "sha256").hexdigest() != expected:
                raise ValueError("native executable pin mismatch")


if sys.argv[1:] == ["unpack"]:
    unpack()
else:
    verify(*sys.argv[1:])
