import type { Citation } from "../intake/frame.js";
import type { Event } from "../intake/records.js";
import { compareBagIdentity, identityOf, type BagIdentity } from "./identity.js";
import { sorted } from "./shape.js";

export interface Parcel {
  ticket: string;
  /** Composite identity of the original tag document (outlet/shift/serial). */
  bagId: string;
  /** Issuing shift of the original paper tag (label numbering restarts here). */
  shift: string;
  originOutlet: string;
  serial: string;
  tagHash: string;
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
  /** Root bag this action was chained to; absent only when no tag exists. */
  bagId?: string;
  shift?: string;
}

type TagEvent = Extract<Event, { kind: "tag" }>;
type ChildEvent = Exclude<Event, { kind: "tag" }>;

function first(event: TagEvent, identity: BagIdentity): Parcel {
  return {
    ticket: event.ticket, bagId: identity.bagId, shift: identity.shift,
    originOutlet: identity.outlet, serial: identity.serial, tagHash: identity.tagHash,
    mass: event.mass, group: event.group,
    station: event.station, destination: event.destination, begun: event.tick,
    changed: event.tick, witnessed: event.seen,
    stage: event.edition === "manual" ? "manual" : "accepted",
    last: event.citation, lastOutlet: event.outlet, history: [event.citation],
  };
}

function finish(parcel: Parcel, event: ChildEvent): Parcel | string {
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

function report(event: Event, outcome: Outcome["outcome"], detail: string,
  identity?: BagIdentity): Outcome {
  return { ticket: event.ticket, action: event.kind, at: event.tick, citation: event.citation,
    outcome, detail, ...(identity ? { bagId: identity.bagId, shift: identity.shift } : {}) };
}

function eventOrder(a: Event, b: Event) {
  return a.tick - b.tick || a.seen - b.seen ||
    sorted(a.citation.source, b.citation.source) || a.citation.begin - b.citation.begin;
}

interface RootResolution {
  parcel: Parcel;
  decisions: Outcome[];
  touched: Set<ChildEvent>;
}

/**
 * Walk the exact `previous`-hash chain starting at one original tag. The
 * chain (not the bare printed number) is the authority for which physical
 * bag an action belongs to, so repeated label numbers in later shifts never
 * merge two boxes.
 */
function resolveRoot(tag: TagEvent, ordered: Event[], claimed: ReadonlySet<ChildEvent> = new Set()): RootResolution {
  const identity = identityOf(tag);
  let parcel = first(tag, identity);
  const decisions: Outcome[] = [report(tag, "accepted", parcel.stage, identity)];
  const children = new Map<string, ChildEvent[]>();
  for (const event of ordered) {
    if (event.kind === "tag") continue;
    const rows = children.get(event.previous) ?? [];
    rows.push(event);
    children.set(event.previous, rows);
  }
  const visited = new Set<ChildEvent>();
  const touched = new Set<ChildEvent>();
  while (true) {
    const rows = (children.get(parcel.last.hash) ?? []).filter(row => !claimed.has(row));
    if (!rows.length || rows.every(row => visited.has(row))) break;
    const viable: { event: ChildEvent; updated: Parcel }[] = [];
    for (const event of rows) {
      if (visited.has(event)) continue;
      visited.add(event);
      touched.add(event);
      const updated = finish(parcel, event);
      if (typeof updated === "string") decisions.push(report(event, "refused", updated, identity));
      else viable.push({ event, updated });
    }
    if (viable.length !== 1) {
      for (const item of viable) {
        decisions.push(report(item.event, "unresolved", "competing successors", identity));
      }
      if (viable.length) parcel = { ...parcel, stage: "held" };
      break;
    }
    const chosen = viable[0];
    parcel = chosen.updated;
    parcel.history.push(chosen.event.citation);
    decisions.push(report(chosen.event, "accepted", parcel.stage, identity));
  }
  return { parcel, decisions, touched };
}

function interpretGroup(group: Event[]) {
  const events = group.slice().sort(eventOrder);
  const tags = events.filter((event): event is TagEvent => event.kind === "tag");
  if (tags.length === 0) {
    // No usable original tag document: never guess a bag from the number.
    return { parcels: [] as Parcel[], decisions: events.map(event =>
      report(event, "unresolved", "original tag absent")) };
  }
  if (tags.length === 1) {
    const root = resolveRoot(tags[0], events);
    const decisions = [...root.decisions];
    for (const event of events) {
      if (event.kind !== "tag" && !root.touched.has(event)) {
        decisions.push(report(event, "unresolved", "no accepted predecessor", identityOf(tags[0])));
      }
    }
    return { parcels: [root.parcel], decisions };
  }
  // The same printed number was issued by distinct shifts (or documents):
  // resolve every original tag as its own box and keep each chain separate.
  const parcels: Parcel[] = [];
  const decisions: Outcome[] = [];
  const claimed = new Set<ChildEvent>();
  for (const tag of tags) {
    const root = resolveRoot(tag, events, claimed);
    for (const event of root.touched) claimed.add(event);
    parcels.push(root.parcel);
    decisions.push(...root.decisions);
  }
  for (const event of events) {
    if (event.kind !== "tag" && !claimed.has(event)) {
      decisions.push(report(event, "unresolved", "no accepted predecessor"));
    }
  }
  parcels.sort((a, b) => compareBagIdentity(a, b));
  return { parcels, decisions };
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
    const result = interpretGroup(groups.get(ticket)!);
    parcels.push(...result.parcels);
    decisions.push(...result.decisions);
  }
  return { parcels, decisions };
}
