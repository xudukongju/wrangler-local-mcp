import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  discoverProjects,
  getKv,
  headR2,
  inspectD1,
  inspectDo,
  listKv,
  listR2,
  preflightCheck,
  queryD1,
  queryLocalTraces,
} from "../src/state/inspector.js";
import { createSyntheticWranglerFixture } from "./fixtures.js";

test("inspector end-to-end: discover, preflight, D1, KV, R2, DO, and Observability", async () => {
  const fx = createSyntheticWranglerFixture();
  try {
    // 1. Discover
    const disc = await discoverProjects(fx.rootDir, { probeExplorer: false });
    assert.equal(disc.projects.length, 1);
    const proj = disc.projects[0]!;
    assert.equal(proj.config.name, "demo-worker");
    assert.equal(proj.counts.d1Mapped, 1);
    assert.equal(proj.counts.d1Unmapped, 1);
    assert.equal(proj.counts.kvMapped, 1);
    assert.equal(proj.counts.r2Mapped, 1);
    assert.equal(proj.counts.doInstances, 1);
    assert.equal(proj.counts.observabilitySpans, 2);
    assert.equal(proj.counts.observabilityLogs, 2);

    // 2. Preflight (must NEVER leak .dev.vars secret sentinel!)
    const pre = await preflightCheck(fx.workerDir, { probeExplorer: false });
    const serialized = JSON.stringify(pre);
    assert.ok(!serialized.includes(fx.secretSentinel), "Secret sentinel leaked in preflight report!");
    assert.ok(!serialized.includes("local-override-secret-value"), "Local override value leaked!");
    assert.ok(pre.checks.some((c) => c.id === "bindings.kv.missing_preview_id" && c.severity === "warn"));
    assert.ok(pre.checks.some((c) => c.id === "bindings.d1.missing_preview_database_id" && c.severity === "warn"));
    assert.ok(pre.checks.some((c) => c.id === "env.binding_drift.staging" && c.severity === "warn"));
    assert.ok(pre.checks.some((c) => c.id === "secrets.missing_dev_vars_keys"));
    assert.ok(pre.checks.some((c) => c.id === "secrets.vars_overlap"));
    assert.ok(pre.checks.some((c) => c.id === "storage.unmapped_stores"));
    assert.ok(pre.checks.some((c) => c.id === "migrations.pending.APP_DB"));
    assert.ok(pre.checks.some((c) => c.id === "durable_objects.overdue_alarms"));
    assert.ok(pre.checks.some((c) => c.id === "observability.error_spans"));

    // 3. D1 inspect & query
    const d1 = inspectD1(fx.workerDir);
    const appDb = d1.databases.find((d) => d.binding === "APP_DB");
    assert.ok(appDb);
    assert.equal(appDb.appliedMigrations.length, 1);
    assert.equal(appDb.tables.find((t) => t.name === "users")?.rowCount, 2);

    const q = queryD1(fx.workerDir, "SELECT id, email, api_key FROM users ORDER BY id", { binding: "APP_DB" });
    assert.equal(q.result.rowCount, 2);
    assert.equal(q.result.rows[0]?.["api_key"], "[REDACTED]");
    assert.throws(() => queryD1(fx.workerDir, "DELETE FROM users", { binding: "APP_DB" }));

    // 4. KV list & get
    const kvList = listKv(fx.workerDir);
    assert.equal(kvList.namespaces[0]?.totalEntries, 3);
    const expiredEntry = kvList.namespaces[0]?.entries.find((e) => e.key === "session:old");
    assert.equal(expiredEntry?.expired, true);

    const kvJson = getKv(fx.workerDir, "config:site", { binding: "CACHE_KV" });
    assert.equal(kvJson.found, true);
    assert.equal(kvJson.decoded?.format, "json");
    assert.equal((kvJson.decoded?.value as Record<string, unknown>)["api_key"], "[REDACTED]");

    const kvBin = getKv(fx.workerDir, "asset:png", { binding: "CACHE_KV" });
    assert.equal(kvBin.decoded?.format, "binary");

    // 5. DO inspect (system vs business tables, V8 _cf_KV, _cf_ALARM)
    const doInsp = inspectDo(fx.workerDir);
    assert.equal(doInsp.namespaces.length, 1);
    const ns = doInsp.namespaces[0]!;
    assert.equal(ns.binding, "SESSION_HUB");
    assert.equal(ns.pendingAlarms.length, 2);
    assert.equal(ns.pendingAlarms.filter((a) => a.overdue).length, 1);

    const inst = ns.instances[0]!;
    assert.equal(inst.name, "room-alpha");
    assert.ok(inst.systemTables.some((t) => t.name === "_cf_KV"));
    assert.ok(inst.systemTables.some((t) => t.name === "__miniflare_do_name"));
    assert.deepEqual(
      inst.businessTables.map((t) => t.name),
      ["messages"]
    );
    const vapidEntry = inst.kvEntries.find((e) => e.key === "vapid");
    assert.equal(vapidEntry?.format, "v8");
    assert.equal((vapidEntry?.value as Record<string, unknown>)["privateKey"], "[REDACTED]");
    assert.equal((vapidEntry?.value as Record<string, unknown>)["publicKey"], "pub-demo-key");

    // 6. R2 list & head
    const r2 = listR2(fx.workerDir);
    assert.equal(r2.buckets[0]?.totalObjects, 1);
    const head = headR2(fx.workerDir, "images/hero.png", { binding: "ASSETS_BUCKET" });
    assert.equal(head.found, true);
    assert.equal(head.object?.blobExists, true);
    assert.equal((head.object?.customMetadata as Record<string, unknown>)["api_secret"], "[REDACTED]");

    // 7. Observability traces & logs (JSONB decoded + redacted)
    const traces = queryLocalTraces(fx.workerDir);
    assert.equal(traces.stores.length, 1);
    assert.equal(traces.spans.length, 2);
    assert.equal(traces.logs.length, 2);
    for (const sp of traces.spans) {
      assert.equal(sp.attributesFormat, "jsonb");
    }
    const okSpan = traces.spans.find((s) => s.spanId === "span-001");
    assert.equal((okSpan?.attributes as Record<string, unknown>)["authorization"], "[REDACTED]");
    const errLog = traces.logs.find((l) => l.level === "error");
    assert.ok(errLog?.message?.includes("[REDACTED:API_KEY]"));
  } finally {
    fx.cleanup();
  }
});

test("getKv reads only bounded prefix for large text and binary blobs and reports true byteLength", () => {
  const fx = createSyntheticWranglerFixture();
  try {
    const largeTextSize = 65536;
    const tailMarker = "TAIL_MARKER_SHOULD_NOT_APPEAR";
    const largeText = `${"A".repeat(2048)}${tailMarker}${"B".repeat(largeTextSize - 2048 - tailMarker.length)}`;
    const largeTextBlobId = "blob-large-text";
    fs.writeFileSync(path.join(fx.kvBlobsDir, largeTextBlobId), largeText, "utf8");

    const largeBinSize = 65536;
    const largeBin = Buffer.alloc(largeBinSize, 0);
    largeBin[0] = 0x89;
    largeBin[1] = 0x50;
    largeBin[2] = 0x4e;
    largeBin[3] = 0x47;
    const largeBinBlobId = "blob-large-bin";
    fs.writeFileSync(path.join(fx.kvBlobsDir, largeBinBlobId), largeBin);

    const kv = new DatabaseSync(fx.kvDbPath);
    try {
      kv.exec(
        `INSERT INTO _mf_entries (key, blob_id, expiration, metadata) VALUES
          ('large:text', '${largeTextBlobId}', NULL, NULL),
          ('large:bin', '${largeBinBlobId}', NULL, NULL);`
      );
    } finally {
      kv.close();
    }

    const textRes = getKv(fx.workerDir, "large:text", { binding: "CACHE_KV", maxBytes: 1024 });
    assert.equal(textRes.found, true);
    assert.equal(textRes.decoded?.format, "text");
    assert.equal(textRes.decoded?.truncated, true);
    assert.equal(textRes.decoded?.byteLength, largeTextSize);
    assert.ok(typeof textRes.decoded?.value === "string");
    assert.ok(!(textRes.decoded.value as string).includes("TAIL_MARKER_SHOULD_NOT_APPEAR"));
    assert.ok((textRes.decoded.value as string).includes(`[truncated ${largeTextSize - 1024} bytes]`));

    const binRes = getKv(fx.workerDir, "large:bin", { binding: "CACHE_KV", maxBytes: 1024 });
    assert.equal(binRes.found, true);
    assert.equal(binRes.decoded?.format, "binary");
    assert.equal(binRes.decoded?.truncated, true);
    assert.equal(binRes.decoded?.byteLength, largeBinSize);
    const binVal = binRes.decoded?.value as Record<string, unknown>;
    assert.equal(binVal["sizeBytes"], largeBinSize);
    assert.equal(binVal["hashedBytes"], 1024 + 4096);
    assert.ok(typeof binVal["sha256Prefix"] === "string");
    assert.match(String(binVal["summary"]), /^<binary 65536 bytes, prefixSha256=[0-9a-f]{16}>$/);
  } finally {
    fx.cleanup();
  }
});

test("inspector entrypoints throw explicit errors for non-existent directories", async () => {
  const fx = createSyntheticWranglerFixture();
  try {
    const missingDir = path.join(fx.rootDir, "nonexistent-project-dir");
    await assert.rejects(() => discoverProjects(missingDir, { probeExplorer: false }), /Directory does not exist/i);
    await assert.rejects(() => preflightCheck(missingDir, { probeExplorer: false }), /Directory does not exist/i);
    assert.throws(() => inspectD1(missingDir), /Directory does not exist/i);
    assert.throws(() => queryD1(missingDir, "SELECT 1"), /Directory does not exist/i);
    assert.throws(() => listKv(missingDir), /Directory does not exist/i);
    assert.throws(() => getKv(missingDir, "k"), /Directory does not exist/i);
    assert.throws(() => inspectDo(missingDir), /Directory does not exist/i);
    assert.throws(() => listR2(missingDir), /Directory does not exist/i);
    assert.throws(() => headR2(missingDir, "k"), /Directory does not exist/i);
    assert.throws(() => queryLocalTraces(missingDir), /Directory does not exist/i);
  } finally {
    fx.cleanup();
  }
});
