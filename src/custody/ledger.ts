import type { Citation } from "../intake/frame.js";
import type { Event } from "../intake/records.js";
import { sorted } from "./shape.js";

export interface Parcel {
  ticket: string;
  mass: number;
  group: string;
  station: string;
  destination: string;
  begun: number;
  changed: number;
  witnessed: number;
  stage: "manual" | "accepted" | "ready" | "held" | "void";
  last: Citation;
  lastOutlet: string;
  history: Citation[];
}

interface Outcome {
  ticket: string;
  action: string;
  at: number;
  citation: Citation;
  outcome: "accepted" | "refused" | "unresolved";
  detail: string;
}

function first(event: Extract<Event, { kind: "tag" }>): Parcel {
  return {
    ticket: event.ticket, mass: event.mass, group: event.group,
    station: event.station, destination: event.destination, begun: event.tick,
    changed: event.tick, witnessed: event.seen,
    stage: event.edition === "manual" ? "manual" : "accepted",
    last: event.citation, lastOutlet: event.outlet, history: [event.citation],
  };
}

function finish(parcel: Parcel, event: Exclude<Event, { kind: "tag" }>): Parcel | string {
  if (parcel.station !== event.station) return "action at different station";
  if (parcel.stage === "void") return "ticket already void";
  if (event.tick < parcel.changed || event.seen < parcel.witnessed) return "predecessor arrived after action";
  let stage: Parcel["stage"] = parcel.stage;
  let destination = parcel.destination;
  if (event.kind === "accept") {
    if (event.edition !== "recovered" || !["manual", "held"].includes(parcel.stage)) {
      return "recovery acceptance requires a manual or held ticket";
    }
    stage = "accepted";
  } else if (event.kind === "ready") {
    if (event.edition !== "recovered" || parcel.stage !== "accepted") {
      return "ready requires prior recovery acceptance";
    }
    stage = "ready";
  } else if (event.kind === "redirect") {
    if (parcel.stage === "manual") return "unverified manual ticket cannot redirect";
    destination = event.destination;
    stage = "held";
  } else if (event.kind === "hold") {
    stage = "held";
  } else {
    stage = "void";
  }
  return { ...parcel, stage, destination, changed: event.tick,
    witnessed: event.seen, last: event.citation, lastOutlet: event.outlet };
}

function report(event: Event, outcome: Outcome["outcome"], detail: string): Outcome {
  return { ticket: event.ticket, action: event.kind, at: event.tick, citation: event.citation,
    outcome, detail };
}

function eventOrder(a: Event, b: Event) {
  return a.tick - b.tick || a.seen - b.seen ||
    sorted(a.citation.source, b.citation.source) || a.citation.begin - b.citation.begin;
}

function interpret(batch: Event[]) {
  const events = batch.slice().sort(eventOrder);
  const decisions: Outcome[] = [];
  const tags = events.filter((event): event is Extract<Event, { kind: "tag" }> => event.kind === "tag");
  if (tags.length !== 1) {
    for (const event of events) {
      decisions.push(report(event, "unresolved", tags.length ? "multiple tags identify this ticket" : "original tag absent"));
    }
    return { decisions };
  }
  let parcel = first(tags[0]);
  decisions.push(report(tags[0], "accepted", parcel.stage));
  const children = new Map<string, Exclude<Event, { kind: "tag" }>[]>();
  for (const event of events) {
    if (event.kind === "tag") continue;
    const rows = children.get(event.previous) ?? [];
    rows.push(event);
    children.set(event.previous, rows);
  }
  const visited = new Set<Event>();
  while (true) {
    const rows = children.get(parcel.last.hash) ?? [];
    if (!rows.length || rows.every(row => visited.has(row))) break;
    const viable: { event: Exclude<Event, { kind: "tag" }>; updated: Parcel }[] = [];
    for (const event of rows) {
      if (visited.has(event)) continue;
      visited.add(event);
      const updated = finish(parcel, event);
      if (typeof updated === "string") decisions.push(report(event, "refused", updated));
      else viable.push({ event, updated });
    }
    if (viable.length !== 1) {
      for (const item of viable) decisions.push(report(item.event, "unresolved", "competing successors"));
      if (viable.length) parcel = { ...parcel, stage: "held" };
      break;
    }
    const chosen = viable[0];
    parcel = chosen.updated;
    parcel.history.push(chosen.event.citation);
    decisions.push(report(chosen.event, "accepted", parcel.stage));
  }
  for (const event of events) {
    if (event.kind !== "tag" && !visited.has(event)) {
      decisions.push(report(event, "unresolved", "no accepted predecessor"));
    }
  }
  return { parcel, decisions };
}

export function ledger(events: Event[]) {
  const groups = new Map<string, Event[]>();
  for (const event of events) {
    const rows = groups.get(event.ticket) ?? [];
    rows.push(event);
    groups.set(event.ticket, rows);
  }
  const parcels: Parcel[] = [];
  const decisions: Outcome[] = [];
  for (const ticket of [...groups.keys()].sort(sorted)) {
    const result = interpret(groups.get(ticket)!);
    if (result.parcel) parcels.push(result.parcel);
    decisions.push(...result.decisions);
  }
  return { parcels, decisions };
}
