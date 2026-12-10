import { createHash } from "node:crypto";
import { identifier, quantity, shaText, sorted } from "../custody/shape.js";
import { inDirectory, regular, sourcesIn } from "../intake/files.js";
import { Decoder, MAX_PAYLOAD, MAX_STREAM, type Citation, type Frame } from "../intake/frame.js";
import { readReport, type Report } from "./archive.js";

function checked(origin: Citation) {
  const source = identifier(origin.source, "citation source");
  const begin = quantity(origin.begin, "citation start", 0, MAX_STREAM - 1);
  const end = quantity(origin.end, "citation end", begin + 1, Math.min(begin + MAX_PAYLOAD + 76, MAX_STREAM));
  const hash = shaText(origin.hash, "citation hash");
  return { source, begin, end, hash };
}

function claims(report: Report, ticket: string) {
  const decision = report.decisions.find(row => row.ticket === ticket);
  const actions = report.changes.filter(row => row.ticket === ticket);
  const receipts = report.receipts.filter(row => row.ticket === ticket);
  if (!decision && !actions.length && !receipts.length) throw new Error("ticket absent from issued report");
  const byFile = new Map<string, Map<string, Citation>>();
  for (const citation of [...(decision?.evidence ?? []), ...actions.map(row => row.citation),
    ...receipts.map(row => row.origin)]) {
    const row = checked(citation);
    const spans = byFile.get(row.source) ?? new Map();
    spans.set(row.begin + "/" + row.end + "/" + row.hash, row);
    byFile.set(row.source, spans);
  }
  return { decision: decision ?? null, actions, receipts, byFile };
}

async function spanRead(file: Awaited<ReturnType<typeof import("node:fs/promises").open>>, citation: Citation) {
  const range = Buffer.alloc(citation.end - citation.begin);
  let offset = 0;
  while (offset < range.length) {
    const piece = await file.read(range, offset, range.length - offset, citation.begin + offset);
    if (!piece.bytesRead) throw new Error("citation ended prematurely");
    offset += piece.bytesRead;
  }
  const records: Frame[] = [];
  const parser = new Decoder(citation.source, data => records.push(data));
  parser.push(range);
  parser.finish();
  const [row] = records;
  if (records.length !== 1 || !row.ok || row.citation.hash !== citation.hash || row.citation.end !== range.length) {
    throw new Error("citation does not match issued frame");
  }
  return { ...citation, data: row.data };
}

async function get(path: string, info: Report["sources"][number], spans: Citation[]) {
  return regular(path, MAX_STREAM, async (handle, size) => {
    if (size !== info.bytes) throw new Error("citation file length changed");
    const digest = createHash("sha256");
    for await (const bytes of handle.createReadStream({ autoClose: false })) digest.update(bytes as Buffer);
    if (digest.digest("hex") !== shaText(info.digest, "issued file digest")) throw new Error("citation file changed");
    const output = [];
    for (const citation of spans.sort((a, b) => a.begin - b.begin || a.end - b.end)) {
      if (citation.end > size) throw new Error("citation exceeds source");
      output.push(await spanRead(handle, citation));
    }
    return output;
  });
}

export async function trace(path: string, manifest: string, ticket: string) {
  const { checksum, report } = await readReport(path);
  const state = claims(report, ticket);
  const actual = await sourcesIn(manifest);
  const entries = new Map(report.sources.map(file => [file.label, file]));
  const frames = [];
  for (const label of [...state.byFile.keys()].sort(sorted)) {
    const info = entries.get(label);
    const input = actual.inventory.get(label);
    if (!info || !input) throw new Error("source absent from issued manifest");
    const file = await inDirectory(actual.directory, input.file);
    frames.push(...await get(file, info, [...state.byFile.get(label)!.values()]));
  }
  return { checksum, cutoff: report.cutoff, ticket, decision: state.decision, timeline: state.actions,
    receipts: state.receipts, frames };
}
