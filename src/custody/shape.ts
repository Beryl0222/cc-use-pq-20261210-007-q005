import { createHash } from "node:crypto";

export function fail(message: string): never {
  throw new Error(message);
}

export function dictionary(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(label + " must be an object");
  return value as Record<string, unknown>;
}

export function instructions(value: unknown, allowed: readonly string[], label: string) {
  const row = dictionary(value, label);
  for (const key of Object.keys(row)) {
    if (!allowed.includes(key)) fail(label + " has unknown field " + key);
  }
  return row;
}

export function quantity(value: unknown, name: string, minimum = 0, maximum = 1_000_000) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    fail(name + " outside bounds");
  }
  return value;
}

export function numericText(value: string, name: string, minimum = 0, maximum = 1_000_000) {
  if (!/^(0|[1-9][0-9]{0,8})$/.test(value)) fail(name + " must be a canonical integer");
  return quantity(Number(value), name, minimum, maximum);
}

export function identifier(value: unknown, name: string) {
  if (typeof value !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,47}$/.test(value)) fail("invalid " + name);
  return value;
}

export function message(value: unknown, name: string) {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > 480 || value.includes("\0")) {
    fail("invalid " + name);
  }
  return value.normalize("NFC");
}

export function list<T>(value: unknown, key: string, lower: number, upper: number, map: (item: unknown) => T) {
  if (!Array.isArray(value) || value.length < lower || value.length > upper) fail("invalid " + key + " count");
  return value.map(map);
}

export function table<T>(rows: readonly T[], key: (row: T) => string, label: string) {
  const out = new Map<string, T>();
  for (const row of rows) {
    const value = key(row);
    if (out.has(value)) fail("duplicate " + label + " " + value);
    out.set(value, row);
  }
  return out;
}

export function sorted(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sha(value: string | Uint8Array) {
  return createHash("sha256").update(value).digest("hex");
}

export function shaText(value: unknown, name: string) {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) fail("invalid " + name);
  return value;
}

export function canonical(value: unknown): string {
  if (value === undefined) fail("undefined in canonical document");
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  const rows = Object.entries(value).sort(([a], [b]) => sorted(a, b));
  return "{" + rows.map(([key, item]) => JSON.stringify(key) + ":" + canonical(item)).join(",") + "}";
}

export function signature(value: unknown) {
  return sha(canonical(value));
}
