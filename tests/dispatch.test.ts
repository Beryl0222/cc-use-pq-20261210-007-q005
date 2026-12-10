import assert from "node:assert/strict";
import { test } from "node:test";
import { ledger } from "../src/custody/ledger.js";
import { material } from "../src/custody/reconcile.js";
import { publicSettings, readContract } from "../src/custody/schedule.js";
import { dispatch } from "../src/dispatch/manifest.js";
import { reconcileFloor, readSweeps } from "../src/dispatch/sweep.js";
import { handover } from "../src/dispatch/instructions.js";
import { packBook, readSource } from "../src/intake/seals.js";
import { action, alpha, beta, broughtAlpha, key, paper, readyAlpha, rules, sweep, tag, terminal } from "./fixtures.js";

const configuration = readContract(rules);
const source = (label: string, ...files: Buffer[]) => readSource(label, files);
const materials = [source("Paper", paper), source("Recovered", terminal)];
const detail = (cutoff: number, inputs = materials) => {
  const accepted = material(configuration, inputs, cutoff);
  return { ...accepted, ...ledger(accepted.events) };
};

test("manual baggage cannot be released because a new system started accepting other tickets", () => {
  const original = detail(80);
  assert.deepEqual(original.parcels.map(row => row.stage), ["manual", "manual", "manual"]);
  const mid = detail(81);
  assert.equal(mid.parcels[0].stage, "accepted");
  assert.equal(mid.parcels[0].lastOutlet, "Restore");
  assert.equal(mid.parcels[1].stage, "manual");
  assert.equal(mid.parcels[0].history.length, 2);
  const late = detail(100);
  assert.deepEqual(late.parcels.map(row => [row.ticket, row.stage]),
    [["Alpha", "ready"], ["Beta", "ready"], ["Gamma", "manual"]]);
  assert.equal(late.parcels[0].last.hash, key(readyAlpha));
  assert.deepEqual(late.parcels[0].history.map(row => row.hash), [key(alpha), key(broughtAlpha), key(readyAlpha)]);
});

test("duplicate documents remain one source of authority while competing serial numbers block both", () => {
  const replay = source("Additional", paper);
  const same = detail(100, [replay, ...materials]);
  assert.equal(same.encounters.filter(row => row.state === "duplicate").length, 3);
  assert.equal(same.parcels[0].history[0].source, "Additional");
  assert.equal(same.parcels[0].stage, "ready");
  const duplicate = tag("Alpha", 1, { seen: 95, destination: "Garden" });
  const clash = source("Other", packBook("DeskOne", "DayOne", "manual", [duplicate]));
  const early = detail(90, [...materials, clash]);
  assert.equal(early.parcels[0].destination, "Museum");
  const late = detail(100, [...materials, clash]);
  assert.ok(!late.parcels.some(row => row.ticket === "Alpha"));
  assert.equal(late.encounters.filter(row => row.state === "disputed").length, 2);
  assert.ok(late.decisions.some(row => row.detail === "original tag absent" && row.ticket === "Alpha"));
});

test("same-tag successors create an actionable hold and successors cannot choose a branch", () => {
  const hold = action("hold", "Alpha", 1, key(broughtAlpha), { seen: 83 });
  const side = source("Side", packBook("Checker", "ShiftTwo", "recovered", [hold]));
  const early = detail(82, [...materials, side]);
  assert.equal(early.parcels[0].stage, "ready");
  const late = detail(83, [...materials, side]);
  assert.equal(late.parcels[0].stage, "held");
  assert.equal(late.parcels[0].last.hash, key(broughtAlpha));
  assert.deepEqual(late.decisions.filter(row => row.detail === "competing successors").map(row => row.action).sort(),
    ["hold", "ready"]);
  const falseAction = action("ready", "Alpha", 1, key(hold), { serial: "AfterHold", seen: 87 });
  const follow = source("Follow", packBook("Restore", "ShiftTwo", "recovered", [falseAction]));
  assert.ok(detail(90, [...materials, side, follow]).decisions.some(row =>
    row.citation.hash === key(falseAction) && row.detail === "no accepted predecessor"));
});

test("desk office, work location and actual tag author restrict accepted instructions", () => {
  const impersonated = source("Bogus", packBook("Restore", "DayOne", "manual", [tag("Alice")]));
  const wrongStation = source("Desk", packBook("DeskOne", "DayTwo", "manual", [tag("Bern", 1, { station: "Garden" })]));
  const correction = source("Extra", packBook("Checker", "DayOne", "recovered", [
    action("redirect", "Alpha", 1, key(readyAlpha), { destination: "Garden" }),
  ]));
  const items = detail(90, [...materials, impersonated, wrongStation, correction]);
  const denied = items.encounters.filter(row => row.state === "unauthorized");
  assert.deepEqual(denied.map(row => row.reason), ["outlet edition mismatch", "station outside outlet", "outlet action not allowed"]);
  assert.equal(items.parcels[0].destination, "Museum");
  assert.equal(items.parcels.length, 3);
});

test("predecessor receipt and station must be correct even when a digest is known", () => {
  const early = action("accept", "Alpha", 1, key(alpha), { seen: 60, tick: 52, serial: "Early" });
  const wrong = action("hold", "Alpha", 2, key(alpha), { seen: 67, tick: 55, station: "Museum", serial: "Place" });
  const observed = detail(100, [...materials, source("Additional", packBook("Restore", "DayOne", "recovered", [early, wrong]))]);
  assert.equal(observed.parcels[0].stage, "ready");
  const errors = observed.decisions.filter(row => row.outcome === "refused").map(row => row.detail);
  assert.deepEqual(errors, ["predecessor arrived after action", "action at different station"]);
});

test("ready bags use open vehicles in order; capacity and closed deadlines do not consume reservations", () => {
  const inventory = detail(100).parcels;
  const state = dispatch(configuration, inventory, 100, 130);
  assert.deepEqual(state.decisions.map(row => [row.ticket, row.outcome, row.vehicle ?? row.cabinetSlot]),
    [["Alpha", "load", "Morning"], ["Beta", "load", "Later"], ["Gamma", "cabinet", 1]]);
  assert.deepEqual(state.decisions[1].offers.map(row => [row.vehicle, row.reason, row.currentMass]),
    [["Morning", "over_mass", 8], ["Later", "loaded", 0]]);
  const afterDeparture = dispatch(configuration, inventory, 111, 130);
  assert.equal(afterDeparture.decisions[0].offers[0].reason, "closed");
  assert.deepEqual(afterDeparture.vehicles.find(row => row.vehicle === "Later")?.tickets, ["Alpha", "Beta"]);
  const beforeOpening = dispatch(configuration, detail(89).parcels, 89, 105);
  assert.equal(beforeOpening.decisions[0].offers[0].reason, "too_early");
  assert.deepEqual(beforeOpening.cabinets.find(row => row.station === "Base")?.overflow, ["Gamma"]);
});

test("physical check protects the vehicles without erasing paperwork or cabinet capacity", () => {
  const data = sweep([{ ticket: "Alpha", bin: "BinA", mass: alpha.mass }, { ticket: "Beta", bin: "BinB", mass: 9 }]);
  const tally = readSweeps(data, configuration);
  const current = detail(100).parcels;
  const past = reconcileFloor(tally, current, 97);
  const present = reconcileFloor(tally, current, 100);
  assert.equal(past.floor.active.length, 0);
  assert.equal(present.known.get("Alpha")?.state, "matches");
  assert.equal(present.known.get("Beta")?.state, "mass_differs");
  assert.equal(present.known.get("Gamma")?.state, "absent");
  const output = dispatch(configuration, current, 100, 130, present.known);
  assert.equal(output.decisions[0].outcome, "load");
  assert.deepEqual(output.decisions[1].offers, []);
  assert.equal(output.decisions[1].evidence.length, 3);
  assert.equal(output.decisions[1].reason, "floor discrepancy: mass_differs");
  const tasks = handover(output.decisions, present.known);
  assert.deepEqual(tasks.tasks.map(row => [row.ticket, row.action]),
    [["Gamma", "locate"], ["Beta", "reweigh"], ["Gamma", "restore_receipt"]]);
});

test("identity, time and physical occurrences are separate conditions of a successful sweep", () => {
  const seen = { ticket: "Alpha", bin: "SlotA", mass: alpha.mass };
  const wrongTime = sweep([seen], { scanned: 71 });
  const sameDesk = sweep([seen], { outlet: "Restore" });
  const current = detail(100).parcels;
  assert.equal(reconcileFloor(readSweeps(wrongTime, configuration), current, 100).known.get("Alpha")?.state, "scan_predates");
  assert.equal(reconcileFloor(readSweeps(sameDesk, configuration), current, 100).known.get("Alpha")?.state, "self_checked");
  const duplicate = sweep([seen, { ...seen, bin: "Another" }, { ticket: "Unknown", bin: "Spare", mass: beta.mass }]);
  const result = reconcileFloor(readSweeps(duplicate, configuration), current, 100);
  assert.equal(result.known.get("Alpha")?.state, "multiple");
  assert.equal(result.floor.foreign[0].ticket, "Unknown");
  assert.throws(() => readSweeps(sweep([seen, seen]), configuration), /sighting bin/);
  assert.throws(() => readSweeps(sweep([seen], { outlet: "DeskOne" }), configuration), /unauthorized/);
});

test("input ordering changes neither canonical rules nor eligibility", () => {
  const reverse = readContract({ ...rules, coaches: rules.coaches.slice().reverse(),
    stations: rules.stations.slice().reverse(), outlets: rules.outlets.slice().reverse() });
  assert.deepEqual(publicSettings(reverse), publicSettings(configuration));
  assert.deepEqual(dispatch(reverse, detail(100).parcels, 100, 120),
    dispatch(configuration, detail(100, materials.slice().reverse()).parcels, 100, 120));
  assert.throws(() => readContract({ ...rules, coaches: [rules.coaches[0], rules.coaches[0]] }), /duplicate/);
  assert.throws(() => readContract({ ...rules, coaches: [{ ...rules.coaches[0], depart: 90 }] }), /bounds/);
});

test("redirect requires a fresh readiness action and does not reuse the prior destination", () => {
  const redirect = action("redirect", "Alpha", 1, key(readyAlpha), { serial: "GardenNew", destination: "Garden", tick: 89, seen: 95 });
  const reaffirm = action("accept", "Alpha", 2, key(redirect), { serial: "AcceptGarden", tick: 95, seen: 96 });
  const confirm = action("ready", "Alpha", 3, key(reaffirm), { serial: "ReadyGarden", tick: 96, seen: 98 });
  const corrections = source("Change", packBook("Restore", "DayThree", "recovered", [redirect, reaffirm, confirm]));
  const result = [94, 95, 97, 100].map(until => {
    const point = detail(until, [corrections, ...materials]);
    return dispatch(configuration, point.parcels, until, 130).decisions[0];
  });
  assert.deepEqual(result.map(row => [row.destination, row.outcome, row.vehicle ?? null]), [
    ["Museum", "load", "Morning"],
    ["Garden", "cabinet", null],
    ["Garden", "cabinet", null],
    ["Garden", "load", "Park"],
  ]);
  assert.equal(result[3].evidence.length, 6);
  assert.equal(result[3].evidence.at(-1)?.hash, key(confirm));
  assert.equal(result[1].evidence.at(-1)?.hash, key(redirect));
  assert.equal(result[0].evidence.at(-1)?.hash, key(readyAlpha));
});
