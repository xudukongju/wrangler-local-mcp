import assert from "node:assert/strict";
import test from "node:test";
import v8 from "node:v8";
import { DatabaseSync } from "node:sqlite";
import {
  decodeDoKvValue,
  decodeKvBlob,
  decodeSpanAttributes,
  decodeSqliteJsonb,
} from "../src/state/decoders.js";

test("decodeSqliteJsonb decodes real SQLite jsonb() blobs including nested objects, arrays, escapes, and large payloads", () => {
  const db = new DatabaseSync(":memory:");
  const sample = {
    "faas.trigger": "http",
    status: 200,
    ratio: 0.75,
    ok: true,
    empty: null,
    escaped: 'line1\n"quoted"\t\\slash',
    tags: ["a", "b", 123, false],
    bigText: "k".repeat(400), // Forces 2-byte JSONB size header (0x0d)
  };
  const row = db.prepare("SELECT jsonb(?) AS blob").get(JSON.stringify(sample)) as { blob: Uint8Array };
  db.close();

  const decoded = decodeSqliteJsonb(row.blob);
  assert.deepEqual(decoded, sample);

  const viaSpan = decodeSpanAttributes(row.blob);
  assert.equal(viaSpan.format, "jsonb");
  assert.deepEqual(viaSpan.value, sample);
});

test("decodeDoKvValue decodes V8 serialized objects and redacts privateKey fields", () => {
  const raw = v8.serialize({
    publicKey: "pub-123",
    privateKey: "priv-very-secret",
    tags: new Set(["alpha", "beta"]),
    meta: new Map([["k", "v"]]),
  });

  const decoded = decodeDoKvValue(raw, "vapid", true);
  assert.equal(decoded.format, "v8");
  const val = decoded.value as Record<string, unknown>;
  assert.equal(val["publicKey"], "pub-123");
  assert.equal(val["privateKey"], "[REDACTED]");
  assert.deepEqual(val["tags"], ["alpha", "beta"]);
  assert.deepEqual(val["meta"], { k: "v" });
});

test("decodeKvBlob distinguishes JSON, plain text truncation, and binary blobs", () => {
  const jsonDec = decodeKvBlob(Buffer.from('{"a":1,"secret":"top"}'));
  assert.equal(jsonDec.format, "json");
  assert.deepEqual(jsonDec.value, { a: 1, secret: "[REDACTED]" });

  const binDec = decodeKvBlob(Buffer.from([0x00, 0x89, 0x50, 0x4e, 0x47, 0xff]));
  assert.equal(binDec.format, "binary");
  assert.equal((binDec.value as Record<string, unknown>)["sizeBytes"], 6);

  const truncDec = decodeKvBlob(Buffer.from("a".repeat(200)), { maxBytes: 64 });
  assert.equal(truncDec.format, "text");
  assert.equal(truncDec.truncated, true);
  assert.ok(String(truncDec.value).includes("[truncated"));
});
