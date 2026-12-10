import { readIntake, readJSON, writeOnce } from "../intake/files.js";
import { ledger } from "../custody/ledger.js";
import { material } from "../custody/reconcile.js";
import { publicSettings, readContract } from "../custody/schedule.js";
import { identifier, instructions, quantity, shaText, signature, sorted, table } from "../custody/shape.js";
import { handover } from "./instructions.js";
import { readSweeps, reconcileFloor } from "./sweep.js";
import { dispatch } from "./manifest.js";

export interface TaskInput {
  rules: string;
  source: string;
  width: number;
  sweep?: string;
}

export async function collect(inputs: TaskInput, cutoff: number, end: number) {
  quantity(cutoff, "receipt cutoff");
  quantity(end, "planning horizon", cutoff);
  const [rules, streams, scans] = await Promise.all([readJSON(inputs.rules), readIntake(inputs.source, inputs.width),
    inputs.sweep ? readJSON(inputs.sweep) : undefined]);
  const contract = readContract(rules);
  streams.sort((a, b) => sorted(a.label, b.label));
  const arrivals = material(contract, streams, cutoff);
  const state = ledger(arrivals.events);
  const sweeps = scans === undefined ? [] : readSweeps(scans, contract);
  const { floor, known, byBag } = reconcileFloor(sweeps, state.parcels, cutoff);
  const floorByBag = byBag.size ? byBag : known;
  const load = dispatch(contract, state.parcels, cutoff, end, floorByBag);
  return {
    schema: "trip-dispatch/1" as const,
    exercise: contract.exercise,
    cutoff,
    end,
    settings: signature(publicSettings(contract)),
    sources: streams.map(file => ({
      label: file.label, bytes: file.bytes, digest: file.digest, issues: file.issues,
      books: file.books.map(book => ({
        ...(book.header ? { outlet: book.header.outlet, shift: book.header.shift, edition: book.header.edition } : {}),
        begin: book.start, end: book.end, digest: book.digest, accepted: book.accepted, issues: book.issues,
      })),
    })),
    receipts: arrivals.encounters,
    sweepDigest: signature(sweeps),
    floor,
    handover: handover(load.decisions, floorByBag),
    changes: state.decisions,
    ...load,
  };
}

export type Report = Awaited<ReturnType<typeof collect>>;

export async function issue(inputs: TaskInput, cutoff: number, end: number, path: string) {
  const report = await collect(inputs, cutoff, end);
  const result = { checksum: signature(report), report };
  await writeOnce(path, result);
  return result;
}

function checkReport(input: unknown) {
  const row = instructions(input, ["schema", "exercise", "cutoff", "end", "settings", "sources",
    "receipts", "changes", "decisions", "vehicles", "cabinets", "sweepDigest", "floor", "handover"], "issued report");
  if (row.schema !== "trip-dispatch/1") throw new Error("unknown issued report schema");
  identifier(row.exercise, "exercise");
  const cutoff = quantity(row.cutoff, "issued cutoff");
  quantity(row.end, "issued horizon", cutoff);
  shaText(row.settings, "issued settings");
  shaText(row.sweepDigest, "issued floor inventory");
  for (const name of ["sources", "receipts", "changes", "decisions", "vehicles", "cabinets"]) {
    if (!Array.isArray(row[name])) throw new Error("invalid issued collection " + name);
  }
  const report = row as unknown as Report;
  table(report.sources, entry => identifier(entry.label, "issued source"), "issued source");
  table(report.decisions, entry => entry.bagId || identifier(entry.ticket, "issued ticket"), "issued bag");
  return report;
}

export async function readReport(path: string) {
  const found = instructions(await readJSON(path, 64 * 1024 * 1024), ["checksum", "report"], "envelope");
  const checksum = shaText(found.checksum, "envelope checksum");
  if (checksum !== signature(found.report)) throw new Error("envelope checksum mismatch");
  return { checksum, report: checkReport(found.report) };
}

export async function verify(path: string, inputs: TaskInput) {
  const { report, checksum } = await readReport(path);
  const observed = await collect(inputs, report.cutoff, report.end);
  if (observed.settings !== report.settings) throw new Error("dispatch settings changed");
  if (observed.sweepDigest !== report.sweepDigest) throw new Error("floor inventory changed");
  if (signature(observed.sources) !== signature(report.sources)) throw new Error("dispatch sources changed");
  if (signature(observed) !== checksum) throw new Error("dispatch decisions changed");
  return { verified: true, checksum, cutoff: report.cutoff, tickets: report.decisions.length };
}
