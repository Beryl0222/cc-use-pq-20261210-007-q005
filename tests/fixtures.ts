import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encode } from "../src/intake/frame.js";
import { packBook } from "../src/intake/seals.js";
import { sha } from "../src/custody/shape.js";

export const rules = {
  exercise: "FieldTrip",
  stations: [
    { id: "Base", slots: 2 }, { id: "Museum", slots: 4 }, { id: "Garden", slots: 1 },
  ],
  outlets: [
    { id: "DeskOne", edition: "manual", stations: ["Base"], actions: ["tag", "hold", "void"] },
    { id: "Restore", edition: "recovered", stations: ["Base", "Museum"],
      actions: ["tag", "accept", "ready", "hold", "void", "redirect"] },
    { id: "Checker", edition: "recovered", stations: ["Base", "Museum", "Garden"], actions: ["hold"] },
  ],
  coaches: [
    { id: "Morning", from: "Base", destination: "Museum", open: 90, depart: 111, limit: 12, maxBags: 2 },
    { id: "Later", from: "Base", destination: "Museum", open: 100, depart: 130, limit: 50, maxBags: 3 },
    { id: "Park", from: "Base", destination: "Garden", open: 95, depart: 120, limit: 25, maxBags: 2 },
  ],
};

export function tag(ticket: string, sequence = 1, extra: Record<string, unknown> = {}) {
  return { kind: "tag", serial: "Tag" + ticket, sequence, seen: 60 + sequence,
    tick: 50 + sequence, ticket, station: "Base", destination: "Museum", mass: 8, group: "ClassA",
    note: '研学组，"西门"\n第二张', ...extra };
}

export function action(kind: string, ticket: string, sequence: number, previous: string,
  extra: Record<string, unknown> = {}) {
  return { kind, serial: kind + ticket, sequence, seen: 80 + sequence, tick: 70 + sequence, ticket,
    station: "Base", previous, note: "Desk receipt " + kind, ...extra };
}

export const key = (row: unknown) => sha(encode(row).subarray(75, -1));

export const alpha = tag("Alpha");
export const beta = tag("Beta", 2, { mass: 11 });
export const gamma = tag("Gamma", 3, { mass: 4 });
export const paper = packBook("DeskOne", "DayOne", "manual", [alpha, beta, gamma]);
export const broughtAlpha = action("accept", "Alpha", 1, key(alpha), { seen: 81 });
export const readyAlpha = action("ready", "Alpha", 2, key(broughtAlpha), { seen: 82 });
export const broughtBeta = action("accept", "Beta", 3, key(beta), { seen: 88 });
export const readyBeta = action("ready", "Beta", 4, key(broughtBeta), { seen: 92 });
export const terminal = packBook("Restore", "DayOne", "recovered", [broughtAlpha, readyAlpha, broughtBeta, readyBeta]);

export function sweep(found: unknown[], extra: Record<string, unknown> = {}) {
  return { schema: "trip-sweeps/1", sweeps: [
    { id: "Walk", station: "Base", outlet: "Checker", scanned: 97, seen: 98, found, ...extra },
  ]};
}

export async function fixture(options: { paper?: Buffer; terminal?: Buffer; scan?: unknown } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "field-trip-"));
  const local = (name: string) => join(directory, name);
  const json = (name: string, value: unknown) => writeFile(local(name), JSON.stringify(value) + "\n");
  await Promise.all([
    json("rules.json", rules),
    json("inputs.json", { sources: [{ label: "Paper", file: "paper.dat" }, { label: "Recovered", file: "recovered.dat" }] }),
    writeFile(local("paper.dat"), options.paper ?? paper),
    writeFile(local("recovered.dat"), options.terminal ?? terminal),
  ]);
  if (options.scan) await json("floor.json", options.scan);
  return { local, json, inputs: { rules: local("rules.json"), source: local("inputs.json"), width: 1024,
    ...(options.scan ? { sweep: local("floor.json") } : {}) },
  close: () => rm(directory, { recursive: true, force: true }) };
}
