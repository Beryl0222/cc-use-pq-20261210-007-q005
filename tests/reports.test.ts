import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { collect, issue, readReport, verify } from "../src/dispatch/archive.js";
import { compare } from "../src/dispatch/compare.js";
import { signoff } from "../src/dispatch/signoff.js";
import { trace } from "../src/dispatch/trace.js";
import { signature } from "../src/custody/shape.js";
import { alpha, beta, fixture, key, paper, readyAlpha, rules, sweep } from "./fixtures.js";

const exec = promisify(execFile);
const cli = (args: string[]) => exec(process.execPath, ["dist/src/cli.js", ...args]);

test("write-once dispatch from a one-byte stream can be verified in any chunk size", async t => {
  const work = await fixture();
  t.after(work.close);
  const target = work.local("file.json");
  const initial = await issue({ ...work.inputs, width: 1 }, 100, 130, target);
  const result = await verify(target, { ...work.inputs, width: 7 });
  assert.deepEqual(result, { verified: true, checksum: initial.checksum, cutoff: 100, tickets: 3 });
  assert.deepEqual(await readReport(target), initial);
  const second = await collect({ ...work.inputs, width: 32_000 }, 100, 130);
  assert.deepEqual(second, initial.report);
  await assert.rejects(issue(work.inputs, 102, 131, target), /EEXIST/);
  assert.equal((await readReport(target)).checksum, initial.checksum);
});

test("archive digest and independent recomputation detect different changes", async t => {
  const work = await fixture({ scan: sweep([{ ticket: "Alpha", bin: "First", mass: alpha.mass }]) });
  t.after(work.close);
  const original = work.local("original.json");
  const modified = work.local("modified.json");
  const written = await issue(work.inputs, 100, 130, original);
  const changed = { ...written.report, decisions: written.report.decisions.slice(1) };
  await work.json("modified.json", { checksum: written.checksum, report: changed });
  await assert.rejects(readReport(modified), /checksum mismatch/);
  await work.json("modified.json", { checksum: signature(changed), report: changed });
  await assert.rejects(verify(modified, work.inputs), /decisions changed/);
  await work.json("rules.json", { ...rules, coaches: rules.coaches.slice().reverse() });
  assert.ok((await verify(original, work.inputs)).verified);
  await work.json("rules.json", { ...rules, stations: rules.stations.map(row =>
    row.id === "Base" ? { ...row, slots: 55 } : row) });
  await assert.rejects(verify(original, work.inputs), /settings changed/);
  await work.json("rules.json", rules);
  await work.json("floor.json", sweep([{ ticket: "Alpha", bin: "First", mass: alpha.mass + 1 }]));
  await assert.rejects(verify(original, work.inputs), /floor inventory changed/);
});

test("two periods compare arrival effects without changing the first report", async t => {
  const work = await fixture();
  t.after(work.close);
  const earlier = await issue(work.inputs, 89, 130, work.local("early.json"));
  const later = await issue(work.inputs, 100, 130, work.local("late.json"));
  const revised = await compare(work.local("early.json"), work.local("late.json"));
  assert.equal(revised.before.checksum, earlier.checksum);
  assert.equal(revised.after.checksum, later.checksum);
  assert.deepEqual(revised.changes.map(row => [row.ticket, row.before?.outcome, row.after?.outcome]), [
    ["Alpha", "cabinet", "load"], ["Beta", "cabinet", "load"], ["Gamma", "overflow", "cabinet"],
  ]);
  assert.ok(revised.vehicles.some(row => row.vehicle === "Morning" && row.after?.tickets[0] === "Alpha"));
  assert.equal(revised.settingsChanged, false);
  assert.ok((await verify(work.local("early.json"), work.inputs)).verified);
  await assert.rejects(compare(work.local("late.json"), work.local("early.json")), /receipt order/);
});

test("trace reopens precisely the ticket's multiple frames and detects replacement", async t => {
  const work = await fixture();
  t.after(work.close);
  const report = await issue(work.inputs, 100, 130, work.local("issued.json"));
  const looked = await trace(work.local("issued.json"), work.inputs.source, "Alpha");
  assert.equal(looked.checksum, report.checksum);
  assert.equal(looked.decision?.vehicle, "Morning");
  assert.deepEqual(looked.timeline.map(row => row.action), ["tag", "accept", "ready"]);
  assert.deepEqual(looked.frames.map(row => row.source), ["Paper", "Recovered", "Recovered"]);
  assert.deepEqual(looked.frames[0].data, alpha);
  assert.equal(looked.frames[2].hash, key(readyAlpha));
  await assert.rejects(trace(work.local("issued.json"), work.inputs.source, "Absent"), /absent/);
  const edit = Buffer.from(paper);
  edit[1] = 33;
  await writeFile(work.local("paper.dat"), edit);
  await assert.rejects(trace(work.local("issued.json"), work.inputs.source, "Alpha"), /file changed/);
  await assert.rejects(verify(work.local("issued.json"), work.inputs), /sources changed/);
});

test("driver signoff needs a matching plan, actual time, assigned vehicle and current credential", async t => {
  const work = await fixture();
  t.after(work.close);
  const saved = work.local("saved.json");
  const corrections = work.local("driver-review.json");
  const envelope = await issue(work.inputs, 100, 130, saved);
  const alphaReceipt = { ticket: "Alpha", coach: "Morning", minute: 100, seal: key(readyAlpha) };
  const betaProof = envelope.report.decisions.find(row => row.ticket === "Beta")?.evidence.at(-1)?.hash;
  assert.ok(betaProof);
  const betaReceipt = { ticket: "Beta", coach: "Later", minute: 129, seal: betaProof };
  const file = { schema: "trip-driver/1", archive: envelope.checksum, issuer: "Driver",
    scans: [alphaReceipt, alphaReceipt, { ...betaReceipt, minute: 130 },
      { ticket: "Gamma", coach: "Morning", minute: 103, seal: key(beta) }] };
  await work.json("scans.json", file);
  const out = await signoff(saved, work.local("scans.json"), corrections);
  assert.deepEqual(out.review.actions.map(row => [row.ticket, row.state, row.receipts.length]),
    [["Alpha", "accepted", 1], ["Beta", "late", 1], ["Gamma", "unexpected", 1]]);
  assert.deepEqual(out.review.vehicles[0].unresolved, ["Beta"]);
  assert.equal(JSON.parse(await readFile(corrections, "utf8")).checksum, out.checksum);
  assert.ok((await verify(saved, work.inputs)).verified);
  const variations = [
    [[{ ...alphaReceipt, minute: 99 }], "early", "missing"],
    [[{ ...alphaReceipt, coach: "Later" }, { ...betaReceipt, seal: key(beta) }], "wrong_vehicle", "wrong_tag"],
    [[alphaReceipt, { ...alphaReceipt, minute: 102 }, betaReceipt], "competing", "accepted"],
  ] as const;
  for (const [scans, a, b] of variations) {
    await work.json("scans.json", { ...file, scans });
    const check = await signoff(saved, work.local("scans.json"));
    assert.deepEqual(check.review.actions.map(row => row.state), [a, b]);
  }
  await assert.rejects(signoff(saved, work.local("scans.json"), corrections), /EEXIST/);
  await work.json("scans.json", { ...file, archive: "0".repeat(64) });
  await assert.rejects(signoff(saved, work.local("scans.json")), /another dispatch/);
});

test("CLI exposes checked output, parsing faults, and signoff without input mutation", async t => {
  const work = await fixture();
  t.after(work.close);
  const saved = work.local("saved.json");
  const core = ["--rules", work.inputs.rules, "--sources", work.inputs.source];
  const input = ["--cutoff", "100", "--end", "130"];
  const preview = JSON.parse((await cli(["preview", ...core, ...input])).stdout);
  assert.equal(preview.vehicles.length, 3);
  const run = JSON.parse((await cli(["issue", ...core, ...input, "--output", saved])).stdout);
  assert.equal(run.tickets, 3);
  assert.ok(JSON.parse((await cli(["verify", ...core, "--width", "2", "--report", saved])).stdout).verified);
  await assert.rejects(cli(["preview", ...core, ...input, "--cutoff", "51"]), /repeated option/);
  await assert.rejects(cli(["preview", ...core, "--cutoff", "100", "--end", "50"]), /bounds/);
  await assert.rejects(cli(["trace", "--report", saved, "--sources", work.inputs.source, "--ticket", "bad/id"]),
    /invalid ticket/);
  const file = { schema: "trip-driver/1", archive: run.checksum, issuer: "Operator", scans: [] };
  await work.json("receipt.json", file);
  const output = JSON.parse((await cli(["signoff", "--report", saved, "--receipts", work.local("receipt.json")])).stdout);
  assert.equal(output.review.totals.missing, 2);
  assert.equal((await readReport(saved)).checksum, run.checksum);
});
