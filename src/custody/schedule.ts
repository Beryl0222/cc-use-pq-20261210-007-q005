import { ACTIONS, type ActionName, type Header } from "../intake/records.js";
import { identifier, instructions, list, quantity, sorted, table } from "./shape.js";

export interface Outlet {
  id: string;
  edition: Header["edition"];
  stations: string[];
  actions: ActionName[];
}

export interface Station {
  id: string;
  slots: number;
}

export interface Coach {
  id: string;
  from: string;
  destination: string;
  open: number;
  depart: number;
  limit: number;
  maxBags: number;
}

export interface Contract {
  exercise: string;
  stations: Map<string, Station>;
  outlets: Map<string, Outlet>;
  coaches: Map<string, Coach>;
}

function station(input: unknown): Station {
  const row = instructions(input, ["id", "slots"], "station");
  return { id: identifier(row.id, "station id"), slots: quantity(row.slots, "cabinet slots", 0, 10000) };
}

function outlet(input: unknown, stations: Set<string>): Outlet {
  const row = instructions(input, ["id", "edition", "stations", "actions"], "outlet");
  if (row.edition !== "manual" && row.edition !== "recovered") throw new Error("invalid outlet edition");
  const locations = list(row.stations, "work stations", 1, 50, value => identifier(value, "authorized station"));
  table(locations, key => key, "authorized station");
  if (locations.some(place => !stations.has(place))) throw new Error("outlet has unknown station");
  const actions = list(row.actions, "actions", 1, ACTIONS.length, value => {
    if (typeof value !== "string" || !ACTIONS.includes(value as ActionName)) throw new Error("invalid authorized action");
    return value as ActionName;
  });
  table(actions, key => key, "authorized action");
  if (row.edition === "manual" && actions.some(kind => kind === "ready" || kind === "accept")) {
    throw new Error("manual outlet cannot authenticate recovery");
  }
  return { id: identifier(row.id, "outlet id"), edition: row.edition,
    stations: locations.sort(sorted), actions: actions.sort(sorted) };
}

function coach(input: unknown, stations: Set<string>): Coach {
  const row = instructions(input, ["id", "from", "destination", "open", "depart", "limit", "maxBags"], "coach");
  const from = identifier(row.from, "coach origin");
  const destination = identifier(row.destination, "coach destination");
  if (!stations.has(from) || !stations.has(destination) || from === destination) {
    throw new Error("invalid coach route");
  }
  const open = quantity(row.open, "loading open", 0, 999999);
  return { id: identifier(row.id, "coach id"), from, destination, open,
    depart: quantity(row.depart, "departure", open + 1),
    limit: quantity(row.limit, "vehicle mass limit", 1, 500000),
    maxBags: quantity(row.maxBags, "vehicle bag count", 1, 10000) };
}

export function readContract(input: unknown): Contract {
  const row = instructions(input, ["exercise", "stations", "outlets", "coaches"], "contract");
  const stations = table(list(row.stations, "stations", 2, 50, station), row => row.id, "station id");
  const valid = new Set(stations.keys());
  const outlets = table(list(row.outlets, "outlets", 1, 100, x => outlet(x, valid)), row => row.id, "outlet id");
  const coaches = table(list(row.coaches, "coaches", 0, 500, x => coach(x, valid)), row => row.id, "coach id");
  return { exercise: identifier(row.exercise, "exercise"), stations, outlets, coaches };
}

export function publicSettings(contract: Contract) {
  const values = <T extends { id: string }>(value: Map<string, T>) =>
    [...value.values()].sort((a, b) => sorted(a.id, b.id));
  return { exercise: contract.exercise, stations: values(contract.stations),
    outlets: values(contract.outlets), coaches: values(contract.coaches) };
}
