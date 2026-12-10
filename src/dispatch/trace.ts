import { createHash } from "node:crypto";
import { identifier, quantity, shaText, sorted } from "../custody/shape.js";
import { inDirectory, regular, sourcesIn } from "../intake/files.js";
import { Decoder, MAX_PAYLOAD, MAX_STREAM, type Citation, type Frame } from "../intake/frame.js";
import { readReport, type Report } from "./archive.js";
import type { Decision } from "./manifest.js";

export interface TraceSelector {
  shift?: string;
  outlet?: string;
  serial?: string;
  tag?: string;
  bagId?: string;
}

function checked(origin: Citation) {
  const source = identifier(origin.source, "citation source");
  const begin = quantity(origin.begin, "citation start", 0, MAX_STREAM - 1);
  const end = quantity(origin.end, "citation end", begin + 1, Math.min(begin + MAX_PAYLOAD + 76, MAX_STREAM));
  const hash = shaText(origin.hash, "citation hash");
  return { source, begin, end, hash };
}

function citationKey(citation: Citation) {
  return citation.source + "\u0000" + citation.begin + "\u0000" + citation.end;
}

function claims(report: Report, ticket: string) {
  const decision = report.decisions.find(row => row.ticket === ticket) ?? null;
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
  return { decision, actions, receipts, byFile };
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

type FetchedFrame = Citation & { data: unknown };

async function fetchFrames(report: Report, manifestPath: string,
  byFile: Map<string, Map<string, Citation>>): Promise<FetchedFrame[]> {
  const actual = await sourcesIn(manifestPath);
  const entries = new Map(report.sources.map(file => [file.label, file]));
  const frames: FetchedFrame[] = [];
  for (const label of [...byFile.keys()].sort(sorted)) {
    const info = entries.get(label);
    const input = actual.inventory.get(label);
    if (!info || !input) throw new Error("source absent from issued manifest");
    const file = await inDirectory(actual.directory, input.file);
    frames.push(...await get(file, info, [...byFile.get(label)!.values()]));
  }
  return frames;
}

function selectorMatches(identity: { bagId?: string; shift?: string; originOutlet?: string; serial?: string; tagHash?: string },
  selector: TraceSelector) {
  return (!selector.shift || identity.shift === selector.shift) &&
    (!selector.outlet || identity.originOutlet === selector.outlet) &&
    (!selector.serial || identity.serial === selector.serial) &&
    (!selector.tag || identity.tagHash === selector.tag) &&
    (!selector.bagId || identity.bagId === selector.bagId);
}

interface BagTrace {
  bagId: string;
  ticket: string;
  shift: string;
  outlet: string;
  serial: string;
  tagHash: string;
  decision: Decision | null;
  timeline: Report["changes"];
  receipts: Report["receipts"];
  frames: FetchedFrame[];
}

function groupBags(report: Report, ticket: string, frames: FetchedFrame[]): BagTrace[] {
  const decisions = report.decisions.filter(row => row.ticket === ticket);
  const actionRows = report.changes.filter(row => row.ticket === ticket);
  const receiptRows = report.receipts.filter(row => row.ticket === ticket);
  const bagIds = [...new Set([
    ...decisions.map(row => row.bagId || row.ticket),
    ...actionRows.map(row => row.bagId).filter((value): value is string => !!value),
  ])];
  return bagIds.map(bagId => {
    const decision = decisions.find(row => (row.bagId || row.ticket) === bagId) ?? null;
    const timeline = actionRows.filter(row => (row.bagId || (decision ? decision.bagId : undefined)) === bagId);
    const keys = new Set<string>();
    for (const citation of [...(decision?.evidence ?? []), ...timeline.map(row => row.citation)]) {
      keys.add(citationKey(citation));
    }
    const receipts = receiptRows.filter(row => keys.has(citationKey(row.origin)));
    const bagFrames = frames.filter(frame => keys.has(citationKey(frame)));
    const identity = decision ?? timeline[0];
    return {
      bagId, ticket,
      shift: decision?.shift ?? timeline[0]?.shift ?? "",
      outlet: decision?.originOutlet ?? "",
      serial: decision?.serial ?? "",
      tagHash: decision?.tagHash ?? "",
      decision, timeline, receipts, frames: bagFrames,
    };
  });
}

export async function trace(path: string, manifest: string, ticket: string,
  selector: TraceSelector = {}) {
  const { checksum, report } = await readReport(path);
  const state = claims(report, ticket);
  const frames = await fetchFrames(report, manifest, state.byFile);
  const bags = groupBags(report, ticket, frames);
  const hasSelector = Object.values(selector).some(value => !!value);
  const selected = hasSelector ? bags.filter(bag => selectorMatches(bag, selector)) : bags;
  if (hasSelector && selected.length === 0) {
    throw new Error("no bag for ticket " + ticket + " matches the supplied shift or original-tag basis");
  }
  const chosen = hasSelector ? selected : bags;
  return {
    checksum, cutoff: report.cutoff, ticket,
    ...(hasSelector ? { selector } : {}),
    decision: hasSelector && chosen.length === 1 ? chosen[0].decision : state.decision,
    timeline: hasSelector ? chosen.flatMap(bag => bag.timeline) : state.actions,
    receipts: hasSelector ? chosen.flatMap(bag => bag.receipts) : state.receipts,
    frames: hasSelector ? chosen.flatMap(bag => bag.frames) : frames,
    bags: chosen,
  };
}
