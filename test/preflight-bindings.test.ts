import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { preflightCheck } from "../src/state/inspector.js";

function withTempWorker(
  configFile: "wrangler.jsonc" | "wrangler.json" | "wrangler.toml",
  configContent: string,
  extraFiles: Record<string, string> = {}
): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wrangler-preflight-bindings-"));
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "index.ts"), "export default { fetch() { return new Response('ok'); } };\n");
  fs.writeFileSync(path.join(dir, configFile), configContent);
  for (const [rel, body] of Object.entries(extraFiles)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function assertUniqueCheckIds(checks: Array<{ id: string }>): void {
  const ids = checks.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length, `Duplicate check IDs detected: ${ids.join(", ")}`);
}

test("KV preflight catches missing id (10021 risk), identical id/preview_id, duplicate ids, and missing preview_id", async () => {
  const fx = withTempWorker(
    "wrangler.jsonc",
    `{
      "name": "kv-risks-worker",
      "main": "src/index.ts",
      "compatibility_date": "2026-01-15",
      "kv_namespaces": [
        { "binding": "BROKEN_KV" },
        { "binding": "PREVIEW_ONLY_KV", "preview_id": "11111111111111111111111111111111" },
        { "binding": "SAME_KV", "id": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "preview_id": "  AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA  " },
        { "binding": "DUP_A", "id": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "preview_id": "cccccccccccccccccccccccccccccccc" },
        { "binding": "DUP_B", "id": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "preview_id": "dddddddddddddddddddddddddddddddd" },
        { "binding": "CROSS_COLLIDE", "id": "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", "preview_id": "cccccccccccccccccccccccccccccccc" },
        { "binding": "NO_PREVIEW_KV", "id": "ffffffffffffffffffffffffffffffff" }
      ]
    }`
  );

  try {
    const report = await preflightCheck(fx.dir, { probeExplorer: false });
    assertUniqueCheckIds(report.checks);
    assert.equal(report.status, "fail");

    const missingId = report.checks.find((c) => c.id === "bindings.kv.missing_id");
    assert.ok(missingId, "Expected bindings.kv.missing_id check");
    assert.equal(missingId.severity, "fail");
    assert.equal(missingId.category, "bindings");
    const missingItems = missingId.details?.["items"] as Array<{ binding: string; missingBoth: boolean; hasPreviewId: boolean }>;
    assert.equal(missingItems.length, 2);
    assert.equal(missingItems.find((i) => i.binding === "BROKEN_KV")?.missingBoth, true);
    assert.equal(missingItems.find((i) => i.binding === "PREVIEW_ONLY_KV")?.hasPreviewId, true);

    const sameId = report.checks.find((c) => c.id === "bindings.kv.same_id_and_preview_id");
    assert.ok(sameId, "Expected bindings.kv.same_id_and_preview_id check");
    assert.equal(sameId.severity, "warn");
    const sameItems = sameId.details?.["items"] as Array<{ binding: string }>;
    assert.deepEqual(
      sameItems.map((i) => i.binding),
      ["SAME_KV"]
    );

    const dupId = report.checks.find((c) => c.id === "bindings.kv.duplicate_id");
    assert.ok(dupId, "Expected bindings.kv.duplicate_id check");
    assert.equal(dupId.severity, "warn");
    const collisions = dupId.details?.["collisions"] as Array<{ id: string; bindings: string[] }>;
    assert.ok(collisions.some((c) => c.bindings.includes("DUP_A") && c.bindings.includes("DUP_B")));
    assert.ok(collisions.some((c) => c.bindings.includes("DUP_A") && c.bindings.includes("CROSS_COLLIDE")));

    // Mixed preview_id usage elevates NO_PREVIEW_KV to warn
    const missingPreview = report.checks.find((c) => c.id === "bindings.kv.missing_preview_id");
    assert.ok(missingPreview, "Expected bindings.kv.missing_preview_id check");
    assert.equal(missingPreview.severity, "warn");
    const previewItems = missingPreview.details?.["items"] as Array<{ binding: string }>;
    assert.deepEqual(
      previewItems.map((i) => i.binding),
      ["NO_PREVIEW_KV"]
    );
  } finally {
    fx.cleanup();
  }
});

test("D1 preflight catches missing database_id, same database_id/preview_database_id, duplicate/cross collisions, and missing preview isolation", async () => {
  const fx = withTempWorker(
    "wrangler.jsonc",
    `{
      "name": "d1-risks-worker",
      "main": "src/index.ts",
      "compatibility_date": "2026-01-15",
      "d1_databases": [
        { "binding": "NO_ID_DB", "database_name": "unlinked" },
        { "binding": "SAME_DB", "database_name": "same", "database_id": "11111111-2222-3333-4444-555555555555", "preview_database_id": "11111111-2222-3333-4444-555555555555" },
        { "binding": "PRIMARY_DB", "database_name": "primary", "database_id": "aaaaaaaa-1111-2222-3333-444444444444", "preview_database_id": "bbbbbbbb-1111-2222-3333-444444444444" },
        { "binding": "CLONE_DB", "database_name": "clone", "database_id": "aaaaaaaa-1111-2222-3333-444444444444", "preview_database_id": "cccccccc-1111-2222-3333-444444444444" },
        { "binding": "CROSS_DB", "database_name": "cross", "database_id": "dddddddd-1111-2222-3333-444444444444", "preview_database_id": "aaaaaaaa-1111-2222-3333-444444444444" },
        { "binding": "PROD_ONLY_DB", "database_name": "prod-only", "database_id": "eeeeeeee-1111-2222-3333-444444444444" }
      ]
    }`
  );

  try {
    const report = await preflightCheck(fx.dir, { probeExplorer: false });
    assertUniqueCheckIds(report.checks);
    assert.equal(report.status, "fail");

    const missingId = report.checks.find((c) => c.id === "bindings.d1.missing_database_id");
    assert.ok(missingId);
    assert.equal(missingId.severity, "fail");
    const missingItems = missingId.details?.["items"] as Array<{ binding: string }>;
    assert.deepEqual(
      missingItems.map((i) => i.binding),
      ["NO_ID_DB"]
    );

    const sameId = report.checks.find((c) => c.id === "bindings.d1.same_id_and_preview_id");
    assert.ok(sameId);
    assert.equal(sameId.severity, "warn");
    const sameItems = sameId.details?.["items"] as Array<{ binding: string }>;
    assert.deepEqual(
      sameItems.map((i) => i.binding),
      ["SAME_DB"]
    );

    const dupId = report.checks.find((c) => c.id === "bindings.d1.duplicate_database_id");
    assert.ok(dupId);
    assert.equal(dupId.severity, "warn");
    const collisions = dupId.details?.["collisions"] as Array<{ bindings: string[]; crossField: boolean }>;
    assert.equal(collisions.length, 1);
    assert.deepEqual(collisions[0]?.bindings, ["PRIMARY_DB", "CLONE_DB", "CROSS_DB"]);
    assert.equal(collisions[0]?.crossField, true);

    const missingPreview = report.checks.find((c) => c.id === "bindings.d1.missing_preview_database_id");
    assert.ok(missingPreview);
    assert.equal(missingPreview.severity, "warn");
    const previewItems = missingPreview.details?.["items"] as Array<{ binding: string }>;
    assert.deepEqual(
      previewItems.map((i) => i.binding),
      ["PROD_ONLY_DB"]
    );
  } finally {
    fx.cleanup();
  }
});

test("single-env config without preview IDs emits informational hints without degrading status to warn", async () => {
  const fx = withTempWorker(
    "wrangler.jsonc",
    `{
      "name": "simple-single-env",
      "main": "src/index.ts",
      "compatibility_date": "2026-01-15",
      "kv_namespaces": [
        { "binding": "CACHE_KV", "id": "abcdef0123456789abcdef0123456789" }
      ],
      "d1_databases": [
        { "binding": "APP_DB", "database_name": "app", "database_id": "11111111-2222-3333-4444-555555555555" }
      ]
    }`
  );

  try {
    const report = await preflightCheck(fx.dir, { probeExplorer: false });
    assertUniqueCheckIds(report.checks);
    assert.equal(report.status, "pass");
    assert.equal(report.summary.warn, 0);
    assert.equal(report.summary.fail, 0);
    assert.equal(report.checks.find((c) => c.id === "bindings.kv.missing_preview_id")?.severity, "info");
    assert.equal(report.checks.find((c) => c.id === "bindings.d1.missing_preview_database_id")?.severity, "info");
    assert.equal(report.checks.find((c) => c.id === "bindings.config_valid")?.severity, "ok");
  } finally {
    fx.cleanup();
  }
});

test("named env non-inheritable binding drift catches omitted sections and partial binding omissions in TOML and JSONC", async () => {
  const fx = withTempWorker(
    "wrangler.toml",
    `
name = "multi-env-drift"
main = "src/index.ts"
compatibility_date = "2026-01-15"

[[kv_namespaces]]
binding = "CACHE_KV"
id = "11111111111111111111111111111111"
preview_id = "22222222222222222222222222222222"

[[d1_databases]]
binding = "APP_DB"
database_name = "app"
database_id = "aaaaaaaa-1111-2222-3333-444444444444"
preview_database_id = "bbbbbbbb-1111-2222-3333-444444444444"

[[d1_databases]]
binding = "AUDIT_DB"
database_name = "audit"
database_id = "cccccccc-1111-2222-3333-444444444444"
preview_database_id = "dddddddd-1111-2222-3333-444444444444"

[[r2_buckets]]
binding = "MEDIA_BUCKET"
bucket_name = "media-prod"

[durable_objects]
bindings = [
  { name = "ROOM_HUB", class_name = "RoomHub" },
]

[env.staging]
name = "multi-env-drift-staging"

[[env.staging.d1_databases]]
binding = "APP_DB"
database_name = "app-staging"
database_id = "eeeeeeee-1111-2222-3333-444444444444"
preview_database_id = "ffffffff-1111-2222-3333-444444444444"

[env.preview]
name = "multi-env-drift-preview"

[[env.preview.kv_namespaces]]
binding = "CACHE_KV"
`
  );

  try {
    // 1. Default preflight inspects top-level + all named environments
    const report = await preflightCheck(fx.dir, { probeExplorer: false });
    assertUniqueCheckIds(report.checks);
    assert.equal(report.status, "fail");

    // env.preview declared CACHE_KV without id -> caught even without --env preview
    const kvMissing = report.checks.find((c) => c.id === "bindings.kv.missing_id");
    assert.ok(kvMissing);
    assert.equal(kvMissing.severity, "fail");
    const kvItems = kvMissing.details?.["items"] as Array<{ scope: string; binding: string }>;
    assert.deepEqual(kvItems.map((i) => `${i.scope}.${i.binding}`), ["env.preview.CACHE_KV"]);

    // env.staging partially declared APP_DB but omitted AUDIT_DB + kv_namespaces + r2_buckets + durable_objects
    const stagingDrift = report.checks.find((c) => c.id === "env.binding_drift.staging");
    assert.ok(stagingDrift);
    assert.equal(stagingDrift.severity, "warn");
    assert.deepEqual(stagingDrift.details?.["missingBindings"], {
      d1_databases: ["AUDIT_DB"],
      kv_namespaces: ["CACHE_KV"],
      r2_buckets: ["MEDIA_BUCKET"],
      durable_objects: ["ROOM_HUB"],
    });
    assert.deepEqual(stagingDrift.details?.["omittedSections"], [
      "kv_namespaces",
      "r2_buckets",
      "durable_objects",
    ]);

    // env.preview declared CACHE_KV but omitted d1_databases, r2_buckets, durable_objects
    const previewDrift = report.checks.find((c) => c.id === "env.binding_drift.preview");
    assert.ok(previewDrift);
    assert.equal(previewDrift.severity, "warn");
    assert.deepEqual(previewDrift.details?.["missingBindings"], {
      d1_databases: ["APP_DB", "AUDIT_DB"],
      r2_buckets: ["MEDIA_BUCKET"],
      durable_objects: ["ROOM_HUB"],
    });

    // 2. Targeted --env staging inspects only staging
    const stagingOnly = await preflightCheck(fx.dir, { env: "staging", probeExplorer: false });
    assertUniqueCheckIds(stagingOnly.checks);
    assert.equal(stagingOnly.status, "warn");
    assert.ok(stagingOnly.checks.some((c) => c.id === "env.binding_drift.staging"));
    assert.ok(!stagingOnly.checks.some((c) => c.id === "env.binding_drift.preview"));
    assert.ok(!stagingOnly.checks.some((c) => c.id === "bindings.kv.missing_id"));

    // 3. Unknown --env fails explicitly
    const unknownEnv = await preflightCheck(fx.dir, { env: "does-not-exist", probeExplorer: false });
    assert.equal(unknownEnv.status, "fail");
    const unknownCheck = unknownEnv.checks.find((c) => c.id === "config.unknown_env");
    assert.ok(unknownCheck);
    assert.equal(unknownCheck.severity, "fail");
  } finally {
    fx.cleanup();
  }
});

test("clean single-env and aligned multi-env configs pass with zero binding warnings and preserve .dev.vars secret safety", async () => {
  const sentinel = "SUPER_SECRET_PREFLIGHT_SENTINEL_991122";
  const fx = withTempWorker(
    "wrangler.toml",
    `
name = "clean-multi-env"
main = "src/index.ts"
compatibility_date = "2026-01-15"

[[kv_namespaces]]
binding = "CACHE_KV"
id = "11111111111111111111111111111111"
preview_id = "22222222222222222222222222222222"

[[d1_databases]]
binding = "APP_DB"
database_name = "app"
database_id = "aaaaaaaa-1111-2222-3333-444444444444"
preview_database_id = "bbbbbbbb-1111-2222-3333-444444444444"

[[r2_buckets]]
binding = "MEDIA_BUCKET"
bucket_name = "media-dev"

[durable_objects]
bindings = [
  { name = "ROOM_HUB", class_name = "RoomHub" },
]

[env.staging]
name = "clean-multi-env-staging"

[[env.staging.kv_namespaces]]
binding = "CACHE_KV"
id = "33333333333333333333333333333333"
preview_id = "44444444444444444444444444444444"

[[env.staging.d1_databases]]
binding = "APP_DB"
database_name = "app-staging"
database_id = "cccccccc-1111-2222-3333-444444444444"
preview_database_id = "dddddddd-1111-2222-3333-444444444444"

[[env.staging.r2_buckets]]
binding = "MEDIA_BUCKET"
bucket_name = "media-staging"

[env.staging.durable_objects]
bindings = [
  { name = "ROOM_HUB", class_name = "RoomHub" },
]

[env.production]
name = "clean-multi-env-prod"

[[env.production.kv_namespaces]]
binding = "CACHE_KV"
id = "55555555555555555555555555555555"

[[env.production.d1_databases]]
binding = "APP_DB"
database_name = "app-prod"
database_id = "eeeeeeee-1111-2222-3333-444444444444"

[[env.production.r2_buckets]]
binding = "MEDIA_BUCKET"
bucket_name = "media-prod"

[[env.production.durable_objects.bindings]]
name = "ROOM_HUB"
class_name = "RoomHub"
`,
    {
      ".dev.vars": `API_TOKEN=${sentinel}\n`,
    }
  );

  try {
    const beforeFiles = fs.readdirSync(fx.dir).sort();
    const report = await preflightCheck(fx.dir, { probeExplorer: false });
    const afterFiles = fs.readdirSync(fx.dir).sort();

    assert.deepEqual(afterFiles, beforeFiles, "preflightCheck must not write files into project directory");
    assert.ok(!JSON.stringify(report).includes(sentinel), "preflightCheck must never leak .dev.vars secret values");

    assertUniqueCheckIds(report.checks);
    assert.equal(report.status, "pass");
    assert.equal(report.summary.warn, 0);
    assert.equal(report.summary.fail, 0);
    assert.equal(report.checks.find((c) => c.id === "bindings.config_valid")?.severity, "ok");
    assert.equal(report.checks.find((c) => c.id === "env.bindings_aligned")?.severity, "ok");
    assert.ok(!report.checks.some((c) => c.id.startsWith("env.binding_drift.")));
  } finally {
    fx.cleanup();
  }
});
