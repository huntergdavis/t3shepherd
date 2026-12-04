import { constants } from "node:fs";
import { open } from "node:fs/promises";

const tokenPattern = /^[A-Za-z0-9_-]{24,128}$/;
export const isIngressToken = value => typeof value === "string" && tokenPattern.test(value);

export async function readIngressToken(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.geteuid() || info.nlink !== 1 ||
        ![0o400, 0o600].includes(info.mode & 0o7777) || info.size < 24 || info.size > 129) return;
    // One byte beyond the accepted limit detects growth after stat.
    const bytes = Buffer.alloc(130);
    const { bytesRead } = await file.read(bytes);
    if (bytesRead !== info.size) return;
    const token = bytes.subarray(0, bytesRead).toString("utf8").replace(/\n$/, "");
    if (isIngressToken(token)) return token;
  } finally {
    await file.close();
  }
}
