import assert from "node:assert/strict";
import { test } from "node:test";
import { symlink, writeFile } from "node:fs/promises";
import { Decoder, encode, MARK, MAX_PAYLOAD, type Frame } from "../src/intake/frame.js";
import { readIntake, readJSON, inventory, writeOnce } from "../src/intake/files.js";
import { packBook, readSource } from "../src/intake/seals.js";
import { sha } from "../src/custody/shape.js";
import { alpha, beta, fixture, paper, terminal } from "./fixtures.js";

function decode(...parts: Buffer[]) {
  const result: Frame[] = [];
  const reader = new Decoder("Raw", frame => result.push(frame));
  for (const chunk of parts) reader.push(chunk);
  reader.finish();
  return result;
}

test("all positions split existing UTF-8 and digest fields without changing data or byte citation", () => {
  const body = encode(alpha);
  const [row] = decode(body);
  assert.ok(row.ok);
  assert.deepEqual(row.data, alpha);
  assert.equal(row.citation.begin, 0);
  assert.equal(row.citation.end, body.length);
  assert.equal(row.citation.hash, sha(body.subarray(75, -1)));
  for (let i = 0; i <= body.length; i++) {
    assert.deepEqual(decode(body.subarray(0, i), Buffer.alloc(0), body.subarray(i)), [row]);
  }
  const source = readSource("Paper", [paper]);
  const oneAtATime = Array.from(paper, value => Buffer.from([value]));
  assert.deepEqual(readSource("Paper", oneAtATime), source);
  const book = source.books[0];
  assert.equal(book.accepted, true);
  assert.equal(book.frames[0].note, alpha.note);
  assert.equal(book.frames[1].sequence, 2);
});

test("recognized faults resynchronize without treating JSON backslash escapes as delimiters", () => {
  const valid = encode({ show: "before" + String.fromCodePoint(MARK) + "after" });
  assert.equal(valid.subarray(1).includes(MARK), false);
  const changed = Buffer.from(valid);
  changed[76] = changed[76] === 32 ? 33 : 32;
  const badBoundary = Buffer.from(valid);
  badBoundary[badBoundary.length - 1] = 32;
  const noise = Buffer.from("noise\n");
  const header = Buffer.from(valid);
  header[1] = 255;
  const data = Buffer.from([0xff, 0x61]);
  const failedUtf8 = Buffer.concat([Buffer.from([MARK]), Buffer.from("00000002 " + sha(data) + "\n"),
    data, Buffer.from("\n")]);
  const rows = decode(noise, changed, header, badBoundary, failedUtf8, valid.subarray(0, -1), valid);
  assert.deepEqual(rows.map(row => row.ok ? "ok" : row.code),
    ["noise", "digest", "header", "boundary", "payload", "truncated", "ok"]);
  assert.ok(rows[6].ok && rows[6].citation.begin > 0);
  assert.equal(rows[6].citation.end, [noise, changed, header, badBoundary, failedUtf8,
    valid.subarray(0, -1), valid].reduce((total, bytes) => total + bytes.length, 0));
});

test("EOF outputs one truncated frame and reserved physical marker immediately opens a new frame", () => {
  const prefix = encode(alpha).subarray(0, 77);
  const rows: Frame[] = [];
  const decoder = new Decoder("Device", frame => rows.push(frame));
  decoder.push(prefix);
  decoder.finish();
  decoder.finish();
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], { ok: false, source: "Device", begin: 0, end: prefix.length, code: "truncated" });
  assert.throws(() => decoder.push(encode(alpha)), /finished/);
  const overlap = decode(prefix, encode(alpha));
  assert.deepEqual(overlap.map(row => row.ok ? "ok" : row.code), ["truncated", "ok"]);
  assert.ok(overlap[1].ok && overlap[1].citation.begin === prefix.length);
  assert.throws(() => encode({ payload: "x".repeat(MAX_PAYLOAD) }), /length/);
});

test("a broken book cannot pass partial events or pollute a later verified book", () => {
  const first = paper.subarray(0, paper.lastIndexOf(MARK));
  const joined = Buffer.concat([first, terminal]);
  const source = readSource("Both", [joined.subarray(0, first.length + 1), joined.subarray(first.length + 1)]);
  assert.equal(source.books.length, 2);
  assert.equal(source.books[0].end, first.length);
  assert.equal(source.books[0].accepted, false);
  assert.deepEqual(source.books[0].frames, []);
  assert.equal(source.books[0].issues[0].reason, "stream has no close");
  assert.equal(source.books[1].start, first.length);
  assert.equal(source.books[1].accepted, true);
  assert.equal(source.books[1].frames.length, 4);
  assert.equal(source.digest, sha(joined));
});

test("independent count, digest and action ordering are enforced at intake", () => {
  const corrupt = Buffer.concat([paper.subarray(0, paper.lastIndexOf(MARK)),
    encode({ kind: "end", count: 1, digest: "f".repeat(64) })]);
  const invalid = readSource("Paper", [corrupt]).books[0];
  assert.deepEqual(invalid.issues.map(row => row.reason), ["wrong close count", "wrong close digest"]);
  assert.equal(invalid.accepted, false);
  assert.deepEqual(invalid.frames, []);
  const outOfOrder = packBook("DeskOne", "Err", "manual", [beta, alpha]);
  const reversed = readSource("Paper", [outOfOrder]);
  assert.equal(reversed.books[0].issues[0].reason, "wrong action sequence");
  const wentBack = packBook("DeskOne", "Err", "manual", [alpha, { ...beta, seen: 58 }]);
  assert.equal(readSource("Paper", [wentBack]).books[0].issues[0].reason, "receipt time went backward");
  assert.equal(readSource("Paper", [packBook("DeskOne", "Empty", "manual", [])]).books[0].accepted, true);
});

test("manifest lookup bounds sources, rejects repeats and refuses links outside handover folder", async t => {
  const work = await fixture();
  t.after(work.close);
  assert.throws(() => inventory({ sources: [{ label: "A", file: "../a" }] }), /relative/);
  assert.throws(() => inventory({ sources: [{ label: "A", file: "x" }, { label: "A", file: "y" }] }), /duplicate/);
  assert.throws(() => inventory({ sources: [] }), /count/);
  await symlink("/etc/hosts", work.local("elsewhere"));
  await work.json("escaped.json", { sources: [{ label: "S", file: "elsewhere" }] });
  await assert.rejects(readIntake(work.local("escaped.json"), 2), /outside/);
  await assert.rejects(readIntake(work.inputs.source, 0), /bounds/);
  const normal = await readIntake(work.inputs.source, 1);
  assert.deepEqual(normal.map(row => row.label), ["Paper", "Recovered"]);
  assert.equal(normal[0].digest, sha(paper));
  assert.equal(normal[1].digest, sha(terminal));
  await writeFile(work.local("invalid.json"), Buffer.from([255, 10]));
  await assert.rejects(readJSON(work.local("invalid.json")), /encoded data/);
});

test("two simultaneous seals cannot replace or merge the original", async t => {
  const work = await fixture();
  t.after(work.close);
  const target = work.local("first.json");
  const series = await Promise.allSettled([writeOnce(target, { seal: "first" }), writeOnce(target, { seal: "next" })]);
  assert.equal(series.filter(entry => entry.status === "fulfilled").length, 1);
  const current = await readJSON(target);
  assert.ok(current && typeof current === "object");
  await assert.rejects(writeOnce(target, { seal: "discarded" }), /EEXIST/);
  assert.deepEqual(await readJSON(target), current);
});
