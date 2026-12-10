import { identifier, instructions, message, quantity, shaText } from "../custody/shape.js";
import type { Citation } from "./frame.js";

export interface Header {
  kind: "header";
  outlet: string;
  shift: string;
  edition: "manual" | "recovered";
}

export type ActionName = "tag" | "accept" | "redirect" | "void" | "ready" | "hold";
export const ACTIONS: readonly ActionName[] = ["tag", "accept", "redirect", "void", "ready", "hold"];

interface Base {
  kind: ActionName;
  serial: string;
  sequence: number;
  seen: number;
  tick: number;
  ticket: string;
  note: string;
  citation: Citation;
  outlet: string;
  shift: string;
  edition: Header["edition"];
}

export type Event =
  | (Base & { kind: "tag"; station: string; destination: string; mass: number; group: string })
  | (Base & { kind: "accept"; station: string; previous: string })
  | (Base & { kind: "redirect"; station: string; destination: string; previous: string })
  | (Base & { kind: "void" | "ready" | "hold"; station: string; previous: string });

export interface End {
  kind: "end";
  count: number;
  digest: string;
}

export function readHeader(value: unknown): Header {
  const row = instructions(value, ["kind", "version", "outlet", "shift", "edition"], "stream header");
  if (row.kind !== "header" || row.version !== 1) throw new Error("unknown shift header");
  if (row.edition !== "manual" && row.edition !== "recovered") throw new Error("unknown desk edition");
  return { kind: "header", outlet: identifier(row.outlet, "outlet"),
    shift: identifier(row.shift, "shift"), edition: row.edition };
}

export function readEnd(value: unknown): End {
  const row = instructions(value, ["kind", "count", "digest"], "stream close");
  if (row.kind !== "end") throw new Error("expected stream close");
  return { kind: "end", count: quantity(row.count, "closed count", 0, 10000),
    digest: shaText(row.digest, "closed digest") };
}

const common = ["kind", "serial", "sequence", "seen", "tick", "ticket", "station", "note"];
const change = [...common, "previous"];
const expected: Record<ActionName, string[]> = {
  tag: [...common, "destination", "mass", "group"],
  accept: change,
  redirect: [...change, "destination"],
  void: change,
  ready: change,
  hold: change,
};

export function readEvent(value: unknown, header: Header, citation: Citation): Event {
  const raw = value as { kind?: unknown } | null;
  const what = raw?.kind;
  if (typeof what !== "string" || !Object.hasOwn(expected, what)) throw new Error("unknown action");
  const kind = what as ActionName;
  const row = instructions(value, expected[kind], "bag action");
  const seen = quantity(row.seen, "receipt time");
  const base = {
    kind,
    serial: identifier(row.serial, "serial"),
    sequence: quantity(row.sequence, "sequence", 1, 10000),
    seen,
    tick: quantity(row.tick, "operation time", 0, seen),
    ticket: identifier(row.ticket, "ticket"),
    station: identifier(row.station, "station"),
    note: message(row.note, "note"),
    citation,
    outlet: header.outlet,
    shift: header.shift,
    edition: header.edition,
  };
  if (kind === "tag") {
    return { ...base, kind, destination: identifier(row.destination, "destination"),
      mass: quantity(row.mass, "mass", 1, 50000), group: identifier(row.group, "group") };
  }
  const previous = shaText(row.previous, "previous document");
  if (kind === "redirect") {
    return { ...base, kind, previous, destination: identifier(row.destination, "destination") };
  }
  return { ...base, kind, previous };
}
