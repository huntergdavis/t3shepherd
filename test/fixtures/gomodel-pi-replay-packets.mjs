import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { pathToFileURL } from "node:url";

export async function verifyPiReplayPackets(dir, replay) {
  const read = file => readFile(join(dir, file), "utf8");
  const capture = await read("gateway-capture.txt");
  assert.match(capture, /^0 packets dropped by kernel$/m);
  const packetLines = (await read("gateway-packets.txt")).trim().split("\n");
  const capturedCount = capture.match(/^(\d+) packets? captured$/m);
  assert.ok(capturedCount, "Expected completed tcpdump capture statistics");
  assert.equal(packetLines.length, Number(capturedCount[1]), "Capture includes all reported packets");
  const packets = packetLines.map(line => {
    const match = /^(\d+\.\d+) IP 127\.0\.0\.1\.\d+ > 127\.0\.0\.1\.(\d+): tcp (\d+)$/.exec(line);
    assert.ok(match, "Expected IPv4 loopback TCP header metadata");
    const [, seconds, port, bytes] = match;
    assert.equal(Number(port), replay.gatewayPort);
    return { time: Number(seconds) * 1000, bytes: Number(bytes) };
});

const { gatewayColdStart: start, gatewayReleased: release, gatewayRoutedDone: complete,
  gatewayMeasuredEnd: end, directPhases } = replay;
assert.ok(start < release && release < complete && complete < end, "Expected ordered measurement windows");
const window = (from, to) => packets.filter(packet => packet.time >= from && packet.time < to);
const beforeReadiness = window(start, release);
assert.equal(beforeReadiness.length, 0, "Gateway traffic before readiness publication");
const routed = window(release, complete);
assert.ok(routed.length >= 2 && routed.some(packet => packet.bytes > 0), "Capture observed the routed connection and payload");
assert.deepEqual(directPhases.map(phase => phase.phase), ["bypass", "restore"]);
const [bypass, restore] = directPhases;
assert.ok(complete < bypass.startTime && bypass.startTime < bypass.endTime && bypass.endTime <= restore.startTime &&
  restore.startTime < restore.endTime && restore.endTime <= end, "Expected ordered recovery windows");
const bypassPackets = window(bypass.startTime, bypass.endTime).length;
const restorePackets = window(restore.startTime, restore.endTime).length;
assert.equal(bypassPackets, 0, "Gateway traffic during bypass");
assert.equal(restorePackets, 0, "Gateway traffic during restore");
const afterRouted = window(complete, end);
assert.equal(afterRouted.length, 0, "Gateway traffic after the routed turn through restore");

const proof = {
  port: replay.gatewayPort, beforeReadinessPackets: beforeReadiness.length, routedWindowPackets: routed.length,
  afterRoutedTurnPackets: afterRouted.length, bypassPackets, restorePackets, kernelDroppedPackets: 0,
};
return proof;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2];
  const replay = JSON.parse(await readFile(join(dir, "qualification-receipt.json"), "utf8"));
  const proof = await verifyPiReplayPackets(dir, replay);
  await writeFile(join(dir, "gateway-packet-receipt.json"), JSON.stringify(proof, null, 2) + "\n", { mode: 0o600 });
  console.log("Gateway port metadata verified", JSON.stringify(proof));
}
