import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { issue, readReport, verify } from "../src/dispatch/archive.js";
import { compare } from "../src/dispatch/compare.js";
import { signoff } from "../src/dispatch/signoff.js";
import { trace } from "../src/dispatch/trace.js";
import { ledger } from "../src/custody/ledger.js";
import { material } from "../src/custody/reconcile.js";
import { readContract } from "../src/custody/schedule.js";
import { rules } from "./fixtures.js";
import { dispatch } from "../src/dispatch/manifest.js";
import { handover } from "../src/dispatch/instructions.js";
import { readSweeps, reconcileFloor } from "../src/dispatch/sweep.js";
import { packBook, readSource } from "../src/intake/seals.js";
import { Decoder, encode, MARK } from "../src/intake/frame.js";
import { sha } from "../src/custody/shape.js";

const exec = promisify(execFile);
const keyOf = (row: unknown) => sha(encode(row).subarray(75, -1));
const contract = readContract(rules);

interface ScenarioOptions {
  day2Station?: string;
  day2Outlet?: string;
  day2Destination?: string;
}

function scenario(options: ScenarioOptions = {}) {
  const day2Station = options.day2Station ?? "Base";
  const day2Outlet = options.day2Outlet ?? "DeskOne";
  const day2Destination = options.day2Destination ?? "Museum";
  const day1Tag = { kind: "tag", serial: "TagNum", sequence: 1, seen: 61, tick: 51, ticket: "Num",
    station: "Base", destination: "Museum", mass: 8, group: "ClassA",
    note: 'DayOne paper tag, "west gate"\nfirst box' };
  const day2Tag = { kind: "tag", serial: "TagNum", sequence: 1, seen: 104, tick: 100, ticket: "Num",
    station: day2Station, destination: day2Destination, mass: 11, group: "ClassB",
    note: "DayTwo numbering restarts\nsecond box" };
  const d1Accept = { kind: "accept", serial: "AcceptNumD1", sequence: 1, seen: 106, tick: 102, ticket: "Num",
    station: "Base", previous: keyOf(day1Tag), note: "cross-shift supplement of the DayOne tag" };
  const d1Ready = { kind: "ready", serial: "ReadyNumD1", sequence: 2, seen: 108, tick: 107, ticket: "Num",
    station: "Base", previous: keyOf(d1Accept), note: "DayOne box ready" };
  const d2Accept = { kind: "accept", serial: "AcceptNumD2", sequence: 3, seen: 109, tick: 108, ticket: "Num",
    station: day2Station, previous: keyOf(day2Tag), note: "DayTwo own tag recovery" };
  const d2Ready = { kind: "ready", serial: "ReadyNumD2", sequence: 4, seen: 110, tick: 109, ticket: "Num",
    station: day2Station, previous: keyOf(d2Accept), note: "DayTwo box ready" };
  const files = {
    paper1: packBook("DeskOne", "DayOne", "manual", [day1Tag]),
    paper2: packBook(day2Outlet, "DayTwo", "manual", [day2Tag]),
    recover: packBook("Restore", "DayTwo", "recovered", [d1Accept, d1Ready, d2Accept, d2Ready]),
  };
  const hashes = {
    day1Tag: keyOf(day1Tag), day2Tag: keyOf(day2Tag),
    d1Accept: keyOf(d1Accept), d1Ready: keyOf(d1Ready),
    d2Accept: keyOf(d2Accept), d2Ready: keyOf(d2Ready),
  };
  const bagDayOne = "DeskOne/DayOne/TagNum";
  const bagDayTwo = day2Outlet + "/DayTwo/TagNum";
  return { rows: { day1Tag, day2Tag, d1Accept, d1Ready, d2Accept, d2Ready }, hashes, files, bagDayOne, bagDayTwo };
}

function materials(s: ReturnType<typeof scenario>) {
  return [
    readSource("PaperDayOne", [s.files.paper1]),
    readSource("PaperDayTwo", [s.files.paper2]),
    readSource("RecoverDayTwo", [s.files.recover]),
  ];
}

test("same label number restarted in a new shift resolves two independent bags by original tag basis", () => {
  const s = scenario();
  const accepted = material(contract, materials(s), 110);
  assert.equal(accepted.encounters.filter(row => row.state === "candidate").length, 6);
  const state = ledger(accepted.events);
  assert.equal(state.parcels.length, 2);
  assert.deepEqual(state.parcels.map(p => [p.ticket, p.shift, p.mass, p.stage, p.last.hash]), [
    ["Num", "DayOne", 8, "ready", s.hashes.d1Ready],
    ["Num", "DayTwo", 11, "ready", s.hashes.d2Ready],
  ]);
  assert.deepEqual(state.parcels.map(p => p.bagId), [s.bagDayOne, s.bagDayTwo]);
  assert.equal(state.decisions.filter(row => row.outcome !== "accepted").length, 0);
  assert.ok(state.decisions.every(row => !row.bagId ||
    row.bagId === s.bagDayOne || row.bagId === s.bagDayTwo));

  const load = dispatch(contract, state.parcels, 110, 130);
  assert.deepEqual(load.decisions.map(row => [row.ticket, row.shift, row.outcome, row.vehicle]), [
    ["Num", "DayOne", "load", "Morning"],
    ["Num", "DayTwo", "load", "Later"],
  ]);
  assert.deepEqual(load.vehicles.find(row => row.vehicle === "Morning")?.bags.map(b => [b.ticket, b.shift]),
    [["Num", "DayOne"]]);
  assert.deepEqual(load.vehicles.find(row => row.vehicle === "Later")?.bags.map(b => [b.ticket, b.shift]),
    [["Num", "DayTwo"]]);
});

test("number-only sweep over repeated numbers at one station prompts evidence and never guesses by time", () => {
  const s = scenario();
  const parcels = ledger(material(contract, materials(s), 110).events).parcels;
  const sweepData = { schema: "trip-sweeps/1", sweeps: [{ id: "WalkCross", station: "Base", outlet: "Checker",
    scanned: 109, seen: 110, found: [{ ticket: "Num", bin: "BinNum", mass: 8 }] }] };
  const floor = reconcileFloor(readSweeps(sweepData, contract), parcels, 110);
  assert.equal(floor.known.get("Num")?.state, "ambiguous");
  assert.deepEqual(floor.floor.ambiguous.map(row => row.ticket), ["Num"]);
  assert.equal(floor.byBag.get(s.bagDayOne)?.state, "ambiguous");
  assert.equal(floor.byBag.get(s.bagDayTwo)?.state, "ambiguous");

  const blocked = dispatch(contract, parcels, 110, 130, floor.byBag);
  assert.deepEqual(blocked.decisions.map(row => [row.shift, row.outcome, row.cabinetSlot]), [
    ["DayOne", "cabinet", 1], ["DayTwo", "cabinet", 2],
  ]);
  assert.ok(blocked.decisions.every(row => !row.vehicle));
  const tasks = handover(blocked.decisions, floor.byBag);
  const supplements = tasks.tasks.filter(row => row.action === "supplement_evidence");
  assert.deepEqual(supplements.map(row => row.shift).sort(), ["DayOne", "DayTwo"]);
  assert.ok(supplements.every(row => /shift|evidence/i.test(row.note)));
});

test("sweep material naming the issuing shift attributes only that bag; station scope separates stations", () => {
  const s = scenario();
  const parcels = ledger(material(contract, materials(s), 110).events).parcels;
  const withBasis = { schema: "trip-sweeps/1", sweeps: [{ id: "WalkBasis", station: "Base", outlet: "Checker",
    scanned: 109, seen: 110, found: [{ ticket: "Num", bin: "BinNum", mass: 8, originShift: "DayOne" }] }] };
  const floor = reconcileFloor(readSweeps(withBasis, contract), parcels, 110);
  assert.equal(floor.byBag.get(s.bagDayOne)?.state, "matches");
  assert.equal(floor.byBag.get(s.bagDayTwo)?.state, "ambiguous");
  const load = dispatch(contract, parcels, 110, 130, floor.byBag);
  assert.deepEqual(load.decisions.map(row => [row.shift, row.outcome, row.vehicle ?? null]), [
    ["DayOne", "load", "Morning"], ["DayTwo", "cabinet", null],
  ]);

  // Different stations with an outlet authorized at the second station: the
  // station-scoped count locates the unique bag at Base and marks the other
  // bag recorded elsewhere.
  const splitRules = { ...rules, outlets: [...rules.outlets,
    { id: "DeskMuseum", edition: "manual" as const, stations: ["Museum"], actions: ["tag", "hold", "void"] as const }] };
  const splitContract = readContract(splitRules);
  const moved = scenario({ day2Station: "Museum", day2Outlet: "DeskMuseum", day2Destination: "Garden" });
  const splitParcels = ledger(material(splitContract, materials(moved), 110).events).parcels;
  assert.deepEqual(splitParcels.map(p => [p.shift, p.station]).sort(),
    [["DayOne", "Base"], ["DayTwo", "Museum"]]);
  const baseSweep = { schema: "trip-sweeps/1", sweeps: [{ id: "WalkBase", station: "Base", outlet: "Checker",
    scanned: 109, seen: 110, found: [{ ticket: "Num", bin: "BinBase", mass: 8 }] }] };
  const splitFloor = reconcileFloor(readSweeps(baseSweep, splitContract), splitParcels, 110);
  assert.equal(splitFloor.byBag.get(moved.bagDayOne)?.state, "matches");
  assert.equal(splitFloor.byBag.get(moved.bagDayTwo)?.state, "elsewhere");
});

test("issued reports, seal-based driver signoff and shift-scoped trace keep the original box confirmation", async t => {
  const work = await mkdtemp(join(tmpdir(), "pq-shift-"));
  t.after(() => rm(work, { recursive: true, force: true }));
  const local = (name: string) => join(work, name);
  const s = scenario();
  await writeFile(local("rules.json"), JSON.stringify(rules) + "\n");
  await writeFile(local("inputs.json"), JSON.stringify({ sources: [
    { label: "PaperDayOne", file: "paper1.dat" },
    { label: "PaperDayTwo", file: "paper2.dat" },
    { label: "RecoverDayTwo", file: "recover.dat" } ] }) + "\n");
  await Promise.all([
    writeFile(local("paper1.dat"), s.files.paper1),
    writeFile(local("paper2.dat"), s.files.paper2),
    writeFile(local("recover.dat"), s.files.recover),
  ]);
  const inputs = { rules: local("rules.json"), source: local("inputs.json"), width: 65536 };
  const reportPath = local("shift-report.json");
  const issued = await issue(inputs, 110, 130, reportPath);
  assert.equal(issued.report.decisions.length, 2);
  assert.ok((await verify(reportPath, { ...inputs, width: 1 })).verified);

  // Driver receipts carry the exact latest-op seal of each original chain;
  // an exact duplicate copy is merged and the repeated number never competes.
  const driver = { schema: "trip-driver/1", archive: issued.checksum, issuer: "Driver", scans: [
    { ticket: "Num", coach: "Morning", minute: 110, seal: s.hashes.d1Ready },
    { ticket: "Num", coach: "Morning", minute: 110, seal: s.hashes.d1Ready },
    { ticket: "Num", coach: "Later", minute: 120, seal: s.hashes.d2Ready },
  ] };
  await writeFile(local("driver.json"), JSON.stringify(driver) + "\n");
  const review = await signoff(reportPath, local("driver.json"));
  assert.equal(review.review.totals.accepted, 2);
  assert.equal(review.review.totals.competing, 0);
  assert.deepEqual(review.review.actions.map(row => [row.ticket, row.shift, row.state, row.receipts.length]), [
    ["Num", "DayOne", "accepted", 1],
    ["Num", "DayTwo", "accepted", 1],
  ]);
  const morning = review.review.vehicles.find(row => row.vehicle === "Morning");
  const later = review.review.vehicles.find(row => row.vehicle === "Later");
  assert.deepEqual(morning?.acceptedBags.map(b => b.shift), ["DayOne"]);
  assert.deepEqual(later?.acceptedBags.map(b => b.shift), ["DayTwo"]);

  // Trace without a selector returns both boxes grouped; with a shift selector
  // it reopens exactly that chain's frames and proves which box each action is.
  const allTrace = await trace(reportPath, inputs.source, "Num");
  assert.equal(allTrace.bags.length, 2);
  assert.deepEqual(allTrace.bags.map(b => [b.shift, b.frames.length]), [["DayOne", 3], ["DayTwo", 3]]);
  assert.equal(allTrace.frames.length, 6);
  const dayOneTrace = await trace(reportPath, inputs.source, "Num", { shift: "DayOne" });
  assert.deepEqual(dayOneTrace.timeline.map(row => row.action), ["tag", "accept", "ready"]);
  assert.equal((dayOneTrace.frames[0]?.data as { note: string }).note, s.rows.day1Tag.note);
  assert.deepEqual(dayOneTrace.frames.map(frame => frame.hash),
    [s.hashes.day1Tag, s.hashes.d1Accept, s.hashes.d1Ready]);
  assert.equal(dayOneTrace.decision?.vehicle, "Morning");
  const dayTwoTrace = await trace(reportPath, inputs.source, "Num", { bagId: s.bagDayTwo });
  assert.deepEqual(dayTwoTrace.frames.map(frame => frame.hash),
    [s.hashes.day2Tag, s.hashes.d2Accept, s.hashes.d2Ready]);
  await assert.rejects(trace(reportPath, inputs.source, "Num", { shift: "Ghost" }), /no bag/);

  // CLI trace selector works through the checked command surface.
  const cli = await exec(process.execPath, ["dist/src/cli.js", "trace", "--report", reportPath,
    "--sources", inputs.source, "--ticket", "Num", "--shift", "DayTwo"]);
  const cliJson = JSON.parse(cli.stdout);
  assert.equal(cliJson.bags.length, 1);
  assert.equal(cliJson.bags[0].shift, "DayTwo");
  assert.equal(cliJson.frames.at(-1)?.hash, s.hashes.d2Ready);
});

test("new and old period work orders compare per bag and a broken half-book never links to the nearest number", async t => {
  const work = await mkdtemp(join(tmpdir(), "pq-shift-compare-"));
  t.after(() => rm(work, { recursive: true, force: true }));
  const local = (name: string) => join(work, name);
  const s = scenario();
  await writeFile(local("rules.json"), JSON.stringify(rules) + "\n");
  await writeFile(local("inputs.json"), JSON.stringify({ sources: [
    { label: "PaperDayOne", file: "paper1.dat" },
    { label: "PaperDayTwo", file: "paper2.dat" },
    { label: "RecoverDayTwo", file: "recover.dat" } ] }) + "\n");
  await Promise.all([
    writeFile(local("paper1.dat"), s.files.paper1),
    writeFile(local("paper2.dat"), s.files.paper2),
    writeFile(local("recover.dat"), s.files.recover),
  ]);
  const inputs = { rules: local("rules.json"), source: local("inputs.json"), width: 65536 };
  const earlyPath = local("early.json");
  const latePath = local("late.json");
  await issue(inputs, 108, 130, earlyPath);
  await issue(inputs, 110, 130, latePath);
  const changes = await compare(earlyPath, latePath);
  assert.deepEqual(changes.changes.map(row => [row.bagId, row.ticket, row.before?.outcome, row.after?.outcome]), [
    [s.bagDayTwo, "Num", "cabinet", "load"],
  ]);
  assert.equal(changes.changes[0].after?.vehicle, "Later");

  // A truncated DayOne paper book is rejected as a whole; the complete DayTwo
  // book and recovery book are still accepted and nothing is fuzzy-linked.
  const brokenPrefix = s.files.paper1.subarray(0, s.files.paper1.lastIndexOf(MARK));
  const broken = readSource("PaperDayOne", [brokenPrefix]);
  assert.equal(broken.books[0].accepted, false);
  assert.deepEqual(broken.books[0].frames, []);
  const joined = Buffer.concat([brokenPrefix, s.files.paper2, s.files.recover]);
  const combined = readSource("Mixed", [joined]);
  assert.deepEqual(combined.books.filter(book => book.accepted).map(book => book.header?.shift),
    ["DayTwo", "DayTwo"]);
  const halfFrames: unknown[] = [];
  const decoder = new Decoder("Half", frame => halfFrames.push(frame));
  decoder.push(s.files.recover.subarray(0, 40));
  decoder.finish();
  assert.equal(halfFrames.length, 1);
  assert.equal((halfFrames[0] as { ok: boolean }).ok, false);
});

test("collect end-to-end with an ambiguous sweep keeps the evidence tasks in the issued report", async t => {
  const work = await mkdtemp(join(tmpdir(), "pq-shift-collect-"));
  t.after(() => rm(work, { recursive: true, force: true }));
  const local = (name: string) => join(work, name);
  const s = scenario();
  const sweep = { schema: "trip-sweeps/1", sweeps: [{ id: "WalkCross", station: "Base", outlet: "Checker",
    scanned: 109, seen: 110, found: [{ ticket: "Num", bin: "BinNum", mass: 8 }] }] };
  await writeFile(local("rules.json"), JSON.stringify(rules) + "\n");
  await writeFile(local("inputs.json"), JSON.stringify({ sources: [
    { label: "PaperDayOne", file: "paper1.dat" },
    { label: "PaperDayTwo", file: "paper2.dat" },
    { label: "RecoverDayTwo", file: "recover.dat" } ] }) + "\n");
  await writeFile(local("floor.json"), JSON.stringify(sweep) + "\n");
  await Promise.all([
    writeFile(local("paper1.dat"), s.files.paper1),
    writeFile(local("paper2.dat"), s.files.paper2),
    writeFile(local("recover.dat"), s.files.recover),
  ]);
  const taskInput = { rules: local("rules.json"), source: local("inputs.json"),
    width: 4096, sweep: local("floor.json") };
  const savedPath = local("swept-report.json");
  const issued = await issue(taskInput, 110, 130, savedPath);
  const report = issued.report;
  assert.deepEqual(report.decisions.map(row => [row.shift, row.outcome]), [
    ["DayOne", "cabinet"], ["DayTwo", "cabinet"],
  ]);
  assert.equal(report.floor.ambiguous.length, 1);
  assert.equal(report.handover.tasks.filter(row => row.action === "supplement_evidence").length, 2);
  assert.ok(report.handover.tasks.some(row => row.ticket === "Num" && row.shift === "DayOne"));
  assert.ok(report.handover.tasks.some(row => row.ticket === "Num" && row.shift === "DayTwo"));
  // The ambiguous report is a write-once archive that reads back and recomputes.
  const reread = await readReport(savedPath);
  assert.equal(reread.checksum, issued.checksum);
  assert.ok((await verify(savedPath, taskInput)).verified);
});
