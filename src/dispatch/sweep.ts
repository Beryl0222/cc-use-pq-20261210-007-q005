import type { Parcel } from "../custody/ledger.js";
import type { Contract } from "../custody/schedule.js";
import { identifier, instructions, list, quantity, sorted, table } from "../custody/shape.js";

interface Sight {
  ticket: string;
  bin: string;
  mass: number;
}

interface Tally {
  id: string;
  station: string;
  outlet: string;
  scanned: number;
  seen: number;
  found: Sight[];
}

function sight(value: unknown): Sight {
  const row = instructions(value, ["ticket", "bin", "mass"], "cabinet sighting");
  return { ticket: identifier(row.ticket, "sighted ticket"), bin: identifier(row.bin, "bin"),
    mass: quantity(row.mass, "sighted mass", 1, 50000) };
}

function tally(value: unknown, directory: Contract): Tally {
  const row = instructions(value, ["id", "station", "outlet", "scanned", "seen", "found"], "cabinet sweep");
  const station = identifier(row.station, "sweep station");
  const outlet = identifier(row.outlet, "sweep outlet");
  const inspector = directory.outlets.get(outlet);
  if (!directory.stations.has(station) || !inspector || !inspector.stations.includes(station) ||
      inspector.edition !== "recovered") throw new Error("sweep has unauthorized station or outlet");
  const seen = quantity(row.seen, "sweep receipt");
  const found = list(row.found, "sightings", 0, 10000, sight).sort((a, b) => sorted(a.ticket, b.ticket));
  table(found, row => row.bin, "sighting bin");
  return { id: identifier(row.id, "sweep id"), station, outlet,
    scanned: quantity(row.scanned, "sweep time", 0, seen), seen, found };
}

export function readSweeps(value: unknown, directory: Contract) {
  const data = instructions(value, ["schema", "sweeps"], "sweep file");
  if (data.schema !== "trip-sweeps/1") throw new Error("unknown sweep version");
  const sweeps = list(data.sweeps, "sweeps", 0, 200, value => tally(value, directory));
  table(sweeps, row => row.id, "sweep id");
  return sweeps.sort((a, b) => sorted(a.id, b.id));
}

export interface Physical {
  ticket: string;
  station: string;
  state: "matches" | "absent" | "elsewhere" | "mass_differs" | "multiple" | "self_checked" | "scan_predates";
  sights: ({ shift: string; station: string; scanned: number; outlet: string } & Sight)[];
}

function recent(a: Tally, b: Tally) {
  return b.scanned - a.scanned || b.seen - a.seen || sorted(a.id, b.id);
}

export function reconcileFloor(sweeps: readonly Tally[], parcels: readonly Parcel[], cutoff: number) {
  const byStation = new Map<string, Tally>();
  for (const sweep of sweeps.filter(row => row.seen <= cutoff).sort(recent)) {
    if (!byStation.has(sweep.station)) byStation.set(sweep.station, sweep);
  }
  const tickets = table(parcels, parcel => parcel.ticket, "ledger ticket");
  const sightings = new Map<string, Physical["sights"]>();
  for (const sweep of byStation.values()) {
    for (const found of sweep.found) {
      const positions = sightings.get(found.ticket) ?? [];
      positions.push({ ...found, station: sweep.station, shift: sweep.id, outlet: sweep.outlet, scanned: sweep.scanned });
      sightings.set(found.ticket, positions);
    }
  }
  const mismatches = [];
  const known = new Map<string, Physical>();
  for (const parcel of parcels) {
    const found = sightings.get(parcel.ticket) ?? [];
    const sweep = byStation.get(parcel.station);
    if (!sweep && !found.length) continue;
    let state: Physical["state"];
    if (found.length > 1) state = "multiple";
    else if (found.length && found[0].station !== parcel.station) state = "elsewhere";
    else if (!sweep || sweep.scanned < parcel.changed) state = "scan_predates";
    else if (!found.length) state = "absent";
    else if (found[0].mass !== parcel.mass) state = "mass_differs";
    else if (sweep.outlet === parcel.lastOutlet) state = "self_checked";
    else state = "matches";
    const result = { ticket: parcel.ticket, station: parcel.station, state, sights: found };
    known.set(parcel.ticket, result);
    if (state !== "matches") mismatches.push(result);
  }
  const foreign = [];
  for (const [ticket, list] of sightings) {
    const parcel = tickets.get(ticket);
    if (!parcel || parcel.stage === "void") foreign.push({ ticket, state: parcel ? "void" : "unknown", sights: list });
  }
  return {
    known,
    floor: {
      active: [...byStation.values()].sort((a, b) => sorted(a.station, b.station)),
      mismatches: mismatches.sort((a, b) => sorted(a.ticket, b.ticket)),
      foreign: foreign.sort((a, b) => sorted(a.ticket, b.ticket)),
    },
  };
}
