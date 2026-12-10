import type { Source } from "../intake/seals.js";
import type { Event } from "../intake/records.js";
import type { Contract } from "./schedule.js";
import { sorted } from "./shape.js";

export interface Encounter {
  origin: Event["citation"];
  outlet: string;
  shift: string;
  serial: string;
  ticket: string;
  tick: number;
  seen: number;
  state: "candidate" | "duplicate" | "disputed" | "unauthorized";
  reason?: string;
}

function allowed(contract: Contract, event: Event) {
  const outlet = contract.outlets.get(event.outlet);
  if (!outlet) return "unknown outlet";
  if (outlet.edition !== event.edition) return "outlet edition mismatch";
  if (!outlet.stations.includes(event.station)) return "station outside outlet";
  if (!outlet.actions.includes(event.kind)) return "outlet action not allowed";
  if ("destination" in event && (!contract.stations.has(event.destination) || event.destination === event.station)) {
    return "bad destination for station";
  }
  return "";
}

function encounter(event: Event): Encounter {
  return { origin: event.citation, outlet: event.outlet, shift: event.shift, serial: event.serial,
    ticket: event.ticket, tick: event.tick, seen: event.seen, state: "candidate" };
}

function order(a: Event, b: Event) {
  return a.tick - b.tick || a.seen - b.seen ||
    sorted(a.citation.source, b.citation.source) || a.citation.begin - b.citation.begin;
}

export function material(contract: Contract, sources: readonly Source[], cutoff: number) {
  const groups = new Map<string, { event: Event; observation: Encounter }[]>();
  const encounters: Encounter[] = [];
  for (const source of sources.slice().sort((a, b) => sorted(a.label, b.label))) {
    for (const book of source.books) {
      if (!book.accepted) continue;
      for (const event of book.frames) {
        if (event.seen > cutoff) continue;
        const observation = encounter(event);
        encounters.push(observation);
        const warning = allowed(contract, event);
        if (warning) {
          observation.state = "unauthorized";
          observation.reason = warning;
          continue;
        }
        const key = [event.outlet, event.shift, event.serial].join("/");
        const group = groups.get(key) ?? [];
        group.push({ event, observation });
        groups.set(key, group);
      }
    }
  }
  const events: Event[] = [];
  for (const rows of groups.values()) {
    if (rows.some(row => row.event.citation.hash !== rows[0].event.citation.hash)) {
      for (const row of rows) row.observation.state = "disputed";
      continue;
    }
    rows.sort((a, b) => order(a.event, b.event));
    events.push(rows[0].event);
    for (const row of rows.slice(1)) row.observation.state = "duplicate";
  }
  return { encounters, events: events.sort(order) };
}
