import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import v8 from "node:v8";
import { DatabaseSync } from "node:sqlite";
import {
  computeMiniflareObjectId,
  MINIFLARE_D1_UNIQUE_KEY,
  MINIFLARE_KV_UNIQUE_KEY,
  MINIFLARE_OBS_UNIQUE_KEY,
  MINIFLARE_R2_UNIQUE_KEY,
} from "../src/state/miniflare-hash.js";

export interface SyntheticFixture {
  rootDir: string;
  workerDir: string;
  d1DbPath: string;
  d1UnmappedPath: string;
  kvDbPath: string;
  kvBlobsDir: string;
  r2DbPath: string;
  r2BlobsDir: string;
  doDbPath: string;
  doMetaPath: string;
  obsDbPath: string;
  secretSentinel: string;
  cleanup: () => void;
}

export function createSyntheticWranglerFixture(): SyntheticFixture {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "wrangler-local-mcp-test-"));
  const workerDir = path.join(rootDir, "demo-worker");
  const stateDir = path.join(workerDir, ".wrangler", "state", "v3");
  const secretSentinel = "DO_NOT_EVER_LEAK_DEV_VARS_SENTINEL_948271";

  fs.mkdirSync(path.join(workerDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(workerDir, "migrations"), { recursive: true });

  // Worker entrypoint
  fs.writeFileSync(path.join(workerDir, "src", "index.ts"), "export default { fetch() { return new Response('ok'); } };\n");

  // Wrangler JSONC with comments, URLs inside strings, and trailing commas
  fs.writeFileSync(
    path.join(workerDir, "wrangler.jsonc"),
    `{
  // Primary demo worker config
  "name": "demo-worker",
  "main": "src/index.ts",
  "compatibility_date": "2026-01-15",
  "compatibility_flags": ["nodejs_compat",],
  /* Observability enabled */
  "observability": {
    "enabled": true,
  },
  "vars": {
    "PUBLIC_API_URL": "https://api.example.test/v1//health",
    "SHARED_KEY": "public-value",
  },
  "d1_databases": [
    {
      "binding": "APP_DB",
      "database_name": "demo-app-db",
      "database_id": "11111111-2222-3333-4444-555555555555",
      "migrations_dir": "migrations",
    },
    {
      "binding": "ARCHIVE_DB",
      "database_name": "demo-archive-db",
      "database_id": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    },
  ],
  "kv_namespaces": [
    {
      "binding": "CACHE_KV",
      "id": "abcdef0123456789abcdef0123456789",
    },
  ],
  "r2_buckets": [
    {
      "binding": "ASSETS_BUCKET",
      "bucket_name": "demo-assets-bucket",
    },
  ],
  "durable_objects": {
    "bindings": [
      {
        "name": "SESSION_HUB",
        "class_name": "SessionHub",
      },
    ],
  },
  "env": {
    "staging": {
      "name": "demo-worker-staging",
      "vars": {
        "PUBLIC_API_URL": "https://staging.example.test",
      },
    },
  },
}
`
  );

  // Migrations directory: 0001 applied, 0002 pending
  fs.writeFileSync(path.join(workerDir, "migrations", "0001_init.sql"), "CREATE TABLE users (id INTEGER PRIMARY KEY);\n");
  fs.writeFileSync(path.join(workerDir, "migrations", "0002_add_notes.sql"), "CREATE TABLE notes (id INTEGER PRIMARY KEY);\n");

  // .dev.vars & .dev.vars.example
  fs.writeFileSync(
    path.join(workerDir, ".dev.vars"),
    `# Local dev secrets\nAPI_SECRET=${secretSentinel}\nSHARED_KEY=local-override-secret-value\n`
  );
  fs.writeFileSync(
    path.join(workerDir, ".dev.vars.example"),
    "API_SECRET=replace-me\nMISSING_WEBHOOK_KEY=replace-me\n"
  );

  // 1. D1 database (mapped + 1 unmapped orphan)
  const d1Dir = path.join(stateDir, "d1", MINIFLARE_D1_UNIQUE_KEY);
  fs.mkdirSync(d1Dir, { recursive: true });
  const d1Id = computeMiniflareObjectId(MINIFLARE_D1_UNIQUE_KEY, "11111111-2222-3333-4444-555555555555");
  const d1DbPath = path.join(d1Dir, `${d1Id}.sqlite`);
  {
    const db = new DatabaseSync(d1DbPath);
    db.exec(`
      CREATE TABLE users (
        id INTEGER PRIMARY KEY,
        email TEXT NOT NULL,
        api_key TEXT,
        note TEXT,
        avatar BLOB
      );
      CREATE INDEX idx_users_email ON users(email);
      CREATE TABLE d1_migrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT UNIQUE,
        applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO d1_migrations (name) VALUES ('0001_init.sql');
    `);
    const ins = db.prepare("INSERT INTO users (id, email, api_key, note, avatar) VALUES (?, ?, ?, ?, ?)");
    ins.run(
      1,
      "alice@example.test",
      "sk-test" + "secretkey1234567890abcdef",
      "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.signaturepart12345 " + "x".repeat(5000),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    );
    ins.run(2, "bob@example.test", "plain-secret-val", "regular note", null);
    db.close();
  }

  const d1UnmappedPath = path.join(d1Dir, `${"9".repeat(64)}.sqlite`);
  {
    const db = new DatabaseSync(d1UnmappedPath);
    db.exec("CREATE TABLE legacy_items (id INTEGER PRIMARY KEY); INSERT INTO legacy_items VALUES (1);");
    db.close();
  }

  // 2. KV namespace + blobs
  const kvNsId = "abcdef0123456789abcdef0123456789";
  const kvObjId = computeMiniflareObjectId(MINIFLARE_KV_UNIQUE_KEY, kvNsId);
  const kvSqliteDir = path.join(stateDir, "kv", MINIFLARE_KV_UNIQUE_KEY);
  const kvBlobsDir = path.join(stateDir, "kv", kvNsId, "blobs");
  fs.mkdirSync(kvSqliteDir, { recursive: true });
  fs.mkdirSync(kvBlobsDir, { recursive: true });
  const kvDbPath = path.join(kvSqliteDir, `${kvObjId}.sqlite`);
  {
    const db = new DatabaseSync(kvDbPath);
    db.exec(`
      CREATE TABLE _mf_entries (
        key TEXT PRIMARY KEY,
        blob_id TEXT NOT NULL,
        expiration INTEGER,
        metadata TEXT
      );
    `);
    const ins = db.prepare("INSERT INTO _mf_entries (key, blob_id, expiration, metadata) VALUES (?, ?, ?, ?)");
    ins.run("config:site", "blob-json-1", null, JSON.stringify({ env: "dev", token: "should-redact" }));
    ins.run("asset:png", "blob-bin-1", Math.floor(Date.now() / 1000) + 3600, null);
    ins.run("session:old", "blob-exp-1", 1000, null);
    db.close();

    fs.writeFileSync(
      path.join(kvBlobsDir, "blob-json-1"),
      JSON.stringify({
        siteName: "Demo App",
        api_key: "sk-proj-abcdefghijklmnopqrstuvwxyz",
        nested: { safe: true },
      })
    );
    fs.writeFileSync(path.join(kvBlobsDir, "blob-bin-1"), Buffer.from([0x00, 0x01, 0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe]));
    fs.writeFileSync(path.join(kvBlobsDir, "blob-exp-1"), "expired-session");
  }

  // 3. R2 bucket + blobs
  const r2Bucket = "demo-assets-bucket";
  const r2ObjId = computeMiniflareObjectId(MINIFLARE_R2_UNIQUE_KEY, r2Bucket);
  const r2SqliteDir = path.join(stateDir, "r2", MINIFLARE_R2_UNIQUE_KEY);
  const r2BlobsDir = path.join(stateDir, "r2", r2Bucket, "blobs");
  fs.mkdirSync(r2SqliteDir, { recursive: true });
  fs.mkdirSync(r2BlobsDir, { recursive: true });
  const r2DbPath = path.join(r2SqliteDir, `${r2ObjId}.sqlite`);
  {
    const db = new DatabaseSync(r2DbPath);
    db.exec(`
      CREATE TABLE _mf_objects (
        key TEXT PRIMARY KEY,
        blob_id TEXT,
        version TEXT,
        size INTEGER,
        etag TEXT,
        uploaded INTEGER,
        checksums TEXT,
        http_metadata TEXT,
        custom_metadata TEXT
      );
    `);
    db.prepare(
      "INSERT INTO _mf_objects (key, blob_id, version, size, etag, uploaded, checksums, http_metadata, custom_metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(
      "images/hero.png",
      "r2-blob-1",
      "v1",
      4096,
      "etag-123456",
      Date.now(),
      JSON.stringify({ md5: "abc123" }),
      JSON.stringify({ contentType: "image/png" }),
      JSON.stringify({ owner: "demo", api_secret: "must-redact" })
    );
    db.close();
    fs.writeFileSync(path.join(r2BlobsDir, "r2-blob-1"), Buffer.alloc(64, 0xab));
  }

  // 4. Durable Object with __miniflare_do_name, _cf_KV (V8 serialized), business tables, and metadata.sqlite (_cf_ALARM)
  const doNsDir = path.join(stateDir, "do", "demo-worker-SessionHub");
  fs.mkdirSync(doNsDir, { recursive: true });
  const doInstId = computeMiniflareObjectId("demo-worker-SessionHub", "room-alpha");
  const doDbPath = path.join(doNsDir, `${doInstId}.sqlite`);
  {
    const db = new DatabaseSync(doDbPath);
    db.exec(`
      CREATE TABLE __miniflare_do_name (id INTEGER PRIMARY KEY, name TEXT);
      CREATE TABLE _cf_KV (key TEXT PRIMARY KEY, value BLOB) WITHOUT ROWID;
      CREATE TABLE _cf_METADATA (key INTEGER PRIMARY KEY, value BLOB);
      CREATE TABLE messages (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      INSERT INTO __miniflare_do_name (id, name) VALUES (1, 'room-alpha');
      INSERT INTO messages (id, body) VALUES ('m1', 'hello'), ('m2', 'world');
    `);
    const insKv = db.prepare("INSERT INTO _cf_KV (key, value) VALUES (?, ?)");
    insKv.run(
      "vapid",
      v8.serialize({
        publicKey: "pub-demo-key",
        privateKey: "priv-demo-secret-key-must-be-redacted",
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
      })
    );
    insKv.run("counter", v8.serialize(42));
    db.prepare("INSERT INTO _cf_METADATA (key, value) VALUES (?, ?)").run(1, v8.serialize({ version: 1 }));
    db.close();
  }

  const doMetaPath = path.join(doNsDir, "metadata.sqlite");
  {
    const db = new DatabaseSync(doMetaPath);
    db.exec(`
      CREATE TABLE _cf_ALARM (
        actor_id TEXT PRIMARY KEY,
        scheduled_time INTEGER,
        actor_name TEXT
      ) WITHOUT ROWID;
    `);
    const ins = db.prepare("INSERT INTO _cf_ALARM (actor_id, scheduled_time, actor_name) VALUES (?, ?, ?)");
    ins.run(doInstId, Date.now() - 60_000, "room-alpha");
    ins.run("0".repeat(64), Date.now() + 3_600_000, "room-beta");
    db.close();
  }

  // 5. Observability store in WAL mode with real SQLite JSONB attributes
  const obsDir = path.join(stateDir, "observability", MINIFLARE_OBS_UNIQUE_KEY);
  fs.mkdirSync(obsDir, { recursive: true });
  const obsId = computeMiniflareObjectId(MINIFLARE_OBS_UNIQUE_KEY, "default");
  const obsDbPath = path.join(obsDir, `${obsId}.sqlite`);
  {
    const db = new DatabaseSync(obsDbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA wal_autocheckpoint = 0;
      CREATE TABLE spans (
        trace_id TEXT NOT NULL,
        span_id TEXT NOT NULL,
        parent_id TEXT,
        service TEXT,
        name TEXT,
        kind TEXT,
        start_ms INTEGER,
        duration_ms INTEGER,
        outcome TEXT,
        error TEXT,
        attributes BLOB,
        created_at TEXT DEFAULT (datetime('now')),
        PRIMARY KEY (trace_id, span_id)
      );
      CREATE TABLE logs (
        trace_id TEXT NOT NULL,
        span_id TEXT,
        seq INTEGER NOT NULL,
        ts_ms INTEGER,
        level TEXT,
        message TEXT,
        operation TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        PRIMARY KEY (trace_id, seq)
      );
    `);

    const insSpan = db.prepare(
      "INSERT INTO spans (trace_id, span_id, parent_id, service, name, kind, start_ms, duration_ms, outcome, error, attributes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, jsonb(?))"
    );
    insSpan.run(
      "trace-001",
      "span-001",
      null,
      "demo-worker",
      "GET /api/items",
      "http",
      1700000001000,
      14,
      "ok",
      null,
      JSON.stringify({
        "faas.trigger": "http",
        "http.request.method": "GET",
        "http.response.status_code": 200,
        authorization: "Bearer secret_bearer_token_1234567890",
      })
    );
    insSpan.run(
      "trace-002",
      "span-002",
      null,
      "demo-worker",
      "POST /api/fail",
      "http",
      1700000002000,
      32,
      "exception",
      "TypeError: bad payload with Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig12345678",
      JSON.stringify({
        "http.request.method": "POST",
        "http.response.status_code": 500,
        "db.query.text": "SELECT * FROM users",
        tags: ["retry", "edge"],
        nested: { ok: false, count: 3 },
      })
    );

    const insLog = db.prepare(
      "INSERT INTO logs (trace_id, span_id, seq, ts_ms, level, message, operation) VALUES (?, ?, ?, ?, ?, ?, ?)"
    );
    insLog.run("trace-001", "span-001", 1, 1700000001005, "info", "Handled request", "fetch");
    insLog.run(
      "trace-002",
      "span-002",
      1,
      1700000002010,
      "error",
      "Upstream failed with ghp_1234567890abcdefghij123456",
      "fetch"
    );

    // Keep WAL file populated for snapshot/WAL tests by NOT closing with forced truncate;
    // DatabaseSync.close() may auto-checkpoint, so also verify WAL handling with a second project if needed.
    db.close();
  }

  return {
    rootDir,
    workerDir,
    d1DbPath,
    d1UnmappedPath,
    kvDbPath,
    kvBlobsDir,
    r2DbPath,
    r2BlobsDir,
    doDbPath,
    doMetaPath,
    obsDbPath,
    secretSentinel,
    cleanup: () => fs.rmSync(rootDir, { recursive: true, force: true }),
  };
}
