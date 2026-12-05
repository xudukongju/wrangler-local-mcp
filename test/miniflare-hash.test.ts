import assert from "node:assert/strict";
import test from "node:test";
import {
  computeMiniflareObjectId,
  mapD1Bindings,
  mapKvBindings,
  mapR2Bindings,
  MINIFLARE_KV_UNIQUE_KEY,
} from "../src/state/miniflare-hash.js";
import { createSyntheticWranglerFixture } from "./fixtures.js";
import { loadWranglerProject } from "../src/config/wrangler-config.js";

test("computeMiniflareObjectId produces deterministic 64-hex Miniflare v3 IDs", () => {
  const id = computeMiniflareObjectId(MINIFLARE_KV_UNIQUE_KEY, "demo-namespace-id");
  assert.match(id, /^[0-9a-f]{64}$/);
  assert.equal(id, computeMiniflareObjectId(MINIFLARE_KV_UNIQUE_KEY, "demo-namespace-id"));
  assert.notEqual(id, computeMiniflareObjectId(MINIFLARE_KV_UNIQUE_KEY, "other-namespace-id"));
});

test("mapD1Bindings, mapKvBindings, and mapR2Bindings map exact 64-hex, not_initialized, and unmapped stores", () => {
  const fx = createSyntheticWranglerFixture();
  try {
    const cfg = loadWranglerProject(fx.workerDir);

    const d1 = mapD1Bindings(cfg.stateDir, cfg.d1Databases);
    assert.equal(d1.length, 3);
    assert.equal(d1.find((d) => d.binding === "APP_DB")?.status, "mapped");
    assert.equal(d1.find((d) => d.binding === "APP_DB")?.matchQuality, "exact_64");
    assert.equal(d1.find((d) => d.binding === "ARCHIVE_DB")?.status, "not_initialized");
    assert.equal(d1.find((d) => d.status === "unmapped")?.sqlite?.objectId, "9".repeat(64));

    const kv = mapKvBindings(cfg.stateDir, cfg.kvNamespaces);
    assert.equal(kv.length, 1);
    assert.equal(kv[0]?.status, "mapped");
    assert.equal(kv[0]?.matchQuality, "exact_64");
    assert.equal(kv[0]?.blobCount, 3);

    const r2 = mapR2Bindings(cfg.stateDir, cfg.r2Buckets);
    assert.equal(r2.length, 1);
    assert.equal(r2[0]?.status, "mapped");
    assert.equal(r2[0]?.blobCount, 1);
  } finally {
    fx.cleanup();
  }
});
