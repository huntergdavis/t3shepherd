#!/usr/bin/node
import { readAcknowledgement } from "../lib/gomodel-codex-operator.mjs";

try {
  const { cli, thread, childEnv } = await readAcknowledgement(process.env.T3SHEPHERD_PI_CHILD_CONFIG);
  const args = process.argv.slice(2);
  // T3 may probe discovery without assigning a thread. The extension refuses
  // inference until it sees the exact native thread and running projection.
  if (process.env.T3CODE_THREAD_ID !== thread &&
      (process.env.T3CODE_THREAD_ID || !args.includes("--offline") || !args.includes("--no-session"))) {
    throw new Error("Pi child scope refused");
  }
  const env = { ...process.env, ...childEnv };
  delete env.T3SHEPHERD_PI_CHILD_CONFIG;
  process.execve(process.execPath, [process.execPath, cli, ...args], env);
  throw new Error("Pi child exec failed");
} catch {
  process.stderr.write("Pi child launch refused.\n");
  process.exitCode = 1;
}
