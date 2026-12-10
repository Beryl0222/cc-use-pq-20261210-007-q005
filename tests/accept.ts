import assert from "node:assert/strict";
import { issue, verify } from "../src/dispatch/archive.js";
import { compare } from "../src/dispatch/compare.js";
import { signoff } from "../src/dispatch/signoff.js";
import { trace } from "../src/dispatch/trace.js";
import { alpha, beta, fixture, key, readyAlpha, sweep } from "./fixtures.js";

const work = await fixture({ scan: sweep([
  { ticket: "Alpha", bin: "BoxA", mass: alpha.mass }, { ticket: "Beta", bin: "BoxB", mass: beta.mass - 1 },
]) });
try {
  const early = work.local("early.json");
  const late = work.local("late.json");
  const before = await issue({ ...work.inputs, width: 1 }, 81, 130, early);
  const after = await issue({ ...work.inputs, width: 11 }, 100, 130, late);
  assert.equal(before.report.decisions[0].outcome, "cabinet");
  assert.equal(after.report.decisions[0].vehicle, "Morning");
  assert.equal(after.report.decisions[1].reason, "floor discrepancy: mass_differs");
  assert.ok(after.report.handover.tasks.some(row => row.ticket === "Beta" && row.action === "reweigh"));
  const changes = await compare(early, late);
  assert.equal(changes.changes[0].after?.vehicle, "Morning");
  const audit = await trace(late, work.inputs.source, "Alpha");
  assert.deepEqual(audit.frames[0].data, alpha);
  assert.equal(audit.frames[2].hash, key(readyAlpha));
  await work.json("driver.json", { schema: "trip-driver/1", archive: after.checksum, issuer: "Coach",
    scans: [{ ticket: "Alpha", coach: "Morning", minute: 101, seal: key(readyAlpha) }] });
  const confirmed = await signoff(late, work.local("driver.json"), work.local("review.json"));
  assert.equal(confirmed.review.totals.accepted, 1);
  assert.ok((await verify(early, work.inputs)).verified);
  assert.ok((await verify(late, work.inputs)).verified);
  console.log(JSON.stringify({ first: before.report.cutoff, second: after.report.cutoff,
    changes: changes.changes.length, retrievedFrames: audit.frames.length, released: confirmed.review.totals.accepted }));
} finally {
  await work.close();
}
