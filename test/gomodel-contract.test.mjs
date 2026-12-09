import assert from "node:assert/strict";
import { test } from "node:test";
import {
  GOMODEL_URL, SHIM_URL, USER_PATH_HEADER, TAGGING_HEADER, VIRTUAL_MODELS, BILLING_BUCKETS,
  resolveGoModelUrls, normalizeSlug, buildUserPath, buildLabels, serializeLabels, buildAttributionHeaders,
} from "../lib/gomodel-contract.mjs";

test("endpoint defaults and overrides are explicit loopback HTTP origins", () => {
  assert.equal(GOMODEL_URL, "http://127.0.0.1:8080");
  assert.equal(SHIM_URL, "http://127.0.0.1:3775");
  assert.deepEqual(resolveGoModelUrls(), { gomodelUrl: GOMODEL_URL, shimUrl: SHIM_URL });
  assert.deepEqual(resolveGoModelUrls({ GOMODEL_URL: "http://[::1]:65535/", SHIM_URL: "http://127.0.0.1:1" }), {
    gomodelUrl: "http://[::1]:65535", shimUrl: "http://127.0.0.1:1",
  });
});

test("bad origin overrides fail without falling back or echoing input", () => {
  for (const value of [
    "", null, "http://localhost:8080", "http://127.1:8080", "http://2130706433:8080",
    "http://0.0.0.0:8080", "http://[::]:8080", "http://127.0.0.1", "http://127.0.0.1:0",
    "http://127.0.0.1:08080", "http://127.0.0.1:65536", "https://127.0.0.1:8080",
    "http://127.0.0.1:8080/x", "http://127.0.0.1:8080?", "http://127.0.0.1:8080/#x",
    "http://operator:private-marker@127.0.0.1:8080", "http://127.0.0.1:8080\n",
    " http://127.0.0.1:8080", "http://127.0.0.1:8080\\",
  ]) {
    for (const key of ["GOMODEL_URL", "SHIM_URL"]) {
      assert.throws(() => resolveGoModelUrls({ [key]: value }),
        error => error instanceof TypeError && error.message.startsWith(key) && !error.message.includes("private-marker"));
    }
  }
  assert.throws(() => resolveGoModelUrls({ SHIM_URL: GOMODEL_URL + "/" }), /distinct origins/);
});

test("slugs normalize ASCII case within the documented bounds", () => {
  assert.equal(normalizeSlug("LookingGlassNX"), "lookingglassnx");
  assert.equal(normalizeSlug("A9.b_c-d"), "a9.b_c-d");
  assert.equal(normalizeSlug("A".repeat(64)), "a".repeat(64));
});

test("slug-based fields reject whitespace, traversal, injection and non-strings", () => {
  for (const value of [
    "", " worker", "worker ", "\tworker", "a b", "a\r", "a\n", "a\r\nInjected: x",
    "foo..bar", "..", ".", "/worker", "foo//bar", "a\\b", "a%2fb", "a,b", "a:b", "a\0b",
    "-foo", "_foo", "a\u200bb", "A\u212a", "A".repeat(65), null, 42, {}, [],
  ]) {
    assert.throws(() => normalizeSlug(value), TypeError);
    for (const field of ["project", "role", "provider", "feature"]) {
      assert.throws(() => buildLabels({ [field]: value }), TypeError);
    }
  }
});

test("user paths distinguish attributed, shared, fallback and system cases", () => {
  assert.equal(buildUserPath({ project: "Poolrad", role: "Reviewer-2" }), "/projects/poolrad/roles/reviewer-2");
  assert.equal(buildUserPath({ project: "Poolrad", role: "Shared" }), "/projects/poolrad/roles/shared");
  assert.equal(buildUserPath({ role: "Worker" }), "/unattributed/roles/worker");
  assert.equal(buildUserPath(), "/unattributed");
  assert.equal(buildUserPath({ service: "Decision-Router" }), "/system/decision-router");
  for (const fields of [
    { project: "poolrad" }, { project: "", role: "worker" }, { role: ".." }, { role: "worker\r\n" },
    { service: "a/b" }, { service: null }, { project: "p", service: "s" }, { role: "worker", service: "s" },
  ]) assert.throws(() => buildUserPath(fields), TypeError);
});

test("aliases and buckets are fixed and emitted labels use canonical values", () => {
  assert.deepEqual(VIRTUAL_MODELS, {
    decision: "shepherd/decision", coord: "shepherd/coord", worker: "shepherd/worker", reviewer: "shepherd/reviewer",
    mid: "shepherd/mid",
  });
  assert.deepEqual(buildLabels({ vmodel: "Shepherd/Mid" }), ["vmodel:shepherd/mid"]);
  assert.deepEqual(BILLING_BUCKETS, { cashApi: "cash_api", subscriptionEquiv: "subscription_equiv", directQuota: "direct_quota" });
  assert.deepEqual(buildLabels({
    project: "Poolrad", role: "Worker", provider: "claudeAgent", vmodel: "Shepherd/Worker", feature: "PR-Triage",
  }), ["project:poolrad", "role:worker", "provider:claudeagent", "vmodel:shepherd/worker", "feature:pr-triage"]);
  for (const vmodel of ["shepherd", "shepherd/unknown", "shepherd//worker", "other/worker", "shepherd/worker\n"]) {
    assert.throws(() => buildLabels({ vmodel }), /virtual model/);
  }
});

test("serialization collapses equivalent labels and rejects conflicts and injection", () => {
  assert.equal(serializeLabels(["ROLE:Worker", "role:worker", "vmodel:Shepherd/Worker", "VMODEL:shepherd/worker"]),
    "role:worker,vmodel:shepherd/worker");
  assert.equal(serializeLabels([]), "");
  for (const labels of [
    "role:worker", ["role:worker", "role:reviewer"], ["other:worker"], ["role:worker,provider:fake"],
    ["role:worker\r\nInjected: x"], ["role:worker:reviewer"], ["role:"], ["role"], [null],
  ]) assert.throws(() => serializeLabels(labels), TypeError);
});

test("canonical headers use the configured names and never serialize an empty tag header", () => {
  assert.equal(USER_PATH_HEADER, "X-GoModel-User-Path");
  assert.equal(TAGGING_HEADER, "X-GoModel-Labels");
  assert.deepEqual(buildAttributionHeaders({ project: "Poolrad", role: "Shared", provider: "codex" }), {
    "X-GoModel-User-Path": "/projects/poolrad/roles/shared",
    "X-GoModel-Labels": "project:poolrad,role:shared,provider:codex",
  });
  assert.deepEqual(buildAttributionHeaders({ service: "decision-router", vmodel: "shepherd/decision" }), {
    "X-GoModel-User-Path": "/system/decision-router",
    "X-GoModel-Labels": "vmodel:shepherd/decision",
  });
  assert.deepEqual(buildAttributionHeaders(), { "X-GoModel-User-Path": "/unattributed" });
  assert.throws(() => buildAttributionHeaders({ role: "worker", feature: "x\nInjection: y" }), TypeError);
});
