import { signature, sorted, table } from "../custody/shape.js";
import { readReport, type Report } from "./archive.js";
import type { Decision } from "./manifest.js";

function target(row?: Decision) {
  if (!row) return null;
  return {
    bagId: row.bagId || row.ticket, ticket: row.ticket, shift: row.shift ?? "",
    where: row.at, destination: row.destination,
    outcome: row.outcome, vehicle: row.vehicle ?? null, slot: row.cabinetSlot ?? null, stage: row.currentStage,
  };
}

function evidenceChange(a: Decision, b: Decision) {
  return signature(a.evidence) !== signature(b.evidence);
}

function bagKey(row: Decision) {
  return row.bagId || row.ticket;
}

function tickets(older: Report, later: Report) {
  const first = table(older.decisions, bagKey, "issued bag");
  const second = table(later.decisions, bagKey, "issued bag");
  const keys = [...new Set([...first.keys(), ...second.keys()])].sort(sorted);
  return keys.flatMap(key => {
    const before = first.get(key);
    const after = second.get(key);
    const old = target(before);
    const now = target(after);
    if (before && after && signature(old) === signature(now) && !evidenceChange(before, after)) return [];
    const reason = !before ? "appeared" : !after ? "removed" :
      signature(old) !== signature(now) ? "assignment" : "evidence";
    return [{ bagId: key, ticket: after?.ticket ?? before?.ticket ?? key,
      shift: after?.shift ?? before?.shift ?? "", reason, before: old, after: now }];
  });
}

function compareVehicles(older: Report, later: Report) {
  const first = table(older.vehicles, row => row.vehicle, "vehicle");
  const second = table(later.vehicles, row => row.vehicle, "vehicle");
  return [...new Set([...first.keys(), ...second.keys()])].sort(sorted).flatMap(vehicle => {
    const old = first.get(vehicle);
    const now = second.get(vehicle);
    if (signature(old ?? null) === signature(now ?? null)) return [];
    return [{ vehicle, before: old ?? null, after: now ?? null }];
  });
}

function compareExceptions(older: Report, later: Report) {
  const previous = new Set(older.receipts.filter(row => row.state !== "candidate").map(row => signature(row)));
  return later.receipts.filter(row => row.state !== "candidate" && !previous.has(signature(row)));
}

export async function compare(first: string, second: string) {
  const [old, current] = await Promise.all([readReport(first), readReport(second)]);
  if (old.report.exercise !== current.report.exercise) throw new Error("different exercises");
  if (old.report.cutoff > current.report.cutoff) throw new Error("reports are out of receipt order");
  return {
    before: { checksum: old.checksum, cutoff: old.report.cutoff },
    after: { checksum: current.checksum, cutoff: current.report.cutoff },
    settingsChanged: old.report.settings !== current.report.settings,
    changes: tickets(old.report, current.report),
    vehicles: compareVehicles(old.report, current.report),
    newMaterialIssues: compareExceptions(old.report, current.report),
  };
}
