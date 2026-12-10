import { createHash } from "node:crypto";
import { Decoder, encode, MAX_STREAM, type Frame } from "./frame.js";
import { readEnd, readEvent, readHeader, type Event, type Header } from "./records.js";
import { sha } from "../custody/shape.js";

type Good = Extract<Frame, { ok: true }>;
export interface Issue {
  start: number;
  end: number;
  reason: string;
}

export interface Book {
  header?: Header;
  frames: Event[];
  issues: Issue[];
  start: number;
  end: number;
  accepted: boolean;
  digest: string;
}

export interface Source {
  label: string;
  books: Book[];
  issues: Issue[];
  bytes: number;
  digest: string;
}

class OpenBook {
  readonly start: number;
  private closeAt: number;
  private readonly issues: Issue[] = [];
  private readonly frameHashes = createHash("sha256");
  private readonly bookHashes = createHash("sha256");
  private readonly frames: Event[] = [];
  private readonly header?: Header;
  private total = 0;

  constructor(frame: Good) {
    const { begin, end, hash } = frame.citation;
    this.start = begin;
    this.closeAt = end;
    this.bookHashes.update(Buffer.from(hash, "hex"));
    try {
      this.header = readHeader(frame.data);
    } catch (error) {
      this.fault(begin, end, String((error as Error).message));
    }
  }

  fault(start: number, end: number, reason: string) {
    this.closeAt = end;
    if (this.issues.length < 40) this.issues.push({ start, end, reason });
  }

  append(frame: Good) {
    const { begin, end, hash } = frame.citation;
    this.closeAt = end;
    this.total++;
    if (this.total > 10000) {
      this.fault(begin, end, "too many actions");
      return;
    }
    const bytes = Buffer.from(hash, "hex");
    this.bookHashes.update(bytes);
    this.frameHashes.update(bytes);
    if (!this.header) return;
    try {
      const event = readEvent(frame.data, this.header, frame.citation);
      if (event.sequence !== this.total) throw new Error("wrong action sequence");
      const prior = this.frames.at(-1);
      if (prior && event.seen < prior.seen) throw new Error("receipt time went backward");
      this.frames.push(event);
    } catch (error) {
      this.fault(begin, end, String((error as Error).message));
    }
  }

  finish(frame?: Good): Book {
    if (!frame) this.fault(this.closeAt, this.closeAt, "stream has no close");
    else {
      const { begin, end, hash } = frame.citation;
      this.closeAt = end;
      this.bookHashes.update(Buffer.from(hash, "hex"));
      try {
        const close = readEnd(frame.data);
        if (close.count !== this.total) this.fault(begin, end, "wrong close count");
        if (close.digest !== this.frameHashes.digest("hex")) this.fault(begin, end, "wrong close digest");
      } catch (error) {
        this.fault(begin, end, String((error as Error).message));
      }
    }
    const accepted = this.issues.length === 0 && !!this.header;
    return { ...(this.header ? { header: this.header } : {}), frames: accepted ? this.frames : [],
      issues: this.issues, start: this.start, end: this.closeAt, accepted, digest: this.bookHashes.digest("hex") };
  }
}

export class Receiver {
  private current?: OpenBook;
  private readonly books: Book[] = [];
  private readonly issues: Issue[] = [];
  private readonly fileDigest = createHash("sha256");
  private readonly reader: Decoder;
  private bytes = 0;

  constructor(private readonly label: string) {
    this.reader = new Decoder(label, frame => this.receive(frame));
  }

  private close(frame?: Good) {
    if (!this.current) return;
    if (this.books.length >= 512) throw new Error("too many streams in a source");
    this.books.push(this.current.finish(frame));
    this.current = undefined;
  }

  private reject(start: number, end: number, reason: string) {
    if (this.current) this.current.fault(start, end, reason);
    else if (this.issues.length < 40) this.issues.push({ start, end, reason });
  }

  private receive(frame: Frame) {
    if (!frame.ok) {
      this.reject(frame.begin, frame.end, frame.code);
      return;
    }
    const kind = (frame.data as { kind?: unknown } | null)?.kind;
    if (kind === "header") {
      this.close();
      this.current = new OpenBook(frame);
    } else if (!this.current) {
      this.reject(frame.citation.begin, frame.citation.end, "action outside source book");
    } else if (kind === "end") {
      this.close(frame);
    } else {
      this.current.append(frame);
    }
  }

  push(input: Buffer) {
    this.reader.push(input);
    this.fileDigest.update(input);
    this.bytes += input.length;
  }

  finish(): Source {
    this.reader.finish();
    this.close();
    return { label: this.label, books: this.books, issues: this.issues,
      bytes: this.bytes, digest: this.fileDigest.digest("hex") };
  }
}

export function readSource(label: string, chunks: Iterable<Buffer>) {
  const reader = new Receiver(label);
  for (const bytes of chunks) reader.push(bytes);
  return reader.finish();
}

export function packBook(outlet: string, shift: string, edition: Header["edition"], actions: unknown[]) {
  if (actions.length > 10000) throw new Error("too many actions");
  const hashes = createHash("sha256");
  const opening = encode({ kind: "header", version: 1, outlet, shift, edition });
  const contents = actions.map(action => {
    const row = encode(action);
    hashes.update(Buffer.from(sha(row.subarray(75, -1)), "hex"));
    return row;
  });
  const ending = encode({ kind: "end", count: actions.length, digest: hashes.digest("hex") });
  const length = contents.reduce((count, row) => count + row.length, opening.length + ending.length);
  if (length > MAX_STREAM) throw new Error("source exceeds byte limit");
  return Buffer.concat([opening, ...contents, ending]);
}
