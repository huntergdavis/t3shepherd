import { createHash } from "node:crypto";
import { approvalRequestIdLimit, validApprovalRequestId } from "../public/native-approval.js";

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encodedLimit = Math.ceil(approvalRequestIdLimit * 4 / 3);
const checksum = bytes => createHash("sha256").update(bytes).digest("hex");

export function encodeApprovalRequestId(id) {
  if (!validApprovalRequestId(id) || !id.isWellFormed()) throw new Error("Invalid approval request ID.");
  const bytes = Buffer.from(id, "utf8");
  return bytes.toString("base64url") + "." + checksum(bytes);
}

export function decodeApprovalRequestId(token) {
  if (typeof token !== "string" || token.length > encodedLimit + 65 || !/^[A-Za-z0-9_-]+\.[a-f0-9]{64}$/.test(token))
    throw new Error("Invalid approval request token.");
  const [encoded, expectedChecksum] = token.split(".");
  const bytes = Buffer.from(encoded, "base64url");
  if (bytes.toString("base64url") !== encoded || checksum(bytes) !== expectedChecksum) throw new Error("Invalid approval request token.");
  const id = decoder.decode(bytes);
  if (!validApprovalRequestId(id)) throw new Error("Invalid approval request token.");
  return id;
}
