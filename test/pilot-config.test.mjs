import assert from "node:assert/strict";
import { test } from "node:test";
import { deskData, pilotEnv } from "../lib/pilot-config.mjs";

test("the corrected prefix takes precedence over both compatibility spellings", () => {
  const env = { PORT: "1000", T3SHEPARD_PORT: "2000", T3SHEPHERD_PORT: "3000" };
  assert.equal(pilotEnv("PORT", env), "3000");
  delete env.T3SHEPHERD_PORT;
  assert.equal(pilotEnv("PORT", env), "2000");
  delete env.T3SHEPARD_PORT;
  assert.equal(pilotEnv("PORT", env), "1000");
});

test("an explicitly empty setting masks a lower-priority value", () => {
  assert.equal(pilotEnv("DESK_PLAY_URL", {
    DESK_PLAY_URL: "http://legacy",
    T3SHEPHERD_DESK_PLAY_URL: "",
  }), "");
});

test("desk and ingestion keep the existing state root unless configured", () => {
  assert.equal(deskData({}, "/pilot"), "/pilot/.local/share/t3shepard/desk");
  assert.equal(deskData({ DESK_DATA: "/existing" }, "/pilot"), "/existing");
  assert.equal(deskData({ T3SHEPHERD_DESK_DATA: "/configured" }, "/pilot"), "/configured");
});
