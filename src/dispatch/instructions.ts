import type { Decision } from "./manifest.js";
import type { Physical } from "./sweep.js";
import { sorted } from "../custody/shape.js";

type Action = "escort" | "reweigh" | "locate" | "compare_tags" |
  "independent_check" | "repeat_count" | "restore_receipt" | "wait_vehicle" | "secure_overflow" |
  "supplement_evidence";
interface Assistance {
  ticket: string;
  bagId?: string;
  shift?: string;
  action: Action;
  station: string;
  note: string;
  urgency: number;
  derivedFrom: string[];
}

const sweepException: Record<Exclude<Physical["state"], "matches">, { action: Action; urgency: number; note: string }> = {
  absent: { action: "locate", urgency: 10, note: "ticket expected at station but absent from its latest tally" },
  elsewhere: { action: "escort", urgency: 20, note: "bag is separately recorded at a different station" },
  mass_differs: { action: "reweigh", urgency: 30, note: "compare actual mass and tag before handing to vehicle" },
  multiple: { action: "compare_tags", urgency: 10, note: "more than one physical bag claims the same ticket" },
  self_checked: { action: "independent_check", urgency: 40, note: "obtain confirmation from a different recovered desk" },
  scan_predates: { action: "repeat_count", urgency: 40, note: "latest tally predates the current custody action" },
  ambiguous: { action: "supplement_evidence", urgency: 25,
    note: "same label number was issued by multiple shifts; the number-only count cannot name the bag's issuing shift—obtain the shift and original tag basis instead of choosing by time" },
};

function advise(row: Decision, evidence: Physical | undefined): Assistance[] {
  if (row.outcome === "load" || row.outcome === "removed") return [];
  const urgent = row.outcome === "overflow";
  const common = { ticket: row.ticket, bagId: row.bagId, shift: row.shift, station: row.at };
  const todo: Assistance[] = [];
  if (urgent) {
    todo.push({ ...common, action: "secure_overflow", note: "ordinary cabinet space is exhausted", urgency: 5,
      derivedFrom: [row.reason] });
  }
  if (evidence && evidence.state !== "matches") {
    const issue = sweepException[evidence.state];
    todo.push({ ...common, ...issue,
      derivedFrom: [...new Set(evidence.sights.map(item => item.station))].sort(sorted) });
  }
  if (row.currentStage !== "ready") {
    todo.push({ ...common, action: "restore_receipt", urgency: 50,
      note: "obtain an authorized readiness action", derivedFrom: [row.currentStage] });
  } else if (!evidence || evidence.state === "matches") {
    todo.push({ ...common, action: "wait_vehicle", urgency: 60,
      note: "original route currently offered no compatible space",
      derivedFrom: row.offers.map(offer => offer.vehicle) });
  }
  return todo;
}

export function handover(rows: readonly Decision[], physical: Map<string, Physical>) {
  const items = rows.flatMap(row => advise(row, physical.get(row.bagId) ?? physical.get(row.ticket)))
    .sort((a, b) => a.urgency - b.urgency || sorted(a.station, b.station) || sorted(a.ticket, b.ticket) ||
      sorted(a.bagId ?? "", b.bagId ?? "") || sorted(a.action, b.action));
  const desks = new Map<string, { station: string; count: number; top: number }>();
  for (const step of items) {
    const desk = desks.get(step.station) ?? { station: step.station, count: 0, top: step.urgency };
    desk.count++;
    desks.set(step.station, desk);
  }
  return { tasks: items, desks: [...desks.values()].sort((a, b) => a.top - b.top || sorted(a.station, b.station)) };
}
