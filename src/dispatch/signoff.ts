import { identifier, instructions, list, quantity, shaText, signature, sorted, table } from "../custody/shape.js";
import { readJSON, writeOnce } from "../intake/files.js";
import { readReport, type Report } from "./archive.js";

interface Scan {
  ticket: string;
  coach: string;
  minute: number;
  seal: string;
}

interface Handover {
  archive: string;
  issuer: string;
  scans: Scan[];
}

function scan(value: unknown): Scan {
  const row = instructions(value, ["ticket", "coach", "minute", "seal"], "driver receipt");
  return {
    ticket: identifier(row.ticket, "collected ticket"),
    coach: identifier(row.coach, "receipt coach"),
    minute: quantity(row.minute, "loaded minute"),
    seal: shaText(row.seal, "tag document hash"),
  };
}

function readHandover(raw: unknown): Handover {
  const row = instructions(raw, ["schema", "archive", "issuer", "scans"], "driver handover");
  if (row.schema !== "trip-driver/1") throw new Error("unsupported driver receipt version");
  return {
    archive: shaText(row.archive, "dispatch checksum"), issuer: identifier(row.issuer, "driver issuer"),
    scans: list(row.scans, "driver receipts", 0, 10000, scan),
  };
}

type Finding = "accepted" | "missing" | "wrong_vehicle" | "late" | "early" |
  "wrong_tag" | "unexpected" | "competing";

interface Activity {
  ticket: string;
  planned: string | null;
  state: Finding;
  receipts: Scan[];
}

interface Expected {
  ticket: string;
  planned: string;
  latest: number;
  tag: string;
}

function appointment(report: Report): Map<string, Expected> {
  const vehicles = table(report.vehicles, row => row.vehicle, "issued vehicle");
  return table(report.decisions.filter(row => row.outcome === "load").map(row => {
    const coach = row.vehicle ? vehicles.get(row.vehicle) : undefined;
    const last = row.evidence.at(-1);
    if (!coach || !last) throw new Error("issued load has incomplete evidence");
    return { ticket: row.ticket, planned: coach.vehicle, latest: coach.depart, tag: last.hash };
  }), row => row.ticket, "planned ticket");
}

function receiptOrder(a: Scan, b: Scan) {
  return a.minute - b.minute || sorted(a.coach, b.coach) || sorted(a.seal, b.seal);
}

function group(scans: Scan[]) {
  const grouped = new Map<string, Map<string, Scan>>();
  for (const row of scans) {
    const items = grouped.get(row.ticket) ?? new Map();
    items.set(signature(row), row);
    grouped.set(row.ticket, items);
  }
  return grouped;
}

function decide(row: Scan | undefined, expected: Expected,
  cutoff: number): Finding {
  if (!row) return "missing";
  if (row.coach !== expected.planned) return "wrong_vehicle";
  if (row.minute >= expected.latest) return "late";
  if (row.minute < cutoff) return "early";
  if (row.seal !== expected.tag) return "wrong_tag";
  return "accepted";
}

function decisions(report: Report, handover: Handover) {
  const expected = appointment(report);
  const sent = group(handover.scans);
  const observed: Activity[] = [];
  for (const ticket of [...new Set([...expected.keys(), ...sent.keys()])].sort(sorted)) {
    const wanted = expected.get(ticket);
    const receipts = [...(sent.get(ticket)?.values() ?? [])].sort(receiptOrder);
    let state: Finding;
    if (receipts.length > 1) state = "competing";
    else if (!wanted) state = "unexpected";
    else state = decide(receipts[0], wanted, report.cutoff);
    observed.push({ ticket, planned: wanted?.planned ?? null, state, receipts });
  }
  return observed;
}

function destinations(observed: Activity[], report: Report) {
  const result = new Map(report.vehicles.map(row => [row.vehicle, { vehicle: row.vehicle,
    accepted: [] as string[], unresolved: [] as string[] }]));
  for (const row of observed) {
    if (!row.planned) continue;
    const vehicle = result.get(row.planned);
    if (!vehicle) throw new Error("unknown vehicle in released plan");
    (row.state === "accepted" ? vehicle.accepted : vehicle.unresolved).push(row.ticket);
  }
  return [...result.values()].sort((a, b) => sorted(a.vehicle, b.vehicle));
}

export async function signoff(issued: string, receipts: string, output?: string) {
  const [envelope, raw] = await Promise.all([readReport(issued), readJSON(receipts)]);
  const handover = readHandover(raw);
  if (envelope.checksum !== handover.archive) throw new Error("driver receipts belong to another dispatch");
  const audit = decisions(envelope.report, handover);
  const totals: Record<Finding, number> = {
    accepted: 0, missing: 0, wrong_vehicle: 0, late: 0, early: 0, wrong_tag: 0, unexpected: 0, competing: 0,
  };
  for (const row of audit) totals[row.state]++;
  const record = {
    schema: "trip-driver-review/1",
    archive: envelope.checksum,
    source: signature({ ...handover, scans: handover.scans.slice().sort((a, b) =>
      sorted(a.ticket, b.ticket) || receiptOrder(a, b)) }),
    issuer: handover.issuer,
    totals,
    vehicles: destinations(audit, envelope.report),
    actions: audit,
  };
  const result = { checksum: signature(record), review: record };
  if (output) await writeOnce(output, result);
  return result;
}
