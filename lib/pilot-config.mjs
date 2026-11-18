import { homedir } from "node:os";
import { join } from "node:path";

export function pilotEnv(key, env = process.env) {
  return env["T3SHEPHERD_" + key] ?? env["T3SHEPARD_" + key] ?? env[key];
}

export function deskData(env = process.env, home = homedir()) {
  return pilotEnv("DESK_DATA", env) || join(home, ".local/share/t3shepard/desk");
}
