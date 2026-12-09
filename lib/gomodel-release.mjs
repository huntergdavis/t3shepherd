// The one pinned GoModel release. Every script, fixture, test and runbook
// takes the version and hashes from here; nothing else spells them out.
//
// Provenance of v0.2.11, checked when the pin was set (#404):
// - The release was published by github-actions[bot] on 2026-12-07 from tag
//   v0.2.11, commit afea6bd14ba1533746c333981cff54c1af3bb0e7. The binary
//   reports that commit in `gomodel --version`.
// - Each archive hash equals both the publisher's checksums.txt line and the
//   digest GitHub records for the uploaded asset. checksums.txt itself hashes
//   to checksumsSha256.
// - The executable hash is of the `gomodel` member of that archive.
// - sourceArchiveSha256 is GitHub's source tarball of that commit
//   (archive/<commit>.tar.gz), from which the Desk's dashboard embed is built
//   (#403); it was checked when the embed design was researched.
// https://github.com/ENTERPILOT/GoModel/releases/tag/v0.2.11
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const deepFreeze = value => {
  for (const child of Object.values(value)) if (child && typeof child === "object") deepFreeze(child);
  return Object.freeze(value);
};

export const GOMODEL_RELEASE = deepFreeze({
  version: "0.2.11",
  tag: "v0.2.11",
  commit: "afea6bd14ba1533746c333981cff54c1af3bb0e7",
  checksumsSha256: "19f987f4f5e680b9c50a4a801ce0d91b14d9a19c524713db2fa31516d80a4d03",
  sourceArchiveSha256: "dfcb3fe48522a97a9ee787c88bfa9c13f42c4bb670c78dc480710a9cf7e2bcd1",
  linux: {
    amd64: {
      archive: "gomodel_0.2.11_linux_amd64.tar.gz",
      archiveSize: 20176831,
      archiveSha256: "15c7cf7b329130a12f117006304ab65e0aa5d02b4dc1dcbbb6024ad9649c011a",
      binarySha256: "38387f61eddffb6946cdfa3d8dd49310ebdb5a74f08628f0b7d2d1076aefeb21",
    },
    arm64: {
      archive: "gomodel_0.2.11_linux_arm64.tar.gz",
      archiveSize: 18319764,
      archiveSha256: "3fdd57476649d21739368965f2c0789229a8ffa8c00ccc365de42e89ff8c52bf",
      binarySha256: "ccd0c24b57a3485b048ca8e1a96eaaa1940f253dbe87cd60d7da23f0a726e2c0",
    },
  },
});

// The Decisions runtime, qualification and replays run on Linux amd64.
export const GOMODEL_ARCHIVE = GOMODEL_RELEASE.linux.amd64.archive;
export const GOMODEL_ARCHIVE_SHA256 = GOMODEL_RELEASE.linux.amd64.archiveSha256;
export const GOMODEL_BINARY_SHA256 = GOMODEL_RELEASE.linux.amd64.binarySha256;
export const GOMODEL_RELEASE_URL = `https://github.com/ENTERPILOT/GoModel/releases/tag/${GOMODEL_RELEASE.tag}`;
export const GOMODEL_SOURCE_ARCHIVE_URL = `https://github.com/ENTERPILOT/GoModel/archive/${GOMODEL_RELEASE.commit}.tar.gz`;

export function goModelAsset(arch) {
  const asset = Object.hasOwn(GOMODEL_RELEASE.linux, arch) ? GOMODEL_RELEASE.linux[arch] : undefined;
  if (!asset) throw new Error("Unpinned GoModel architecture.");
  return {
    ...asset,
    url: `https://github.com/ENTERPILOT/GoModel/releases/download/${GOMODEL_RELEASE.tag}/${asset.archive}`,
  };
}

// Shell callers read one field at a time, for example
// `node lib/gomodel-release.mjs binarySha256 amd64` or
// `node lib/gomodel-release.mjs version`.
export function goModelField(field, arch) {
  if (arch === undefined) {
    if (["version", "tag", "commit", "checksumsSha256", "sourceArchiveSha256"].includes(field)) return String(GOMODEL_RELEASE[field]);
    throw new Error("Unknown GoModel release field.");
  }
  const asset = goModelAsset(arch);
  if (!Object.hasOwn(asset, field)) throw new Error("Unknown GoModel asset field.");
  return String(asset[field]);
}

function invokedDirectly() {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
}

if (invokedDirectly()) {
  try {
    if (process.argv.length < 3 || process.argv.length > 4) throw new Error("Usage: gomodel-release.mjs FIELD [ARCH]");
    process.stdout.write(goModelField(process.argv[2], process.argv[3]) + "\n");
  } catch (error) {
    process.stderr.write(error.message + "\n");
    process.exitCode = 1;
  }
}
