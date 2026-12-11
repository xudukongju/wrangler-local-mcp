import path from "node:path";
import type {
  BindingSectionInventory,
  D1BindingConfig,
  KvBindingConfig,
  WranglerConfigSummary,
} from "../config/wrangler-config.js";
import type { PreflightCheckItem } from "./inspector.js";

interface BindingScope {
  scope: string;
  envName: string | null;
  bindings: BindingSectionInventory;
}

function normalizeId(value?: string): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function normalizeIdKey(value: string): string {
  return value.trim().toLowerCase();
}

function isProductionEnvName(envName: string | null): boolean {
  return envName !== null && /^(prod|production)$/i.test(envName.trim());
}

function isPreviewOrientedEnvName(envName: string | null): boolean {
  return envName !== null && /(preview|staging|stage|dev|qa|canary|sandbox|test)/i.test(envName.trim());
}

function formatScopeBinding(scope: string, binding: string): string {
  return scope === "top-level" ? binding : `${scope}.${binding}`;
}

function collectDuplicateBindings(
  scope: string,
  entries: Array<{ binding: string; primaryId?: string; previewId?: string }>,
  primaryField: string,
  previewField: string
): Array<{
  scope: string;
  id: string;
  bindings: string[];
  fields: string[];
  crossField: boolean;
}> {
  const byId = new Map<
    string,
    {
      rawId: string;
      entryIndices: Set<number>;
      bindings: string[];
      fields: Set<string>;
    }
  >();

  const record = (index: number, binding: string, field: string, rawId: string): void => {
    const key = normalizeIdKey(rawId);
    let bucket = byId.get(key);
    if (!bucket) {
      bucket = { rawId, entryIndices: new Set<number>(), bindings: [], fields: new Set<string>() };
      byId.set(key, bucket);
    }
    bucket.entryIndices.add(index);
    if (!bucket.bindings.includes(binding)) {
      bucket.bindings.push(binding);
    }
    bucket.fields.add(field);
  };

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const primary = normalizeId(entry.primaryId);
    const preview = normalizeId(entry.previewId);
    if (primary) {
      record(i, entry.binding, primaryField, primary);
    }
    if (preview && (!primary || normalizeIdKey(preview) !== normalizeIdKey(primary))) {
      record(i, entry.binding, previewField, preview);
    }
  }

  const duplicates: Array<{
    scope: string;
    id: string;
    bindings: string[];
    fields: string[];
    crossField: boolean;
  }> = [];

  for (const bucket of byId.values()) {
    if (bucket.entryIndices.size >= 2) {
      const fields = Array.from(bucket.fields).sort();
      duplicates.push({
        scope,
        id: bucket.rawId,
        bindings: bucket.bindings,
        fields,
        crossField: fields.length > 1,
      });
    }
  }

  return duplicates;
}

function checkKvScopes(
  scopes: BindingScope[],
  hasMultiEnv: boolean
): { checks: PreflightCheckItem[]; totalBindings: number; hadWarnOrFail: boolean } {
  const checks: PreflightCheckItem[] = [];
  const allKv: Array<{ scope: string; envName: string | null; item: KvBindingConfig }> = [];
  for (const s of scopes) {
    for (const item of s.bindings.kvNamespaces) {
      allKv.push({ scope: s.scope, envName: s.envName, item });
    }
  }

  if (allKv.length === 0) {
    return { checks, totalBindings: 0, hadWarnOrFail: false };
  }

  const anyKvHasPreviewId = allKv.some(({ item }) => Boolean(normalizeId(item.previewId)));

  const missingIdItems: Array<{
    scope: string;
    binding: string;
    hasPreviewId: boolean;
    missingBoth: boolean;
    inPreviewOrMultiEnvContext: boolean;
  }> = [];
  const sameIdItems: Array<{ scope: string; binding: string; id: string }> = [];
  const missingPreviewWarnItems: Array<{ scope: string; binding: string; id: string }> = [];
  const missingPreviewInfoItems: Array<{ scope: string; binding: string; id: string }> = [];

  for (const { scope, envName, item } of allKv) {
    const id = normalizeId(item.id);
    const previewId = normalizeId(item.previewId);
    const previewContext = hasMultiEnv || isPreviewOrientedEnvName(envName) || anyKvHasPreviewId;

    if (!id) {
      missingIdItems.push({
        scope,
        binding: item.binding,
        hasPreviewId: Boolean(previewId),
        missingBoth: !previewId,
        inPreviewOrMultiEnvContext: previewContext,
      });
      continue;
    }

    if (previewId && normalizeIdKey(id) === normalizeIdKey(previewId)) {
      sameIdItems.push({ scope, binding: item.binding, id });
      continue;
    }

    if (!previewId) {
      if (previewContext && !isProductionEnvName(envName)) {
        missingPreviewWarnItems.push({ scope, binding: item.binding, id });
      } else {
        missingPreviewInfoItems.push({ scope, binding: item.binding, id });
      }
    }
  }

  const duplicateItems = scopes.flatMap((s) =>
    collectDuplicateBindings(
      s.scope,
      s.bindings.kvNamespaces.map((k) => ({
        binding: k.binding,
        primaryId: k.id,
        previewId: k.previewId,
      })),
      "id",
      "preview_id"
    )
  );

  let hadWarnOrFail = false;

  if (missingIdItems.length > 0) {
    hadWarnOrFail = true;
    const labels = missingIdItems.map((i) => formatScopeBinding(i.scope, i.binding)).join(", ");
    const bothCount = missingIdItems.filter((i) => i.missingBoth).length;
    checks.push({
      id: "bindings.kv.missing_id",
      severity: "fail",
      category: "bindings",
      message: `${missingIdItems.length} KV namespace binding(s) missing required "id" (${labels})${bothCount > 0 ? ` — ${bothCount} also omit "preview_id"` : ""}; preview/production deploys can fail with Cloudflare error 10021.`,
      details: {
        items: missingIdItems,
        remediation:
          'Set a valid 32-hex "id" (and distinct "preview_id" for preview/remote dev) on each kv_namespaces binding.',
      },
    });
  }

  if (sameIdItems.length > 0) {
    hadWarnOrFail = true;
    const labels = sameIdItems.map((i) => formatScopeBinding(i.scope, i.binding)).join(", ");
    checks.push({
      id: "bindings.kv.same_id_and_preview_id",
      severity: "warn",
      category: "bindings",
      message: `${sameIdItems.length} KV namespace binding(s) set "preview_id" identical to "id" (${labels}); preview deploys and remote dev risk mutating production KV data or failing upload validation.`,
      details: {
        items: sameIdItems,
        remediation: 'Provision a separate KV namespace for previews and assign its ID to "preview_id".',
      },
    });
  }

  if (duplicateItems.length > 0) {
    hadWarnOrFail = true;
    const summary = duplicateItems
      .map((d) => `${d.scope}: [${d.bindings.join(", ")}] -> ${d.id}`)
      .join("; ");
    checks.push({
      id: "bindings.kv.duplicate_id",
      severity: "warn",
      category: "bindings",
      message: `${duplicateItems.length} KV namespace ID collision(s) across bindings (${summary}); bindings share storage and collide in local Miniflare state mapping.`,
      details: {
        collisions: duplicateItems,
        remediation: "Assign distinct KV namespace IDs to each binding unless shared state is strictly intentional.",
      },
    });
  }

  if (missingPreviewWarnItems.length > 0) {
    hadWarnOrFail = true;
    const labels = missingPreviewWarnItems.map((i) => formatScopeBinding(i.scope, i.binding)).join(", ");
    checks.push({
      id: "bindings.kv.missing_preview_id",
      severity: "warn",
      category: "bindings",
      message: `${missingPreviewWarnItems.length} KV namespace binding(s) omit "preview_id" in a multi-env/preview config (${labels}); preview deployments or remote dev lack isolated KV namespaces.`,
      details: {
        items: missingPreviewWarnItems,
        ...(missingPreviewInfoItems.length > 0 ? { productionEnvItems: missingPreviewInfoItems } : {}),
        remediation: 'Add a distinct "preview_id" to isolate preview deployments and wrangler dev --remote from production KV.',
      },
    });
  } else if (missingPreviewInfoItems.length > 0) {
    const labels = missingPreviewInfoItems.map((i) => formatScopeBinding(i.scope, i.binding)).join(", ");
    checks.push({
      id: "bindings.kv.missing_preview_id",
      severity: "info",
      category: "bindings",
      message: `${missingPreviewInfoItems.length} KV namespace binding(s) configure "id" without "preview_id" (${labels}); add a distinct "preview_id" before using preview deploys or wrangler dev --remote.`,
      details: {
        items: missingPreviewInfoItems,
      },
    });
  }

  return { checks, totalBindings: allKv.length, hadWarnOrFail };
}

function checkD1Scopes(
  scopes: BindingScope[],
  hasMultiEnv: boolean
): { checks: PreflightCheckItem[]; totalBindings: number; hadWarnOrFail: boolean } {
  const checks: PreflightCheckItem[] = [];
  const allD1: Array<{ scope: string; envName: string | null; item: D1BindingConfig }> = [];
  for (const s of scopes) {
    for (const item of s.bindings.d1Databases) {
      allD1.push({ scope: s.scope, envName: s.envName, item });
    }
  }

  if (allD1.length === 0) {
    return { checks, totalBindings: 0, hadWarnOrFail: false };
  }

  const anyD1HasPreviewId = allD1.some(({ item }) => Boolean(normalizeId(item.previewDatabaseId)));

  const missingIdItems: Array<{
    scope: string;
    binding: string;
    databaseName: string | null;
    hasPreviewDatabaseId: boolean;
  }> = [];
  const sameIdItems: Array<{ scope: string; binding: string; databaseId: string }> = [];
  const missingPreviewWarnItems: Array<{ scope: string; binding: string; databaseId: string }> = [];
  const missingPreviewInfoItems: Array<{ scope: string; binding: string; databaseId: string }> = [];

  for (const { scope, envName, item } of allD1) {
    const databaseId = normalizeId(item.databaseId);
    const previewDatabaseId = normalizeId(item.previewDatabaseId);
    const previewContext = hasMultiEnv || isPreviewOrientedEnvName(envName) || anyD1HasPreviewId;

    if (!databaseId) {
      missingIdItems.push({
        scope,
        binding: item.binding,
        databaseName: item.databaseName ?? null,
        hasPreviewDatabaseId: Boolean(previewDatabaseId),
      });
      continue;
    }

    if (previewDatabaseId && normalizeIdKey(databaseId) === normalizeIdKey(previewDatabaseId)) {
      sameIdItems.push({ scope, binding: item.binding, databaseId });
      continue;
    }

    if (!previewDatabaseId) {
      if (previewContext && !isProductionEnvName(envName)) {
        missingPreviewWarnItems.push({ scope, binding: item.binding, databaseId });
      } else {
        missingPreviewInfoItems.push({ scope, binding: item.binding, databaseId });
      }
    }
  }

  const duplicateItems = scopes.flatMap((s) =>
    collectDuplicateBindings(
      s.scope,
      s.bindings.d1Databases.map((d) => ({
        binding: d.binding,
        primaryId: d.databaseId,
        previewId: d.previewDatabaseId,
      })),
      "database_id",
      "preview_database_id"
    )
  );

  let hadWarnOrFail = false;

  if (missingIdItems.length > 0) {
    hadWarnOrFail = true;
    const labels = missingIdItems.map((i) => formatScopeBinding(i.scope, i.binding)).join(", ");
    checks.push({
      id: "bindings.d1.missing_database_id",
      severity: "fail",
      category: "bindings",
      message: `${missingIdItems.length} D1 database binding(s) missing required "database_id" (${labels}); deployments and deterministic local SQLite mapping require a database_id.`,
      details: {
        items: missingIdItems,
        remediation: 'Add "database_id" (and a separate "preview_database_id" for preview isolation) to each d1_databases entry.',
      },
    });
  }

  if (sameIdItems.length > 0) {
    hadWarnOrFail = true;
    const labels = sameIdItems.map((i) => formatScopeBinding(i.scope, i.binding)).join(", ");
    checks.push({
      id: "bindings.d1.same_id_and_preview_id",
      severity: "warn",
      category: "bindings",
      message: `${sameIdItems.length} D1 database binding(s) set "preview_database_id" identical to "database_id" (${labels}); preview deployments and remote dev will target the production D1 database.`,
      details: {
        items: sameIdItems,
        remediation: 'Create a dedicated preview D1 database and assign its UUID to "preview_database_id".',
      },
    });
  }

  if (duplicateItems.length > 0) {
    hadWarnOrFail = true;
    const summary = duplicateItems
      .map((d) => `${d.scope}: [${d.bindings.join(", ")}] -> ${d.id}`)
      .join("; ");
    checks.push({
      id: "bindings.d1.duplicate_database_id",
      severity: "warn",
      category: "bindings",
      message: `${duplicateItems.length} D1 database ID collision(s) across bindings (${summary}); multiple bindings reference the same D1 database and collide in local Miniflare mapping.`,
      details: {
        collisions: duplicateItems,
        remediation: "Give each D1 binding its own database_id / preview_database_id to avoid cross-binding migration and state collisions.",
      },
    });
  }

  if (missingPreviewWarnItems.length > 0) {
    hadWarnOrFail = true;
    const labels = missingPreviewWarnItems.map((i) => formatScopeBinding(i.scope, i.binding)).join(", ");
    checks.push({
      id: "bindings.d1.missing_preview_database_id",
      severity: "warn",
      category: "bindings",
      message: `${missingPreviewWarnItems.length} D1 database binding(s) configure production "database_id" without "preview_database_id" (${labels}); preview deployments lack isolated D1 state.`,
      details: {
        items: missingPreviewWarnItems,
        ...(missingPreviewInfoItems.length > 0 ? { productionEnvItems: missingPreviewInfoItems } : {}),
        remediation: 'Set a separate "preview_database_id" on each D1 binding used in preview/staging workflows.',
      },
    });
  } else if (missingPreviewInfoItems.length > 0) {
    const labels = missingPreviewInfoItems.map((i) => formatScopeBinding(i.scope, i.binding)).join(", ");
    checks.push({
      id: "bindings.d1.missing_preview_database_id",
      severity: "info",
      category: "bindings",
      message: `${missingPreviewInfoItems.length} D1 database binding(s) configure "database_id" without "preview_database_id" (${labels}); add a distinct "preview_database_id" for preview isolation.`,
      details: {
        items: missingPreviewInfoItems,
      },
    });
  }

  return { checks, totalBindings: allD1.length, hadWarnOrFail };
}

function uniqueNames(names: string[]): string[] {
  return Array.from(new Set(names));
}

function checkEnvBindingDrift(
  config: WranglerConfigSummary,
  targetEnvs: string[]
): PreflightCheckItem[] {
  const top = config.topLevelBindings;
  const topD1 = uniqueNames(top.d1Databases.map((b) => b.binding));
  const topKv = uniqueNames(top.kvNamespaces.map((b) => b.binding));
  const topR2 = uniqueNames(top.r2Buckets.map((b) => b.binding));
  const topDo = uniqueNames(top.durableObjects.map((b) => b.name));

  const totalTopLevelBindings = topD1.length + topKv.length + topR2.length + topDo.length;
  if (totalTopLevelBindings === 0 || targetEnvs.length === 0) {
    return [];
  }

  const checks: PreflightCheckItem[] = [];
  let driftEnvCount = 0;

  for (const envName of targetEnvs) {
    const envSection = config.envBindings[envName];
    if (!envSection) {
      continue;
    }

    const envD1Set = new Set(envSection.d1Databases.map((b) => b.binding));
    const envKvSet = new Set(envSection.kvNamespaces.map((b) => b.binding));
    const envR2Set = new Set(envSection.r2Buckets.map((b) => b.binding));
    const envDoSet = new Set(envSection.durableObjects.map((b) => b.name));

    const missingD1 = topD1.filter((name) => !envD1Set.has(name));
    const missingKv = topKv.filter((name) => !envKvSet.has(name));
    const missingR2 = topR2.filter((name) => !envR2Set.has(name));
    const missingDo = topDo.filter((name) => !envDoSet.has(name));

    const missingCount = missingD1.length + missingKv.length + missingR2.length + missingDo.length;
    if (missingCount === 0) {
      continue;
    }

    driftEnvCount += 1;
    const missingBindings: Record<string, string[]> = {};
    const omittedSections: string[] = [];
    const summaryParts: string[] = [];

    if (missingD1.length > 0) {
      missingBindings["d1_databases"] = missingD1;
      summaryParts.push(`d1_databases=[${missingD1.join(", ")}]`);
      if (envSection.d1Databases.length === 0) {
        omittedSections.push("d1_databases");
      }
    }
    if (missingKv.length > 0) {
      missingBindings["kv_namespaces"] = missingKv;
      summaryParts.push(`kv_namespaces=[${missingKv.join(", ")}]`);
      if (envSection.kvNamespaces.length === 0) {
        omittedSections.push("kv_namespaces");
      }
    }
    if (missingR2.length > 0) {
      missingBindings["r2_buckets"] = missingR2;
      summaryParts.push(`r2_buckets=[${missingR2.join(", ")}]`);
      if (envSection.r2Buckets.length === 0) {
        omittedSections.push("r2_buckets");
      }
    }
    if (missingDo.length > 0) {
      missingBindings["durable_objects"] = missingDo;
      summaryParts.push(`durable_objects=[${missingDo.join(", ")}]`);
      if (envSection.durableObjects.length === 0) {
        omittedSections.push("durable_objects");
      }
    }

    checks.push({
      id: `env.binding_drift.${envName}`,
      severity: "warn",
      category: "bindings",
      message: `Named environment "env.${envName}" omits ${missingCount} top-level binding(s) that Wrangler does not inherit automatically: ${summaryParts.join(", ")}.`,
      details: {
        env: envName,
        missingCount,
        omittedSections,
        missingBindings,
        remediation: `Wrangler does not inherit kv_namespaces, d1_databases, r2_buckets, or durable_objects into env.${envName}. Re-declare the required bindings under env.${envName} with environment-specific IDs.`,
      },
    });
  }

  if (driftEnvCount === 0) {
    checks.push({
      id: "env.bindings_aligned",
      severity: "ok",
      category: "bindings",
      message: `All ${targetEnvs.length} named environment(s) explicitly declare top-level non-inheritable bindings.`,
      details: {
        environments: targetEnvs,
      },
    });
  }

  return checks;
}

/**
 * Pure static preflight rules for Cloudflare Wrangler binding configuration:
 * 1. KV namespace binding IDs & preview_id isolation (workers-sdk#16775 / error 10021)
 * 2. D1 database_id / preview_database_id isolation & collisions (workers-sdk#17476)
 * 3. Wrangler env.<name> non-inheritable binding drift (kv_namespaces, d1_databases, r2_buckets, durable_objects)
 */
export function analyzeBindingPreflight(
  config: WranglerConfigSummary,
  options: { env?: string } = {}
): PreflightCheckItem[] {
  if (!config.configPath || config.parseError) {
    return [];
  }

  const requestedEnv = options.env?.trim();
  if (requestedEnv && !config.environments.includes(requestedEnv)) {
    return [
      {
        id: "config.unknown_env",
        severity: "fail",
        category: "config",
        message: `Target environment "env.${requestedEnv}" is not defined in ${path.basename(config.configPath)} (available: ${config.environments.join(", ") || "none"}).`,
        details: {
          requestedEnv,
          availableEnvironments: config.environments,
        },
      },
    ];
  }

  const scopes: BindingScope[] = requestedEnv
    ? [
        {
          scope: `env.${requestedEnv}`,
          envName: requestedEnv,
          bindings: config.envBindings[requestedEnv]!,
        },
      ]
    : [
        {
          scope: "top-level",
          envName: null,
          bindings: config.topLevelBindings,
        },
        ...config.environments.map((envName) => ({
          scope: `env.${envName}`,
          envName,
          bindings: config.envBindings[envName]!,
        })),
      ];

  const hasMultiEnv = config.environments.length > 0 || Boolean(requestedEnv);
  const kvResult = checkKvScopes(scopes, hasMultiEnv);
  const d1Result = checkD1Scopes(scopes, hasMultiEnv);
  const targetEnvs = requestedEnv ? [requestedEnv] : config.environments;
  const envDriftChecks = checkEnvBindingDrift(config, targetEnvs);

  const checks: PreflightCheckItem[] = [...kvResult.checks, ...d1Result.checks];

  if (
    kvResult.totalBindings + d1Result.totalBindings > 0 &&
    !kvResult.hadWarnOrFail &&
    !d1Result.hadWarnOrFail
  ) {
    checks.push({
      id: "bindings.config_valid",
      severity: "ok",
      category: "bindings",
      message: `All ${kvResult.totalBindings} KV and ${d1Result.totalBindings} D1 binding(s) have valid required IDs and no collisions.`,
      details: {
        kvCount: kvResult.totalBindings,
        d1Count: d1Result.totalBindings,
      },
    });
  }

  checks.push(...envDriftChecks);
  return checks;
}
