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
  "wrong_tag" | "unexpected" | "competing" | "ambiguous";

interface Activity {
  ticket: string;
  bagId?: string;
  shift?: string;
  planned: string | null;
  state: Finding;
  receipts: Scan[];
}

interface Expected {
  bagId: string;
  ticket: string;
  shift: string;
  planned: string;
  latest: number;
  tag: string;
  seals: Set<string>;
}

function appointment(report: Report) {
  const vehicles = table(report.vehicles, row => row.vehicle, "issued vehicle");
  const loads = report.decisions.filter(row => row.outcome === "load");
  const byBag = new Map<string, Expected>();
  const byTicket = new Map<string, Expected[]>();
  for (const row of loads) {
    const coach = row.vehicle ? vehicles.get(row.vehicle) : undefined;
    const last = row.evidence.at(-1);
    if (!coach || !last) throw new Error("issued load has incomplete evidence");
    const expected: Expected = {
      bagId: row.bagId || row.ticket, ticket: row.ticket, shift: row.shift ?? "",
      planned: coach.vehicle, latest: coach.depart, tag: last.hash,
      seals: new Set(row.evidence.map(citation => citation.hash)),
    };
    byBag.set(expected.bagId, expected);
    const rowsForTicket = byTicket.get(expected.ticket) ?? [];
    rowsForTicket.push(expected);
    byTicket.set(expected.ticket, rowsForTicket);
  }
  return { byBag, byTicket };
}

function receiptOrder(a: Scan, b: Scan) {
  return a.minute - b.minute || sorted(a.coach, b.coach) || sorted(a.seal, b.seal);
}

function uniqueScans(scans: Scan[]) {
  const merged = new Map<string, Scan>();
  for (const row of scans) {
    const key = signature(row);
    if (!merged.has(key)) merged.set(key, row);
  }
  return [...merged.values()].sort(receiptOrder);
}

function decide(row: Scan | undefined, expected: Expected, cutoff: number): Finding {
  if (!row) return "missing";
  if (row.coach !== expected.planned) return "wrong_vehicle";
  if (row.minute >= expected.latest) return "late";
  if (row.minute < cutoff) return "early";
  if (row.seal !== expected.tag) return "wrong_tag";
  return "accepted";
}

function activitiesFor(report: Report, handover: Handover): Activity[] {
  const { byTicket } = appointment(report);
  const scansByTicket = new Map<string, Scan[]>();
  for (const scan of uniqueScans(handover.scans)) {
    const rows = scansByTicket.get(scan.ticket) ?? [];
    rows.push(scan);
    scansByTicket.set(scan.ticket, rows);
  }
  const activities: Activity[] = [];
  const tickets = new Set([...byTicket.keys(), ...scansByTicket.keys()]);
  for (const ticket of [...tickets].sort(sorted)) {
    const wanted = (byTicket.get(ticket) ?? []).sort((a, b) => sorted(a.bagId, b.bagId));
    const receipts = scansByTicket.get(ticket) ?? [];
    if (wanted.length === 0) {
      activities.push({ ticket, planned: null, state: "unexpected", receipts });
      continue;
    }
    if (wanted.length === 1) {
      const expected = wanted[0];
      let state: Finding;
      if (receipts.length > 1) state = "competing";
      else state = decide(receipts[0], expected, report.cutoff);
      activities.push({ ticket, bagId: expected.bagId, shift: expected.shift || undefined,
        planned: expected.planned, state, receipts });
      continue;
    }
    // Repeated label numbers across issuing shifts: use the exact seal basis
    // first, then the assigned vehicle; never merge two boxes by the number.
    const owned = new Map<string, Scan[]>();
    const unattributed: Scan[] = [];
    for (const scan of receipts) {
      const sealed = wanted.filter(expected => expected.seals.has(scan.seal));
      if (sealed.length === 1) {
        const rows = owned.get(sealed[0].bagId) ?? [];
        rows.push(scan);
        owned.set(sealed[0].bagId, rows);
        continue;
      }
      const coached = wanted.filter(expected => expected.planned === scan.coach);
      if (sealed.length === 0 && coached.length === 1) {
        const rows = owned.get(coached[0].bagId) ?? [];
        rows.push(scan);
        owned.set(coached[0].bagId, rows);
        continue;
      }
      unattributed.push(scan);
    }
    for (const expected of wanted) {
      const mine = (owned.get(expected.bagId) ?? []).sort(receiptOrder);
      const state: Finding = mine.length > 1 ? "competing"
        : mine.length === 0 ? "missing" : decide(mine[0], expected, report.cutoff);
      activities.push({ ticket, bagId: expected.bagId, shift: expected.shift || undefined,
        planned: expected.planned, state, receipts: mine });
    }
    if (unattributed.length) {
      activities.push({ ticket, planned: null, state: "ambiguous", receipts: unattributed });
    }
  }
  return activities.sort((a, b) => sorted(a.ticket, b.ticket) || sorted(a.bagId ?? "", b.bagId ?? ""));
}

function destinations(observed: Activity[], report: Report) {
  const result = new Map(report.vehicles.map(row => [row.vehicle, { vehicle: row.vehicle,
    accepted: [] as string[], unresolved: [] as string[],
    acceptedBags: [] as { ticket: string; bagId?: string; shift?: string }[],
    unresolvedBags: [] as { ticket: string; bagId?: string; shift?: string }[] }]));
  for (const row of observed) {
    if (!row.planned) continue;
    const vehicle = result.get(row.planned);
    if (!vehicle) throw new Error("unknown vehicle in released plan");
    const identity = { ticket: row.ticket, bagId: row.bagId, shift: row.shift };
    if (row.state === "accepted") {
      vehicle.accepted.push(row.ticket);
      vehicle.acceptedBags.push(identity);
    } else {
      vehicle.unresolved.push(row.ticket);
      vehicle.unresolvedBags.push(identity);
    }
  }
  return [...result.values()].sort((a, b) => sorted(a.vehicle, b.vehicle));
}

export async function signoff(issued: string, receipts: string, output?: string) {
  const [envelope, raw] = await Promise.all([readReport(issued), readJSON(receipts)]);
  const handover = readHandover(raw);
  if (envelope.checksum !== handover.archive) throw new Error("driver receipts belong to another dispatch");
  const audit = activitiesFor(envelope.report, handover);
  const totals: Record<Finding, number> = {
    accepted: 0, missing: 0, wrong_vehicle: 0, late: 0, early: 0, wrong_tag: 0,
    unexpected: 0, competing: 0, ambiguous: 0,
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
