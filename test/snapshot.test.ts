import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import v8 from "node:v8";
import { DatabaseSync } from "node:sqlite";
import { createSnapshot, diffSnapshots, listSnapshots } from "../src/state/snapshot.js";
import { createSyntheticWranglerFixture } from "./fixtures.js";

test("createSnapshot copies triplets safely and diffSnapshots detects D1/KV/DO/OBS changes", () => {
  const fx = createSyntheticWranglerFixture();
  try {
    const snap1 = createSnapshot(fx.workerDir, { label: "baseline" });
    assert.ok(snap1.manifest.copiedFiles.length >= 5);
    assert.equal(listSnapshots(fx.workerDir).length, 1);

    // No changes yet -> diff against live should report hasChanges=false
    const noDiff = diffSnapshots(fx.workerDir, "baseline");
    assert.equal(noDiff.hasChanges, false);

    // Mutate D1, KV, DO, and Observability in the synthetic fixture
    {
      const d1 = new DatabaseSync(fx.d1DbPath);
      d1.exec("INSERT INTO users (id, email) VALUES (3, 'charlie@example.test');");
      d1.close();

      const kv = new DatabaseSync(fx.kvDbPath);
      kv.exec("INSERT INTO _mf_entries (key, blob_id, expiration, metadata) VALUES ('new:key', 'blob-new', NULL, NULL);");
      kv.exec("DELETE FROM _mf_entries WHERE key = 'session:old';");
      kv.close();

      const doDb = new DatabaseSync(fx.doDbPath);
      doDb.exec("INSERT INTO messages (id, body) VALUES ('m3', 'after-snap');");
      doDb.prepare("INSERT INTO _cf_KV (key, value) VALUES (?, ?)").run("feature_flag", v8.serialize(true));
      doDb.close();

      const obs = new DatabaseSync(fx.obsDbPath);
      obs.exec(
        "INSERT INTO spans (trace_id, span_id, service, name, kind, start_ms, outcome, attributes) VALUES ('trace-003', 'span-003', 'demo-worker', 'GET /ping', 'http', 1700000003000, 'ok', jsonb('{\"ok\":true}'));"
      );
      obs.close();
    }

    const snap2 = createSnapshot(fx.workerDir, { label: "after-mutation" });
    assert.equal(listSnapshots(fx.workerDir).length, 2);

    const diff = diffSnapshots(fx.workerDir, snap1.manifest.id, snap2.manifest.id);
    assert.equal(diff.hasChanges, true);
    assert.equal(diff.d1[0]?.rowDeltas["users"]?.delta, 1);
    assert.deepEqual(diff.kv[0]?.addedKeys, ["new:key"]);
    assert.deepEqual(diff.kv[0]?.removedKeys, ["session:old"]);
    assert.equal(diff.durableObjects[0]?.instanceChanges[0]?.tableRowDeltas["messages"]?.delta, 1);
    assert.deepEqual(diff.durableObjects[0]?.instanceChanges[0]?.addedKvKeys, ["feature_flag"]);
    assert.equal(diff.observability.spanDelta, 1);

    // Verify original snapshot directory still has manifest and copied sqlite files
    assert.ok(fs.existsSync(snap1.snapshotDir));
  } finally {
    fx.cleanup();
  }
});

test("reads live uncheckpointed WAL data read-only and snapshots .sqlite/-wal/-shm triplets together", () => {
  const fx = createSyntheticWranglerFixture();
  const writer = new DatabaseSync(fx.obsDbPath);
  try {
    writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
    writer
      .prepare(
        "INSERT INTO spans (trace_id, span_id, service, name, kind, start_ms, outcome, attributes) VALUES (?, ?, ?, ?, ?, ?, ?, jsonb(?))"
      )
      .run(
        "trace-wal-live",
        "span-wal-live",
        "demo-worker",
        "GET /wal-live",
        "http",
        1700000009000,
        "ok",
        JSON.stringify({ walLive: true })
      );

    // Ensure WAL file is non-empty while writer stays open
    assert.ok(fs.existsSync(`${fx.obsDbPath}-wal`));
    assert.ok(fs.statSync(`${fx.obsDbPath}-wal`).size > 0);

    const snap = createSnapshot(fx.workerDir, { label: "wal-active" });
    const copiedPaths = snap.manifest.copiedFiles.map((f) => f.relativePath);
    assert.ok(copiedPaths.some((p) => p.endsWith(".sqlite-wal")), "Expected -wal file to be copied in snapshot");
    assert.ok(copiedPaths.some((p) => p.endsWith(".sqlite-shm")), "Expected -shm file to be copied in snapshot");
    assert.equal(snap.manifest.fingerprint.observability.totalSpans, 3);
  } finally {
    writer.close();
    fx.cleanup();
  }
});

test("diffSnapshots rejects path traversal and invalid snapshot identifiers without reading outside snapshots dir", () => {
  const fx = createSyntheticWranglerFixture();
  try {
    const baseline = createSnapshot(fx.workerDir, { label: "safe-base" });

    // Place a decoy manifest.json outside .wrangler-local-mcp/snapshots/
    const decoyDir = path.join(fx.workerDir, "decoy");
    fs.mkdirSync(decoyDir, { recursive: true });
    fs.writeFileSync(
      path.join(decoyDir, "manifest.json"),
      JSON.stringify({
        ...baseline.manifest,
        id: "decoy-escaped",
        label: "decoy",
      }),
      "utf8"
    );

    const traversalPayloads = [
      "../../decoy",
      "../decoy",
      "../snapshots/../../decoy",
      "sub/dir",
      "sub\\dir",
      "bad\0id",
      "..",
      ".",
      "   ",
    ];

    for (const payload of traversalPayloads) {
      assert.throws(
        () => diffSnapshots(fx.workerDir, payload, "live"),
        /Invalid snapshot identifier/i,
        `Expected snapA traversal payload to be rejected: ${JSON.stringify(payload)}`
      );
      assert.throws(
        () => diffSnapshots(fx.workerDir, baseline.manifest.id, payload),
        /Invalid snapshot identifier/i,
        `Expected snapB traversal payload to be rejected: ${JSON.stringify(payload)}`
      );
    }

    // Valid snapshot lookup by label and ID prefix still works
    assert.equal(diffSnapshots(fx.workerDir, "safe-base", "live").hasChanges, false);
    assert.equal(diffSnapshots(fx.workerDir, baseline.manifest.id.slice(0, 12), "live").hasChanges, false);

    // Non-existent directory fails explicitly
    const missingDir = path.join(fx.rootDir, "does-not-exist");
    assert.throws(() => listSnapshots(missingDir), /Directory does not exist/i);
    assert.throws(() => diffSnapshots(missingDir, "safe-base", "live"), /Directory does not exist/i);
    assert.throws(() => createSnapshot(missingDir), /Directory does not exist/i);
  } finally {
    fx.cleanup();
  }
});
