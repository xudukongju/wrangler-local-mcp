import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertExistingDirectory, loadWranglerProject } from "../config/wrangler-config.js";
import { inspectD1, inspectDo, listKv, listR2, queryLocalTraces } from "./inspector.js";

const SNAPSHOT_ROOT_DIR = ".wrangler-local-mcp/snapshots";
const SAFE_SNAPSHOT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function assertPathWithin(baseDir: string, targetPath: string): string {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const prefix = resolvedBase.endsWith(path.sep) ? resolvedBase : `${resolvedBase}${path.sep}`;
  if (!resolvedTarget.startsWith(prefix)) {
    throw new Error(`Snapshot path escapes root directory: ${targetPath}`);
  }
  return resolvedTarget;
}

function assertSafeSnapshotIdentifier(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..") ||
    trimmed.includes("\0") ||
    !SAFE_SNAPSHOT_ID_RE.test(trimmed)
  ) {
    throw new Error(
      `Invalid snapshot identifier '${raw}': only ASCII letters, digits, '_' and '-' (1-128 chars) are allowed.`
    );
  }
  return trimmed;
}

export interface SnapshotFileRecord {
  relativePath: string;
  sizeBytes: number;
  sha256: string;
}

export interface StateFingerprint {
  capturedAt: string;
  d1: Record<
    string,
    {
      binding: string | null;
      status: string;
      walBytes: number;
      tables: Record<string, { rowCount: number; schemaHash: string }>;
      appliedMigrations: string[];
    }
  >;
  kv: Record<
    string,
    {
      binding: string | null;
      status: string;
      entries: Record<string, { blobId: string; expiration: number | null; blobBytes: number | null }>;
    }
  >;
  r2: Record<
    string,
    {
      binding: string | null;
      status: string;
      objects: Record<string, { etag: string | null; size: number | null; version: string | null }>;
    }
  >;
  durableObjects: Record<
    string,
    {
      binding: string | null;
      className: string | null;
      pendingAlarmCount: number;
      instances: Record<
        string,
        {
          name: string | null;
          walBytes: number;
          businessTables: Record<string, number>;
          kvKeys: string[];
        }
      >;
    }
  >;
  observability: {
    stores: number;
    totalSpans: number;
    totalLogs: number;
    errorSpans: number;
    totalWalBytes: number;
  };
}

export interface SnapshotManifest {
  id: string;
  label: string | null;
  createdAt: string;
  projectDir: string;
  stateDir: string;
  copiedFiles: SnapshotFileRecord[];
  totalCopiedBytes: number;
  fingerprint: StateFingerprint;
}

export interface SnapshotSummary {
  id: string;
  label: string | null;
  createdAt: string;
  fileCount: number;
  totalCopiedBytes: number;
  snapshotDir: string;
}

export interface StateDiffResult {
  projectDir: string;
  from: { id: string; label: string | null; capturedAt: string };
  to: { id: string; label: string | null; capturedAt: string };
  hasChanges: boolean;
  d1: Array<{
    storeKey: string;
    binding: string | null;
    addedTables: string[];
    removedTables: string[];
    schemaChangedTables: string[];
    rowDeltas: Record<string, { before: number; after: number; delta: number }>;
    addedMigrations: string[];
  }>;
  kv: Array<{
    storeKey: string;
    binding: string | null;
    addedKeys: string[];
    removedKeys: string[];
    changedKeys: string[];
  }>;
  r2: Array<{
    storeKey: string;
    binding: string | null;
    addedKeys: string[];
    removedKeys: string[];
    changedKeys: string[];
  }>;
  durableObjects: Array<{
    namespaceDir: string;
    addedInstances: string[];
    removedInstances: string[];
    alarmDelta: { before: number; after: number; delta: number };
    instanceChanges: Array<{
      objectId: string;
      name: string | null;
      addedKvKeys: string[];
      removedKvKeys: string[];
      tableRowDeltas: Record<string, { before: number; after: number; delta: number }>;
    }>;
  }>;
  observability: {
    spanDelta: number;
    logDelta: number;
    errorSpanDelta: number;
    walBytesDelta: number;
  };
}

function sha256File(filePath: string): string {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function sha256Text(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function sanitizeLabel(label?: string): string | null {
  if (!label) return null;
  const cleaned = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return cleaned.length > 0 ? cleaned : null;
}

function collectStateTriplets(stateDir: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(stateDir)) {
    return results;
  }

  function walk(current: string): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }

    for (const ent of entries) {
      const full = path.join(current, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && ent.name.endsWith(".sqlite")) {
        // Always collect the atomic SQLite triplet (.sqlite, -wal, -shm) together
        results.push(full);
        if (fs.existsSync(`${full}-wal`)) {
          results.push(`${full}-wal`);
        }
        if (fs.existsSync(`${full}-shm`)) {
          results.push(`${full}-shm`);
        }
      }
    }
  }

  walk(stateDir);
  return results.sort();
}

export function captureLiveFingerprint(dir: string): StateFingerprint {
  const d1Result = inspectD1(dir);
  const kvResult = listKv(dir, { limit: 1000 });
  const r2Result = listR2(dir, { limit: 1000 });
  const doResult = inspectDo(dir, { includeKvValues: true, kvLimit: 500 });
  const obsResult = queryLocalTraces(dir, { limit: 1, includeLogs: false });

  const d1: StateFingerprint["d1"] = {};
  for (const db of d1Result.databases) {
    const key = db.binding ?? db.sqlite?.objectId ?? "unknown";
    const tables: Record<string, { rowCount: number; schemaHash: string }> = {};
    for (const t of db.tables) {
      tables[t.name] = {
        rowCount: t.rowCount,
        schemaHash: sha256Text(t.sql ?? JSON.stringify(t.columns)),
      };
    }
    d1[key] = {
      binding: db.binding,
      status: db.status,
      walBytes: db.sqlite?.walBytes ?? 0,
      tables,
      appliedMigrations: db.appliedMigrations.map((m) => String(m.name ?? m.id ?? "")),
    };
  }

  const kv: StateFingerprint["kv"] = {};
  for (const ns of kvResult.namespaces) {
    const key = ns.binding ?? ns.matchedIdentifier ?? ns.sqlite?.objectId ?? "unknown";
    const entries: Record<string, { blobId: string; expiration: number | null; blobBytes: number | null }> = {};
    for (const e of ns.entries) {
      entries[e.key] = {
        blobId: e.blobId,
        expiration: e.expiration,
        blobBytes: e.blobBytes,
      };
    }
    kv[key] = {
      binding: ns.binding,
      status: ns.status,
      entries,
    };
  }

  const r2: StateFingerprint["r2"] = {};
  for (const b of r2Result.buckets) {
    const key = b.binding ?? b.matchedIdentifier ?? b.sqlite?.objectId ?? "unknown";
    const objects: Record<string, { etag: string | null; size: number | null; version: string | null }> = {};
    for (const obj of b.objects) {
      objects[obj.key] = {
        etag: obj.etag,
        size: obj.size,
        version: obj.version,
      };
    }
    r2[key] = {
      binding: b.binding,
      status: b.status,
      objects,
    };
  }

  const durableObjects: StateFingerprint["durableObjects"] = {};
  for (const ns of doResult.namespaces) {
    const instances: StateFingerprint["durableObjects"][string]["instances"] = {};
    for (const inst of ns.instances) {
      const businessTables: Record<string, number> = {};
      for (const t of inst.businessTables) {
        businessTables[t.name] = t.rowCount;
      }
      instances[inst.objectId] = {
        name: inst.name,
        walBytes: inst.sqlite.walBytes,
        businessTables,
        kvKeys: inst.kvEntries.map((k) => k.key).sort(),
      };
    }
    durableObjects[ns.namespaceDir] = {
      binding: ns.binding,
      className: ns.className,
      pendingAlarmCount: ns.pendingAlarms.length,
      instances,
    };
  }

  const observability = {
    stores: obsResult.stores.length,
    totalSpans: obsResult.stores.reduce((s, st) => s + st.totalSpans, 0),
    totalLogs: obsResult.stores.reduce((s, st) => s + st.totalLogs, 0),
    errorSpans: obsResult.stores.reduce((s, st) => s + st.errorSpans, 0),
    totalWalBytes: obsResult.stores.reduce((s, st) => s + st.sqlite.walBytes, 0),
  };

  return {
    capturedAt: new Date().toISOString(),
    d1,
    kv,
    r2,
    durableObjects,
    observability,
  };
}

/**
 * Create a safe point-in-time snapshot of `.wrangler/state/v3` by reading it strictly read-only
 * and copying SQLite + WAL + SHM triplets plus a structural fingerprint into `.wrangler-local-mcp/snapshots/<id>/`.
 */
export function createSnapshot(
  dir: string,
  options: { label?: string } = {}
): { snapshotDir: string; manifest: SnapshotManifest } {
  const config = loadWranglerProject(dir);
  if (!config.hasStateDir) {
    throw new Error(`No .wrangler/state/v3 directory found in ${config.projectDir}.`);
  }

  const now = new Date();
  const stamp = now.toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 19);
  const rand = crypto.randomBytes(3).toString("hex");
  const cleanLabel = sanitizeLabel(options.label);
  const id = cleanLabel ? `${stamp}_${cleanLabel}_${rand}` : `${stamp}_${rand}`;

  const snapshotsRoot = path.resolve(config.projectDir, SNAPSHOT_ROOT_DIR);
  const safeId = assertSafeSnapshotIdentifier(id);
  const snapshotDir = assertPathWithin(snapshotsRoot, path.resolve(snapshotsRoot, safeId));
  const copiedStateRoot = assertPathWithin(snapshotDir, path.resolve(snapshotDir, "state"));
  fs.mkdirSync(copiedStateRoot, { recursive: true });

  const tripletFiles = collectStateTriplets(config.stateDir);
  const copiedFiles: SnapshotFileRecord[] = [];
  let totalCopiedBytes = 0;

  for (const srcPath of tripletFiles) {
    const rel = path.relative(config.stateDir, srcPath);
    const destPath = assertPathWithin(copiedStateRoot, path.resolve(copiedStateRoot, rel));
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.copyFileSync(srcPath, destPath);
    const stat = fs.statSync(destPath);
    totalCopiedBytes += stat.size;
    copiedFiles.push({
      relativePath: rel,
      sizeBytes: stat.size,
      sha256: sha256File(destPath),
    });
  }

  const fingerprint = captureLiveFingerprint(config.projectDir);
  const manifest: SnapshotManifest = {
    id: safeId,
    label: cleanLabel,
    createdAt: now.toISOString(),
    projectDir: config.projectDir,
    stateDir: config.stateDir,
    copiedFiles,
    totalCopiedBytes,
    fingerprint,
  };

  const manifestFile = assertPathWithin(snapshotDir, path.resolve(snapshotDir, "manifest.json"));
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  return { snapshotDir, manifest };
}

export function listSnapshots(dir: string): SnapshotSummary[] {
  const projectDir = assertExistingDirectory(dir);
  const snapshotsRoot = path.resolve(projectDir, SNAPSHOT_ROOT_DIR);
  if (!fs.existsSync(snapshotsRoot)) {
    return [];
  }

  const summaries: SnapshotSummary[] = [];
  for (const ent of fs.readdirSync(snapshotsRoot, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    if (!SAFE_SNAPSHOT_ID_RE.test(ent.name)) continue;
    const snapDir = assertPathWithin(snapshotsRoot, path.resolve(snapshotsRoot, ent.name));
    const manifestPath = assertPathWithin(snapDir, path.resolve(snapDir, "manifest.json"));
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const m = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as SnapshotManifest;
      summaries.push({
        id: m.id,
        label: m.label,
        createdAt: m.createdAt,
        fileCount: m.copiedFiles.length,
        totalCopiedBytes: m.totalCopiedBytes,
        snapshotDir: snapDir,
      });
    } catch {
      // Skip corrupt manifest
    }
  }

  return summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function loadSnapshotManifest(projectDir: string, idOrLabel: string): SnapshotManifest {
  const safeToken = assertSafeSnapshotIdentifier(idOrLabel);
  const snapshotsRoot = path.resolve(projectDir, SNAPSHOT_ROOT_DIR);
  const candidateDir = assertPathWithin(snapshotsRoot, path.resolve(snapshotsRoot, safeToken));
  const direct = assertPathWithin(candidateDir, path.resolve(candidateDir, "manifest.json"));
  if (fs.existsSync(direct)) {
    return JSON.parse(fs.readFileSync(direct, "utf8")) as SnapshotManifest;
  }

  // Resolve by prefix or registered label strictly from verified manifests inside snapshotsRoot
  const all = listSnapshots(projectDir);
  const match = all.find(
    (s) => s.id === safeToken || s.id.startsWith(safeToken) || (s.label !== null && s.label === safeToken)
  );
  if (!match) {
    throw new Error(
      `Snapshot '${safeToken}' not found under ${snapshotsRoot}. Available: ${all.map((s) => s.id).join(", ") || "none"}`
    );
  }
  const verifiedManifestPath = assertPathWithin(snapshotsRoot, path.resolve(match.snapshotDir, "manifest.json"));
  return JSON.parse(fs.readFileSync(verifiedManifestPath, "utf8")) as SnapshotManifest;
}

export function diffSnapshots(dir: string, snapA: string, snapB?: string): StateDiffResult {
  const projectDir = assertExistingDirectory(dir);
  const manifestA = loadSnapshotManifest(projectDir, snapA);
  const fpA = manifestA.fingerprint;

  let toMeta: StateDiffResult["to"];
  let fpB: StateFingerprint;

  if (snapB && snapB !== "live" && snapB !== "current") {
    const manifestB = loadSnapshotManifest(projectDir, snapB);
    fpB = manifestB.fingerprint;
    toMeta = { id: manifestB.id, label: manifestB.label, capturedAt: manifestB.createdAt };
  } else {
    fpB = captureLiveFingerprint(projectDir);
    toMeta = { id: "live", label: "current-state", capturedAt: fpB.capturedAt };
  }

  // Diff D1
  const d1Diffs: StateDiffResult["d1"] = [];
  const d1Keys = new Set([...Object.keys(fpA.d1), ...Object.keys(fpB.d1)]);
  for (const key of Array.from(d1Keys).sort()) {
    const a = fpA.d1[key];
    const b = fpB.d1[key];
    const aTables = a?.tables ?? {};
    const bTables = b?.tables ?? {};
    const allTables = new Set([...Object.keys(aTables), ...Object.keys(bTables)]);

    const addedTables: string[] = [];
    const removedTables: string[] = [];
    const schemaChangedTables: string[] = [];
    const rowDeltas: Record<string, { before: number; after: number; delta: number }> = {};

    for (const t of Array.from(allTables).sort()) {
      const ta = aTables[t];
      const tb = bTables[t];
      if (!ta && tb) {
        addedTables.push(t);
        rowDeltas[t] = { before: 0, after: tb.rowCount, delta: tb.rowCount };
      } else if (ta && !tb) {
        removedTables.push(t);
        rowDeltas[t] = { before: ta.rowCount, after: 0, delta: -ta.rowCount };
      } else if (ta && tb) {
        if (ta.schemaHash !== tb.schemaHash) {
          schemaChangedTables.push(t);
        }
        if (ta.rowCount !== tb.rowCount) {
          rowDeltas[t] = { before: ta.rowCount, after: tb.rowCount, delta: tb.rowCount - ta.rowCount };
        }
      }
    }

    const aMigs = new Set(a?.appliedMigrations ?? []);
    const addedMigrations = (b?.appliedMigrations ?? []).filter((m) => !aMigs.has(m));

    if (
      addedTables.length > 0 ||
      removedTables.length > 0 ||
      schemaChangedTables.length > 0 ||
      Object.keys(rowDeltas).length > 0 ||
      addedMigrations.length > 0
    ) {
      d1Diffs.push({
        storeKey: key,
        binding: b?.binding ?? a?.binding ?? null,
        addedTables,
        removedTables,
        schemaChangedTables,
        rowDeltas,
        addedMigrations,
      });
    }
  }

  // Diff KV
  const kvDiffs: StateDiffResult["kv"] = [];
  const kvKeys = new Set([...Object.keys(fpA.kv), ...Object.keys(fpB.kv)]);
  for (const key of Array.from(kvKeys).sort()) {
    const aEntries = fpA.kv[key]?.entries ?? {};
    const bEntries = fpB.kv[key]?.entries ?? {};
    const allEntryKeys = new Set([...Object.keys(aEntries), ...Object.keys(bEntries)]);
    const addedKeys: string[] = [];
    const removedKeys: string[] = [];
    const changedKeys: string[] = [];

    for (const k of Array.from(allEntryKeys).sort()) {
      const ea = aEntries[k];
      const eb = bEntries[k];
      if (!ea && eb) {
        addedKeys.push(k);
      } else if (ea && !eb) {
        removedKeys.push(k);
      } else if (ea && eb && (ea.blobId !== eb.blobId || ea.expiration !== eb.expiration)) {
        changedKeys.push(k);
      }
    }

    if (addedKeys.length > 0 || removedKeys.length > 0 || changedKeys.length > 0) {
      kvDiffs.push({
        storeKey: key,
        binding: fpB.kv[key]?.binding ?? fpA.kv[key]?.binding ?? null,
        addedKeys,
        removedKeys,
        changedKeys,
      });
    }
  }

  // Diff R2
  const r2Diffs: StateDiffResult["r2"] = [];
  const r2Keys = new Set([...Object.keys(fpA.r2), ...Object.keys(fpB.r2)]);
  for (const key of Array.from(r2Keys).sort()) {
    const aObjs = fpA.r2[key]?.objects ?? {};
    const bObjs = fpB.r2[key]?.objects ?? {};
    const allObjKeys = new Set([...Object.keys(aObjs), ...Object.keys(bObjs)]);
    const addedKeys: string[] = [];
    const removedKeys: string[] = [];
    const changedKeys: string[] = [];

    for (const k of Array.from(allObjKeys).sort()) {
      const oa = aObjs[k];
      const ob = bObjs[k];
      if (!oa && ob) {
        addedKeys.push(k);
      } else if (oa && !ob) {
        removedKeys.push(k);
      } else if (oa && ob && (oa.etag !== ob.etag || oa.size !== ob.size || oa.version !== ob.version)) {
        changedKeys.push(k);
      }
    }

    if (addedKeys.length > 0 || removedKeys.length > 0 || changedKeys.length > 0) {
      r2Diffs.push({
        storeKey: key,
        binding: fpB.r2[key]?.binding ?? fpA.r2[key]?.binding ?? null,
        addedKeys,
        removedKeys,
        changedKeys,
      });
    }
  }

  // Diff Durable Objects
  const doDiffs: StateDiffResult["durableObjects"] = [];
  const doNamespaces = new Set([...Object.keys(fpA.durableObjects), ...Object.keys(fpB.durableObjects)]);
  for (const ns of Array.from(doNamespaces).sort()) {
    const aNs = fpA.durableObjects[ns];
    const bNs = fpB.durableObjects[ns];
    const aInsts = aNs?.instances ?? {};
    const bInsts = bNs?.instances ?? {};
    const allIds = new Set([...Object.keys(aInsts), ...Object.keys(bInsts)]);

    const addedInstances: string[] = [];
    const removedInstances: string[] = [];
    const instanceChanges: StateDiffResult["durableObjects"][number]["instanceChanges"] = [];

    for (const id of Array.from(allIds).sort()) {
      const ia = aInsts[id];
      const ib = bInsts[id];
      if (!ia && ib) {
        addedInstances.push(ib.name ? `${ib.name} (${id.slice(0, 12)})` : id);
        continue;
      }
      if (ia && !ib) {
        removedInstances.push(ia.name ? `${ia.name} (${id.slice(0, 12)})` : id);
        continue;
      }
      if (ia && ib) {
        const aKv = new Set(ia.kvKeys);
        const bKv = new Set(ib.kvKeys);
        const addedKvKeys = ib.kvKeys.filter((k) => !aKv.has(k));
        const removedKvKeys = ia.kvKeys.filter((k) => !bKv.has(k));

        const tableRowDeltas: Record<string, { before: number; after: number; delta: number }> = {};
        const allTabs = new Set([...Object.keys(ia.businessTables), ...Object.keys(ib.businessTables)]);
        for (const t of Array.from(allTabs).sort()) {
          const before = ia.businessTables[t] ?? 0;
          const after = ib.businessTables[t] ?? 0;
          if (before !== after) {
            tableRowDeltas[t] = { before, after, delta: after - before };
          }
        }

        if (addedKvKeys.length > 0 || removedKvKeys.length > 0 || Object.keys(tableRowDeltas).length > 0) {
          instanceChanges.push({
            objectId: id,
            name: ib.name ?? ia.name,
            addedKvKeys,
            removedKvKeys,
            tableRowDeltas,
          });
        }
      }
    }

    const alarmBefore = aNs?.pendingAlarmCount ?? 0;
    const alarmAfter = bNs?.pendingAlarmCount ?? 0;
    const alarmDelta = { before: alarmBefore, after: alarmAfter, delta: alarmAfter - alarmBefore };

    if (
      addedInstances.length > 0 ||
      removedInstances.length > 0 ||
      instanceChanges.length > 0 ||
      alarmDelta.delta !== 0
    ) {
      doDiffs.push({
        namespaceDir: ns,
        addedInstances,
        removedInstances,
        alarmDelta,
        instanceChanges,
      });
    }
  }

  const observability = {
    spanDelta: fpB.observability.totalSpans - fpA.observability.totalSpans,
    logDelta: fpB.observability.totalLogs - fpA.observability.totalLogs,
    errorSpanDelta: fpB.observability.errorSpans - fpA.observability.errorSpans,
    walBytesDelta: fpB.observability.totalWalBytes - fpA.observability.totalWalBytes,
  };

  const hasChanges =
    d1Diffs.length > 0 ||
    kvDiffs.length > 0 ||
    r2Diffs.length > 0 ||
    doDiffs.length > 0 ||
    observability.spanDelta !== 0 ||
    observability.logDelta !== 0 ||
    observability.errorSpanDelta !== 0;

  return {
    projectDir,
    from: { id: manifestA.id, label: manifestA.label, capturedAt: manifestA.createdAt },
    to: toMeta,
    hasChanges,
    d1: d1Diffs,
    kv: kvDiffs,
    r2: r2Diffs,
    durableObjects: doDiffs,
    observability,
  };
}
