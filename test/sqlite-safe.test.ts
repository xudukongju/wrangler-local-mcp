import assert from "node:assert/strict";
import test from "node:test";
import {
  assertSafeReadOnlySql,
  executeReadOnlyQuery,
  redactSecrets,
  redactString,
} from "../src/state/sqlite-safe.js";
import { createSyntheticWranglerFixture } from "./fixtures.js";

test("assertSafeReadOnlySql allows valid read-only queries and blocks writes/injections", () => {
  assert.equal(assertSafeReadOnlySql("SELECT * FROM users;").statementType, "SELECT");
  assert.equal(
    assertSafeReadOnlySql("WITH cte AS (SELECT id FROM users) SELECT * FROM cte").statementType,
    "WITH"
  );
  assert.equal(assertSafeReadOnlySql("EXPLAIN QUERY PLAN SELECT 1").statementType, "EXPLAIN");
  assert.equal(assertSafeReadOnlySql("PRAGMA table_info(users)").statementType, "PRAGMA");
  // Keywords inside string literals and SQLite bracket identifiers should not falsely trigger rejection
  assert.equal(
    assertSafeReadOnlySql("SELECT 'DROP TABLE users; DELETE FROM x' AS note FROM users").statementType,
    "SELECT"
  );
  assert.equal(assertSafeReadOnlySql("SELECT [a;b] FROM [my;table]").statementType, "SELECT");
  assert.equal(assertSafeReadOnlySql("PRAGMA main.table_info(users)").statementType, "PRAGMA");
  assert.equal(assertSafeReadOnlySql("PRAGMA temp.table_list").statementType, "PRAGMA");
  assert.equal(assertSafeReadOnlySql('PRAGMA "main".table_info(users)').statementType, "PRAGMA");

  const blocked = [
    "DROP TABLE users",
    "INSERT INTO users VALUES (99, 'x', 'y', 'z', NULL)",
    "UPDATE users SET email = 'hacked'",
    "DELETE FROM users",
    "SELECT 1; DROP TABLE users",
    "ATTACH DATABASE '/tmp/pwn.db' AS pwn",
    "SELECT load_extension('/tmp/evil.so')",
    'SELECT "load_extension"(\'/tmp/evil.so\')',
    "SELECT `load_extension`('/tmp/evil.so')",
    "SELECT [load_extension]('/tmp/evil.so')",
    "PRAGMA writable_schema = ON",
    "PRAGMA main.writable_schema = ON",
    "PRAGMA journal_mode = DELETE",
    "PRAGMA main.journal_mode = DELETE",
    "VACUUM",
    "/* sneak */ CREATE TABLE evil (id INT)",
  ];

  for (const sql of blocked) {
    assert.throws(() => assertSafeReadOnlySql(sql), `Expected SQL to be blocked: ${sql}`);
  }
});

test("redactString and redactSecrets scrub tokens, JWTs, API keys, PEM keys, and sensitive fields", () => {
  const pem = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\n-----END PRIVATE KEY-----";
  assert.equal(redactString(pem), "[REDACTED:PEM_PRIVATE_KEY]");
  assert.equal(redactString("Authorization: Bearer abcdef1234567890xyz"), "Authorization: Bearer [REDACTED:TOKEN]");
  assert.equal(
    redactString("token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.abcdefghijkl"),
    "token [REDACTED:JWT]"
  );
  assert.equal(redactString("key sk-proj-1234567890abcdefghijklmn"), "key [REDACTED:API_KEY]");

  const obj = redactSecrets({
    publicKey: "pub-ok",
    public_key: "pub-snake-ok",
    primary_key: "id",
    foreign_key: "user_id",
    sort_key: "created_at",
    partition_key: "tenant_1",
    cache_key: "page:home",
    idempotency_key: "req-123",
    r2_key: "uploads/logo.png",
    kv_key: "config:theme",
    object_key: "bucket/item.json",
    key: "plain-key-name",
    token_count: 42,
    max_tokens: 4096,
    privateKey: "priv-secret",
    STRIPE_KEY: "stripe-live-secret-value",
    webhook_key: "whsec-demo-value",
    signingKey: "sig-demo-value",
    auth_token: "opaque-auth-" + "token",
    token: ["secret1", "secret2"],
    secret: { raw: "val", nested: ["deep-secret"] },
    api_secret: true,
    nested: { api_key: "secret-123", count: 5 },
  }) as Record<string, unknown>;
  assert.equal(obj["publicKey"], "pub-ok");
  assert.equal(obj["public_key"], "pub-snake-ok");
  assert.equal(obj["primary_key"], "id");
  assert.equal(obj["foreign_key"], "user_id");
  assert.equal(obj["sort_key"], "created_at");
  assert.equal(obj["partition_key"], "tenant_1");
  assert.equal(obj["cache_key"], "page:home");
  assert.equal(obj["idempotency_key"], "req-123");
  assert.equal(obj["r2_key"], "uploads/logo.png");
  assert.equal(obj["kv_key"], "config:theme");
  assert.equal(obj["object_key"], "bucket/item.json");
  assert.equal(obj["key"], "plain-key-name");
  assert.equal(obj["token_count"], 42);
  assert.equal(obj["max_tokens"], 4096);
  assert.equal(obj["privateKey"], "[REDACTED]");
  assert.equal(obj["STRIPE_KEY"], "[REDACTED]");
  assert.equal(obj["webhook_key"], "[REDACTED]");
  assert.equal(obj["signingKey"], "[REDACTED]");
  assert.equal(obj["auth_token"], "[REDACTED]");
  assert.equal(obj["token"], "[REDACTED]");
  assert.equal(obj["secret"], "[REDACTED]");
  assert.equal(obj["api_secret"], "[REDACTED]");
  assert.equal((obj["nested"] as Record<string, unknown>)["api_key"], "[REDACTED]");
  assert.equal((obj["nested"] as Record<string, unknown>)["count"], 5);
});

test("executeReadOnlyQuery redacts sensitive columns, truncates >4KB cells, and summarizes binary blobs", () => {
  const fx = createSyntheticWranglerFixture();
  try {
    const res = executeReadOnlyQuery(fx.d1DbPath, "SELECT id, email, api_key, note, avatar FROM users ORDER BY id", {
      limit: 1,
    });
    assert.equal(res.rowCount, 1);
    assert.equal(res.truncated, true);
    const row = res.rows[0]!;
    assert.equal(row["email"], "alice@example.test");
    assert.equal(row["api_key"], "[REDACTED]");
    assert.ok(typeof row["note"] === "string");
    assert.ok((row["note"] as string).includes("[REDACTED:TOKEN]") || (row["note"] as string).includes("[REDACTED:JWT]"));
    assert.ok((row["note"] as string).includes("[truncated"));
    assert.match(String(row["avatar"]), /^<binary 8 bytes, sha256=[0-9a-f]{16}>$/);
  } finally {
    fx.cleanup();
  }
});
