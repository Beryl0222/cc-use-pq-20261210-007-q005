import type { Parcel } from "../custody/ledger.js";
import type { Coach, Contract } from "../custody/schedule.js";
import type { Physical } from "./sweep.js";
import { sorted } from "../custody/shape.js";

interface Load {
  coach: Coach;
  parcels: Parcel[];
  mass: number;
}

export interface Offer {
  vehicle: string;
  reason: "loaded" | "too_early" | "closed" | "over_mass" | "full";
  currentMass: number;
  currentBags: number;
}

export interface Decision {
  ticket: string;
  /** Original-tag composite identity; equal to ticket only for display. */
  bagId: string;
  shift: string;
  originOutlet: string;
  serial: string;
  tagHash: string;
  group: string;
  at: string;
  destination: string;
  mass: number;
  currentStage: Parcel["stage"];
  outcome: "load" | "cabinet" | "overflow" | "removed";
  reason: string;
  offers: Offer[];
  vehicle?: string;
  cabinetSlot?: number;
  evidence: Parcel["history"];
}

function priority(a: Parcel, b: Parcel) {
  return a.begun - b.begun || sorted(a.ticket, b.ticket);
}

function sortedRuns(a: Coach, b: Coach) {
  return a.depart - b.depart || a.open - b.open || sorted(a.id, b.id);
}

function route(start: string, end: string) {
  return start + "/" + end;
}

class Garage {
  private readonly loads = new Map<string, Load[]>();

  constructor(contract: Contract, dayEnd: number) {
    for (const coach of [...contract.coaches.values()].sort(sortedRuns)) {
      if (coach.open > dayEnd) continue;
      const corridor = route(coach.from, coach.destination);
      const routes = this.loads.get(corridor) ?? [];
      routes.push({ coach, parcels: [], mass: 0 });
      this.loads.set(corridor, routes);
    }
  }

  suggestion(parcel: Parcel, cutoff: number) {
    const offers: Offer[] = [];
    for (const candidate of this.loads.get(route(parcel.station, parcel.destination)) ?? []) {
      const { coach, parcels, mass } = candidate;
      let reason: Offer["reason"];
      if (cutoff >= coach.depart) reason = "closed";
      else if (cutoff < coach.open) reason = "too_early";
      else if (parcels.length >= coach.maxBags) reason = "full";
      else if (mass + parcel.mass > coach.limit) reason = "over_mass";
      else reason = "loaded";
      offers.push({ vehicle: coach.id, reason, currentMass: mass, currentBags: parcels.length });
      if (reason === "loaded") {
        candidate.mass += parcel.mass;
        parcels.push(parcel);
        return { offers, vehicle: coach.id, reason: "confirmed and space available" };
      }
    }
    return { offers, reason: offers.length ? "no available vehicle" : "no eligible route" };
  }

  summary() {
    return [...this.loads.values()].flat().sort((a, b) => sorted(a.coach.id, b.coach.id)).map(row => ({
      vehicle: row.coach.id, from: row.coach.from, destination: row.coach.destination,
      depart: row.coach.depart, totalMass: row.mass, limit: row.coach.limit,
      freeBags: row.coach.maxBags - row.parcels.length, tickets: row.parcels.map(parcel => parcel.ticket),
      bags: row.parcels.map(parcel => ({ bagId: parcel.bagId, ticket: parcel.ticket,
        shift: parcel.shift, originOutlet: parcel.originOutlet, serial: parcel.serial })),
    }));
  }
}

interface CabinetInfo {
  slotLimit: number;
  occupied: string[];
  occupants: { slot: number; bagId: string; ticket: string; shift: string }[];
  outside: string[];
}

class Cabinets {
  private readonly cabinets = new Map<string, CabinetInfo>();

  constructor(contract: Contract) {
    for (const [station, rule] of contract.stations) {
      this.cabinets.set(station, { slotLimit: rule.slots, occupied: [], occupants: [], outside: [] });
    }
  }

  keep(parcel: Parcel) {
    const station = this.cabinets.get(parcel.station);
    if (!station) throw new Error("cannot place parcel at unknown station");
    if (station.occupied.length >= station.slotLimit) {
      station.outside.push(parcel.ticket);
      return { outcome: "overflow" as const };
    }
    const slot = station.occupied.length + 1;
    station.occupied.push(parcel.ticket);
    station.occupants.push({ slot, bagId: parcel.bagId, ticket: parcel.ticket, shift: parcel.shift });
    return { outcome: "cabinet" as const, cabinetSlot: slot };
  }

  summary() {
    return [...this.cabinets].sort(([a], [b]) => sorted(a, b)).map(([station, info]) => ({
      station, occupied: info.occupied, occupants: info.occupants, overflow: info.outside,
      remaining: info.slotLimit - info.occupied.length,
    }));
  }
}

export function dispatch(contract: Contract, parcels: readonly Parcel[], cutoff: number, end: number, floor = new Map<string, Physical>()) {
  const garage = new Garage(contract, end);
  const cabinets = new Cabinets(contract);
  const decisions: Decision[] = [];
  for (const parcel of parcels.slice().sort(priority)) {
    const core = {
      ticket: parcel.ticket, bagId: parcel.bagId, shift: parcel.shift,
      originOutlet: parcel.originOutlet, serial: parcel.serial, tagHash: parcel.tagHash,
      group: parcel.group, at: parcel.station, destination: parcel.destination,
      mass: parcel.mass, currentStage: parcel.stage, evidence: parcel.history,
    };
    if (parcel.stage === "void") {
      decisions.push({ ...core, outcome: "removed", offers: [], reason: "void credential" });
      continue;
    }
    if (parcel.stage !== "ready") {
      decisions.push({ ...core, ...cabinets.keep(parcel), offers: [], reason: "awaiting safe handover" });
      continue;
    }
    const checked = floor.get(parcel.bagId) ?? floor.get(parcel.ticket);
    if (checked && checked.state !== "matches") {
      decisions.push({ ...core, ...cabinets.keep(parcel), offers: [],
        reason: checked.state === "ambiguous"
          ? "floor evidence needs shift supplementation"
          : "floor discrepancy: " + checked.state });
      continue;
    }
    const proposal = garage.suggestion(parcel, cutoff);
    if (proposal.vehicle) {
      decisions.push({ ...core, ...proposal, outcome: "load" });
    } else {
      decisions.push({ ...core, ...proposal, ...cabinets.keep(parcel) });
    }
  }
  return { decisions, vehicles: garage.summary(), cabinets: cabinets.summary() };
}
