import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, open, realpath, unlink } from "node:fs/promises";
import { dirname, basename, relative, isAbsolute, resolve } from "node:path";
import { identifier, instructions, list, quantity, table } from "../custody/shape.js";
import { MAX_STREAM } from "./frame.js";
import { Receiver, type Source } from "./seals.js";

export interface Input {
  label: string;
  file: string;
}

function location(value: unknown) {
  if (typeof value !== "string" || isAbsolute(value) ||
    value.split(/[\\/]/).some(part => !part || part === "." || part === ".." || part.includes("\0"))) {
    throw new Error("manifest path must be relative");
  }
  return value;
}

export function inventory(value: unknown) {
  const root = instructions(value, ["sources"], "intake manifest");
  return table(list(root.sources, "sources", 1, 32, value => {
    const row = instructions(value, ["label", "file"], "source");
    return { label: identifier(row.label, "source label"), file: location(row.file) };
  }), row => row.label, "source label");
}

export async function inDirectory(directory: string, file: string) {
  const real = await realpath(resolve(directory, file));
  const local = relative(directory, real);
  if (!local || local === ".." || local.startsWith("../") || isAbsolute(local)) {
    throw new Error("source is outside manifest directory");
  }
  return real;
}

export async function regular<T>(file: string, limit: number,
  read: (handle: Awaited<ReturnType<typeof open>>, size: number) => Promise<T>) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(limit)) throw new Error("expected bounded regular file");
    const value = await read(handle, Number(before.size));
    const after = await handle.stat({ bigint: true });
    if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) {
      throw new Error("source changed during read");
    }
    return value;
  } finally {
    await handle.close();
  }
}

export async function readJSON(path: string, limit = 16 * 1024 * 1024) {
  return regular(path, limit, async (handle, size) => {
    const buffer = Buffer.alloc(size);
    for (let offset = 0; offset < size;) {
      const block = await handle.read(buffer, offset, size - offset, offset);
      if (!block.bytesRead) throw new Error("JSON ended prematurely");
      offset += block.bytesRead;
    }
    return JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(buffer)) as unknown;
  });
}

export async function sourcesIn(path: string) {
  return {
    directory: await realpath(dirname(path)),
    inventory: inventory(await readJSON(path, 128 * 1024)),
  };
}

export async function readIntake(path: string, width: number) {
  const chunk = quantity(width, "read width", 1, 1024 * 1024);
  const manifest = await sourcesIn(path);
  const sources: Source[] = [];
  let sum = 0;
  for (const row of manifest.inventory.values()) {
    const actual = await inDirectory(manifest.directory, row.file);
    sources.push(await regular(actual, MAX_STREAM, async (handle, size) => {
      sum += size;
      if (sum > 80 * 1024 * 1024) throw new Error("intake total size exceeds limit");
      const stream = new Receiver(row.label);
      for await (const bytes of handle.createReadStream({ autoClose: false, highWaterMark: chunk })) {
        stream.push(bytes as Buffer);
      }
      const result = stream.finish();
      if (result.bytes !== size) throw new Error("intake size changed");
      return result;
    }));
  }
  return sources;
}

export async function writeOnce(file: string, data: unknown) {
  const temporary = resolve(dirname(file), "." + basename(file) + "." + randomUUID());
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify(data, null, 2) + "\n");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await link(temporary, file);
  } finally {
    await unlink(temporary);
  }
}
