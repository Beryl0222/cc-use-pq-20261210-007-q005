import { sha } from "../custody/shape.js";

export const MARK = 30;
export const MAX_PAYLOAD = 32768;
export const MAX_STREAM = 48 * 1024 * 1024;
const HEADER = 74;
const UTF8 = new TextDecoder("utf8", { fatal: true, ignoreBOM: true });

export interface Citation {
  source: string;
  begin: number;
  end: number;
  hash: string;
}

export type Frame = {
  ok: true;
  data: unknown;
  citation: Citation;
} | {
  ok: false;
  source: string;
  begin: number;
  end: number;
  code: "noise" | "header" | "payload" | "digest" | "boundary" | "truncated";
};

type Fault = Extract<Frame, { ok: false }>;
type State = "seeking" | "header" | "payload" | "tail" | "discard";

export class Decoder {
  private state: State = "seeking";
  private readonly header = Buffer.alloc(HEADER);
  private readonly payload = Buffer.alloc(MAX_PAYLOAD);
  private size = 0;
  private used = 0;
  private expected = "";
  private byte = 0;
  private start = 0;
  private noise = 0;
  private done = false;

  constructor(private readonly source: string, private readonly output: (frame: Frame) => void) {}

  private problem(code: Fault["code"], end: number, begin=this.start) {
    this.output({ ok: false, source: this.source, begin, end, code });
  }

  private restart(offset: number) {
    if (this.state === "seeking" && this.noise < offset) this.problem("noise", offset, this.noise);
    if (this.state === "header" || this.state === "payload" || this.state === "tail") {
      this.problem("truncated", offset);
    }
    this.start = offset;
    this.state = "header";
    this.used = 0;
  }

  private readHeader(offset: number) {
    const parts = /^([0-9a-f]{8}) ([0-9a-f]{64})\n$/.exec(this.header.toString("latin1"));
    if (!parts) {
      this.problem("header", offset);
      this.state = "discard";
      return;
    }
    this.size = Number.parseInt(parts[1], 16);
    if (this.size < 2 || this.size > MAX_PAYLOAD) {
      this.problem("header", offset);
      this.state = "discard";
      return;
    }
    this.used = 0;
    this.expected = parts[2];
    this.state = "payload";
  }

  private close(offset: number) {
    const raw = this.payload.subarray(0, this.size);
    this.state = "seeking";
    this.noise = offset;
    const actual = sha(raw);
    if (actual !== this.expected) {
      this.problem("digest", offset);
      return;
    }
    let data: unknown;
    try {
      data = JSON.parse(UTF8.decode(raw));
    } catch {
      this.problem("payload", offset);
      return;
    }
    this.output({ ok: true, data, citation: {
      source: this.source, begin: this.start, end: offset, hash: actual,
    } });
  }

  push(part: Buffer) {
    if (this.done) throw new Error("decoder already finished");
    if (this.byte + part.length > MAX_STREAM) throw new Error("stream exceeds byte limit");
    for (const value of part) {
      const at = this.byte++;
      if (value === MARK) {
        this.restart(at);
      } else if (this.state === "header") {
        this.header[this.used++] = value;
        if (this.used === HEADER) this.readHeader(this.byte);
      } else if (this.state === "payload") {
        this.payload[this.used++] = value;
        if (this.used === this.size) this.state = "tail";
      } else if (this.state === "tail") {
        if (value === 10) this.close(this.byte);
        else {
          this.problem("boundary", this.byte);
          this.state = "discard";
        }
      }
    }
  }

  finish() {
    if (this.done) return;
    this.done = true;
    if (this.state === "seeking" && this.noise < this.byte) this.problem("noise", this.byte, this.noise);
    else if (this.state === "header" || this.state === "payload" || this.state === "tail") {
      this.problem("truncated", this.byte);
    }
  }
}

export function encode(value: unknown) {
  const payload = Buffer.from(JSON.stringify(value));
  if (payload.length < 2 || payload.length > MAX_PAYLOAD) throw new Error("frame length outside bounds");
  const width = payload.length.toString(16).padStart(8, "0");
  return Buffer.concat([Buffer.from([MARK]), Buffer.from(width + " " + sha(payload) + "\n"),
    payload, Buffer.from("\n")]);
}
