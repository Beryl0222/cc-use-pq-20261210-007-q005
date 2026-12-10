import type { Parcel } from "../custody/ledger.js";
import type { Contract } from "../custody/schedule.js";
import { identifier, instructions, list, quantity, shaText, sorted, table } from "../custody/shape.js";
import type { BagIdentity } from "../custody/identity.js";

interface Sight {
  ticket: string;
  bin: string;
  mass: number;
  /** Optional material that ties a scanned number to one issuing shift. */
  originShift?: string;
  originTag?: string;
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
  const row = instructions(value, ["ticket", "bin", "mass", "originShift", "originTag"], "cabinet sighting");
  const result: Sight = { ticket: identifier(row.ticket, "sighted ticket"), bin: identifier(row.bin, "bin"),
    mass: quantity(row.mass, "sighted mass", 1, 50000) };
  if (row.originShift !== undefined) result.originShift = identifier(row.originShift, "sighted issuing shift");
  if (row.originTag !== undefined) result.originTag = shaText(row.originTag, "sighted original tag");
  return result;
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

export type PhysicalState = "matches" | "absent" | "elsewhere" | "mass_differs" | "multiple" |
  "self_checked" | "scan_predates" | "ambiguous";

export interface PhysicalSight extends Sight {
  station: string;
  /** Sweep record id that produced the sighting. */
  shift: string;
  outlet: string;
  scanned: number;
}

export interface BagCandidate {
  bagId: string;
  ticket: string;
  outlet: string;
  shift: string;
  serial: string;
  station: string;
  mass: number;
}

export interface Physical {
  ticket: string;
  /** Per-bag assessment keyed by the original tag identity. */
  bagId?: string;
  shift?: string;
  station: string;
  state: PhysicalState;
  sights: PhysicalSight[];
  /** Present on `ambiguous` results: every same-number bag still possible. */
  candidates?: BagCandidate[];
  reason?: string;
}

export interface FloorReconciliation {
  /** Ticket-number keyed assessment (one entry per scanned/expected number). */
  known: Map<string, Physical>;
  /** Original-bag identity keyed assessment used by dispatch and handover. */
  byBag: Map<string, Physical>;
  floor: {
    active: Tally[];
    mismatches: Physical[];
    foreign: { ticket: string; state: "void" | "unknown"; sights: PhysicalSight[] }[];
    ambiguous: Physical[];
  };
}

function recent(a: Tally, b: Tally) {
  return b.scanned - a.scanned || b.seen - a.seen || sorted(a.id, b.id);
}

function candidateOf(parcel: Parcel): BagCandidate {
  return { bagId: parcel.bagId, ticket: parcel.ticket, outlet: parcel.originOutlet,
    shift: parcel.shift, serial: parcel.serial, station: parcel.station, mass: parcel.mass };
}

/**
 * The original single-bag decision table. Kept verbatim for label numbers
 * that identify exactly one issuing bag.
 */
function assessSingle(parcel: Parcel, found: PhysicalSight[], sweep: Tally | undefined): Physical | null {
  if (!sweep && !found.length) return null;
  let state: PhysicalState;
  if (found.length > 1) state = "multiple";
  else if (found.length && found[0].station !== parcel.station) state = "elsewhere";
  else if (!sweep || sweep.scanned < parcel.changed) state = "scan_predates";
  else if (!found.length) state = "absent";
  else if (found[0].mass !== parcel.mass) state = "mass_differs";
  else if (sweep.outlet === parcel.lastOutlet) state = "self_checked";
  else state = "matches";
  return { ticket: parcel.ticket, bagId: parcel.bagId, shift: parcel.shift,
    station: parcel.station, state, sights: found };
}

function assessDuplicateTicket(ticket: string, group: Parcel[], sights: PhysicalSight[],
  byStation: Map<string, Tally>) {
  const candidates = group.map(candidateOf);
  const byBag = new Map<string, Physical>();
  const ambiguous: Physical[] = [];
  let ticketPhysical: Physical | undefined;

  // Explicit shift/tag evidence on a sighting can attribute it even when the
  // printed number was reissued; station scope also separates bags that sit
  // at different stations. Number-only scans at one shared station cannot.
  for (const parcel of group) {
    const sweep = byStation.get(parcel.station);
    const local = sights.filter(item => item.station === parcel.station);
    const basis = local.find(item =>
      (item.originShift && item.originShift === parcel.shift) ||
      (item.originTag && item.originTag === parcel.tagHash));
    const stationPeers = group.filter(other => other.station === parcel.station);

    let physical: Physical | null;
    if (basis) {
      // The count itself carries material naming this exact issuance.
      physical = assessSingle(parcel, local, sweep);
    } else if (stationPeers.length === 1) {
      // Only this same-number bag is at the counted station; station scope
      // is sufficient locator evidence (no time-based guess).
      physical = assessSingle(parcel, sights, sweep);
    } else if (local.length === 0) {
      // The latest tally at this station did not scan the repeated number.
      physical = assessSingle(parcel, [], sweep);
    } else {
      physical = {
        ticket, bagId: parcel.bagId, shift: parcel.shift, station: parcel.station,
        state: "ambiguous", sights: local, candidates,
        reason: "label number " + ticket + " was issued by multiple shifts; the count carries no shift basis",
      };
      ambiguous.push(physical);
    }
    if (physical) byBag.set(parcel.bagId, physical);
  }

  if (ambiguous.length) {
    ticketPhysical = {
      ticket, station: group.map(p => p.station).sort().join(","), state: "ambiguous",
      sights, candidates,
      reason: "number-only sweep cannot choose between same-number issuances; supplement shift/original-tag evidence",
    };
  } else {
    const first = [...byBag.values()].find(Boolean);
    if (first) ticketPhysical = { ...first, bagId: undefined, shift: undefined,
      candidates, sights };
  }
  return { byBag, ticketPhysical, ambiguous };
}

export function reconcileFloor(sweeps: readonly Tally[], parcels: readonly Parcel[], cutoff: number): FloorReconciliation {
  const byStation = new Map<string, Tally>();
  for (const sweep of sweeps.filter(row => row.seen <= cutoff).sort(recent)) {
    if (!byStation.has(sweep.station)) byStation.set(sweep.station, sweep);
  }
  const parcelsByTicket = new Map<string, Parcel[]>();
  for (const parcel of parcels) {
    const rows = parcelsByTicket.get(parcel.ticket) ?? [];
    rows.push(parcel);
    parcelsByTicket.set(parcel.ticket, rows);
  }
  const sightings = new Map<string, PhysicalSight[]>();
  for (const sweep of byStation.values()) {
    for (const found of sweep.found) {
      const positions = sightings.get(found.ticket) ?? [];
      positions.push({ ...found, station: sweep.station, shift: sweep.id, outlet: sweep.outlet, scanned: sweep.scanned });
      sightings.set(found.ticket, positions);
    }
  }
  const mismatches: Physical[] = [];
  const ambiguous: Physical[] = [];
  const known = new Map<string, Physical>();
  const byBag = new Map<string, Physical>();
  for (const [ticket, group] of [...parcelsByTicket].sort(([a], [b]) => sorted(a, b))) {
    const sights = sightings.get(ticket) ?? [];
    if (group.length === 1) {
      const parcel = group[0];
      const result = assessSingle(parcel, sights, byStation.get(parcel.station));
      if (!result) continue;
      known.set(ticket, result);
      byBag.set(parcel.bagId, result);
      if (result.state !== "matches") mismatches.push(result);
      continue;
    }
    const resolved = assessDuplicateTicket(ticket, group, sights, byStation);
    for (const [bagId, physical] of resolved.byBag) {
      byBag.set(bagId, physical);
      if (physical.state !== "matches") mismatches.push(physical);
    }
    if (resolved.ticketPhysical) {
      known.set(ticket, resolved.ticketPhysical);
      if (resolved.ticketPhysical.state === "ambiguous") ambiguous.push(resolved.ticketPhysical);
      else if (resolved.ticketPhysical.state !== "matches") mismatches.push(resolved.ticketPhysical);
    }
  }
  const foreign: FloorReconciliation["floor"]["foreign"] = [];
  for (const [ticket, list] of sightings) {
    const group = parcelsByTicket.get(ticket);
    if (!group) foreign.push({ ticket, state: "unknown", sights: list });
    else if (group.every(parcel => parcel.stage === "void")) foreign.push({ ticket, state: "void", sights: list });
  }
  return {
    known, byBag,
    floor: {
      active: [...byStation.values()].sort((a, b) => sorted(a.station, b.station)),
      mismatches: mismatches.sort((a, b) => sorted(a.ticket, b.ticket) || sorted(a.bagId ?? "", b.bagId ?? "")),
      foreign: foreign.sort((a, b) => sorted(a.ticket, b.ticket)),
      ambiguous: ambiguous.sort((a, b) => sorted(a.ticket, b.ticket)),
    },
  };
}

export type { BagIdentity };
