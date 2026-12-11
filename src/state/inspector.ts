import fs from "node:fs";
import path from "node:path";
import {
  discoverWranglerProjects,
  loadWranglerProject,
  type WranglerConfigSummary,
} from "../config/wrangler-config.js";
import {
  listObjectSqliteFiles,
  mapD1Bindings,
  mapKvBindings,
  mapR2Bindings,
  MINIFLARE_OBS_UNIQUE_KEY,
  type MappedResource,
  type SqliteFileStats,
} from "./miniflare-hash.js";
import {
  DEFAULT_MAX_CELL_BYTES,
  DEFAULT_QUERY_LIMIT,
  executeReadOnlyQuery,
  redactSecrets,
  redactString,
  truncateString,
  withReadOnlyDb,
  type SafeQueryResult,
} from "./sqlite-safe.js";
import { decodeDoKvValue, decodeKvBlob, decodeSpanAttributes, type DecodedPayload } from "./decoders.js";
import { probeLocalExplorer, type ExplorerProbeResult } from "./explorer-bridge.js";
import { analyzeBindingPreflight } from "./preflight-bindings.js";

const LARGE_WAL_WARN_BYTES = 1024 * 1024; // 1 MiB

export interface ProjectStateCounts {
  d1Mapped: number;
  d1Unmapped: number;
  kvMapped: number;
  kvUnmapped: number;
  r2Mapped: number;
  r2Unmapped: number;
  doNamespaces: number;
  doInstances: number;
  observabilityStores: number;
  observabilitySpans: number;
  observabilityLogs: number;
  totalWalBytes: number;
  largeWalFiles: Array<{ path: string; walBytes: number }>;
}

export interface DiscoveredProject {
  config: WranglerConfigSummary;
  counts: ProjectStateCounts;
}

export interface DiscoverResult {
  rootDir: string;
  explorer: ExplorerProbeResult;
  projects: DiscoveredProject[];
}

export interface PreflightCheckItem {
  id: string;
  severity: "ok" | "warn" | "fail" | "info";
  category: "config" | "bindings" | "secrets" | "storage" | "migrations" | "durable_objects" | "observability" | "runtime";
  message: string;
  details?: Record<string, unknown>;
}

export interface PreflightReport {
  projectDir: string;
  workerName: string | null;
  status: "pass" | "warn" | "fail";
  explorer: ExplorerProbeResult;
  summary: {
    ok: number;
    warn: number;
    fail: number;
    info: number;
  };
  checks: PreflightCheckItem[];
}

export interface D1TableInfo {
  name: string;
  rowCount: number;
  columns: Array<{ name: string; type: string; notnull: boolean; pk: boolean }>;
  sql: string | null;
}

export interface D1DatabaseInspection {
  binding: string | null;
  status: MappedResource["status"];
  configuredId: string | null;
  matchedIdentifier: string | null;
  matchQuality: MappedResource["matchQuality"];
  sqlite: SqliteFileStats | null;
  tables: D1TableInfo[];
  indexes: Array<{ name: string; tableName: string; sql: string | null }>;
  appliedMigrations: Array<{ id?: unknown; name?: unknown; applied_at?: unknown }>;
  error?: string;
}

export interface D1InspectResult {
  projectDir: string;
  databases: D1DatabaseInspection[];
}

export interface KvEntrySummary {
  key: string;
  blobId: string;
  expiration: number | null;
  expired: boolean;
  metadata: unknown;
  blobExists: boolean;
  blobBytes: number | null;
}

export interface KvNamespaceListing {
  binding: string | null;
  status: MappedResource["status"];
  configuredId: string | null;
  matchedIdentifier: string | null;
  matchQuality: MappedResource["matchQuality"];
  sqlite: SqliteFileStats | null;
  blobsDir: string | null;
  totalEntries: number;
  returnedEntries: number;
  truncated: boolean;
  entries: KvEntrySummary[];
  error?: string;
}

export interface KvListResult {
  projectDir: string;
  namespaces: KvNamespaceListing[];
}

export interface KvGetResult {
  projectDir: string;
  binding: string | null;
  objectId: string;
  key: string;
  found: boolean;
  expiration: number | null;
  expired: boolean;
  metadata: unknown;
  blobId: string | null;
  blobExists: boolean;
  decoded: DecodedPayload | null;
}

export interface DoTableSummary {
  name: string;
  kind: "system" | "business";
  rowCount: number;
  columns: Array<{ name: string; type: string; pk: boolean }>;
}

export interface DoKvEntry {
  key: string;
  format: DecodedPayload["format"];
  byteLength?: number;
  value: unknown;
}

export interface DoInstanceInspection {
  objectId: string;
  name: string | null;
  sqlite: SqliteFileStats;
  systemTables: DoTableSummary[];
  businessTables: DoTableSummary[];
  kvEntryCount: number;
  kvEntries: DoKvEntry[];
  kvTruncated: boolean;
  metadataKeys: Array<{ key: number; format: DecodedPayload["format"]; byteLength?: number }>;
  error?: string;
}

export interface DoAlarmEntry {
  actorId: string;
  actorName: string | null;
  scheduledTime: number;
  scheduledIso: string | null;
  overdue: boolean;
}

export interface DoNamespaceInspection {
  namespaceDir: string;
  binding: string | null;
  className: string | null;
  instances: DoInstanceInspection[];
  pendingAlarms: DoAlarmEntry[];
  metadataSqlite: SqliteFileStats | null;
}

export interface DoInspectResult {
  projectDir: string;
  namespaces: DoNamespaceInspection[];
}

export interface R2ObjectSummary {
  key: string;
  blobId: string | null;
  version: string | null;
  size: number | null;
  etag: string | null;
  uploaded: number | null;
  uploadedIso: string | null;
  httpMetadata: unknown;
  customMetadata: unknown;
  checksums: unknown;
  blobExists: boolean;
}

export interface R2BucketListing {
  binding: string | null;
  status: MappedResource["status"];
  configuredId: string | null;
  matchedIdentifier: string | null;
  matchQuality: MappedResource["matchQuality"];
  sqlite: SqliteFileStats | null;
  blobsDir: string | null;
  totalObjects: number;
  returnedObjects: number;
  truncated: boolean;
  objects: R2ObjectSummary[];
  error?: string;
}

export interface R2ListResult {
  projectDir: string;
  buckets: R2BucketListing[];
}

export interface TraceSpanRecord {
  traceId: string;
  spanId: string;
  parentId: string | null;
  service: string | null;
  name: string | null;
  kind: string | null;
  startMs: number | null;
  durationMs: number | null;
  outcome: string | null;
  error: string | null;
  attributesFormat: DecodedPayload["format"];
  attributes: unknown;
  createdAt: string | null;
}

export interface TraceLogRecord {
  traceId: string;
  spanId: string | null;
  seq: number;
  tsMs: number | null;
  level: string | null;
  message: string | null;
  operation: string | null;
  createdAt: string | null;
}

export interface LocalTracesResult {
  projectDir: string;
  stores: Array<{
    sqlite: SqliteFileStats;
    walWarning: boolean;
    totalSpans: number;
    totalLogs: number;
    errorSpans: number;
    services: string[];
    outcomes: Record<string, number>;
  }>;
  spans: TraceSpanRecord[];
  logs: TraceLogRecord[];
  truncatedSpans: boolean;
  truncatedLogs: boolean;
}

function isSystemDoTable(name: string): boolean {
  return name.startsWith("_cf_") || name.startsWith("__miniflare_") || name.startsWith("sqlite_");
}

function quoteIdent(ident: string): string {
  return `"${ident.replaceAll('"', '""')}"`;
}

function safeParseJson(text: unknown, redact = true): unknown {
  if (text === null || text === undefined || text === "") {
    return null;
  }
  if (typeof text !== "string") {
    return redact ? redactSecrets(text) : text;
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    return redact ? redactSecrets(parsed) : parsed;
  } catch {
    return redact ? redactString(text) : text;
  }
}

function getObsSqliteFiles(stateDir: string): SqliteFileStats[] {
  return listObjectSqliteFiles(path.join(stateDir, "observability", MINIFLARE_OBS_UNIQUE_KEY));
}

function getDoNamespaceDirs(stateDir: string): string[] {
  const doRoot = path.join(stateDir, "do");
  if (!fs.existsSync(doRoot)) {
    return [];
  }
  try {
    return fs
      .readdirSync(doRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

function matchDoNamespaceToBinding(
  nsDirName: string,
  config: WranglerConfigSummary
): { binding: string | null; className: string | null } {
  for (const b of config.durableObjects) {
    const expectedPrefix = `${b.scriptName ?? config.name ?? ""}-${b.className}`;
    if (nsDirName === expectedPrefix || nsDirName.endsWith(`-${b.className}`) || nsDirName === b.className) {
      return { binding: b.name, className: b.className };
    }
  }
  const dashIdx = nsDirName.lastIndexOf("-");
  return {
    binding: null,
    className: dashIdx > 0 ? nsDirName.slice(dashIdx + 1) : nsDirName,
  };
}

function summarizeProjectState(config: WranglerConfigSummary): ProjectStateCounts {
  const d1 = mapD1Bindings(config.stateDir, config.d1Databases);
  const kv = mapKvBindings(config.stateDir, config.kvNamespaces);
  const r2 = mapR2Bindings(config.stateDir, config.r2Buckets);
  const doDirs = getDoNamespaceDirs(config.stateDir);
  const obsFiles = getObsSqliteFiles(config.stateDir);

  let doInstances = 0;
  let totalWalBytes = 0;
  const largeWalFiles: Array<{ path: string; walBytes: number }> = [];

  const trackSqlite = (st: SqliteFileStats | null): void => {
    if (!st) return;
    totalWalBytes += st.walBytes;
    if (st.walBytes >= LARGE_WAL_WARN_BYTES) {
      largeWalFiles.push({
        path: path.relative(config.projectDir, `${st.sqlitePath}-wal`),
        walBytes: st.walBytes,
      });
    }
  };

  for (const r of [...d1, ...kv, ...r2]) {
    trackSqlite(r.sqlite);
  }

  for (const ns of doDirs) {
    const nsPath = path.join(config.stateDir, "do", ns);
    const files = listObjectSqliteFiles(nsPath);
    doInstances += files.length;
    for (const f of files) {
      trackSqlite(f);
    }
    const metaPath = path.join(nsPath, "metadata.sqlite");
    if (fs.existsSync(metaPath)) {
      const metaWal = `${metaPath}-wal`;
      if (fs.existsSync(metaWal)) {
        const walBytes = fs.statSync(metaWal).size;
        totalWalBytes += walBytes;
        if (walBytes >= LARGE_WAL_WARN_BYTES) {
          largeWalFiles.push({ path: path.relative(config.projectDir, metaWal), walBytes });
        }
      }
    }
  }

  let observabilitySpans = 0;
  let observabilityLogs = 0;
  for (const obs of obsFiles) {
    trackSqlite(obs);
    try {
      withReadOnlyDb(obs.sqlitePath, (db) => {
        const tables = new Set(
          (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(
            (r) => r.name
          )
        );
        if (tables.has("spans")) {
          const row = db.prepare("SELECT COUNT(*) as c FROM spans").get() as { c: number } | undefined;
          observabilitySpans += Number(row?.c ?? 0);
        }
        if (tables.has("logs")) {
          const row = db.prepare("SELECT COUNT(*) as c FROM logs").get() as { c: number } | undefined;
          observabilityLogs += Number(row?.c ?? 0);
        }
      });
    } catch {
      // Non-fatal during summary scan
    }
  }

  return {
    d1Mapped: d1.filter((x) => x.status === "mapped").length,
    d1Unmapped: d1.filter((x) => x.status === "unmapped").length,
    kvMapped: kv.filter((x) => x.status === "mapped").length,
    kvUnmapped: kv.filter((x) => x.status === "unmapped").length,
    r2Mapped: r2.filter((x) => x.status === "mapped").length,
    r2Unmapped: r2.filter((x) => x.status === "unmapped").length,
    doNamespaces: doDirs.length,
    doInstances,
    observabilityStores: obsFiles.length,
    observabilitySpans,
    observabilityLogs,
    totalWalBytes,
    largeWalFiles,
  };
}

export async function discoverProjects(
  rootDir: string,
  options: { maxDepth?: number; probeExplorer?: boolean; explorerPorts?: number[] } = {}
): Promise<DiscoverResult> {
  const resolved = path.resolve(rootDir);
  const configs = discoverWranglerProjects(resolved, options.maxDepth ?? 4);
  const explorer =
    options.probeExplorer === false
      ? {
          active: false,
          mode: "offline_only" as const,
          endpoint: null,
          port: null,
          statusCode: null,
          probedPorts: [],
        }
      : await probeLocalExplorer(options.explorerPorts);

  const projects: DiscoveredProject[] = configs.map((config) => ({
    config,
    counts: summarizeProjectState(config),
  }));

  return { rootDir: resolved, explorer, projects };
}

export function inspectD1(
  dir: string,
  options: { binding?: string; env?: string } = {}
): D1InspectResult {
  const config = loadWranglerProject(dir, options.env);
  let mapped = mapD1Bindings(config.stateDir, config.d1Databases);

  if (options.binding) {
    const target = options.binding.toLowerCase();
    mapped = mapped.filter(
      (r) =>
        r.binding?.toLowerCase() === target ||
        r.matchedIdentifier?.toLowerCase() === target ||
        r.sqlite?.objectId.toLowerCase().startsWith(target)
    );
  }

  const databases: D1DatabaseInspection[] = mapped.map((res) => {
    const base: D1DatabaseInspection = {
      binding: res.binding,
      status: res.status,
      configuredId: res.configuredId,
      matchedIdentifier: res.matchedIdentifier,
      matchQuality: res.matchQuality,
      sqlite: res.sqlite,
      tables: [],
      indexes: [],
      appliedMigrations: [],
    };

    if (!res.sqlite) {
      return base;
    }

    try {
      withReadOnlyDb(res.sqlite.sqlitePath, (db) => {
        const masterRows = db
          .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
          .all() as Array<{ type: string; name: string; tbl_name: string; sql: string | null }>;

        for (const row of masterRows) {
          if (row.type === "table") {
            const countRow = db
              .prepare(`SELECT COUNT(*) AS c FROM ${quoteIdent(row.name)}`)
              .get() as { c: number } | undefined;
            const colRows = db
              .prepare(`PRAGMA table_info(${quoteIdent(row.name)})`)
              .all() as Array<{ name: string; type: string; notnull: number; pk: number }>;

            base.tables.push({
              name: row.name,
              rowCount: Number(countRow?.c ?? 0),
              columns: colRows.map((c) => ({
                name: c.name,
                type: c.type,
                notnull: Boolean(c.notnull),
                pk: Boolean(c.pk),
              })),
              sql: row.sql,
            });
          } else if (row.type === "index") {
            base.indexes.push({
              name: row.name,
              tableName: row.tbl_name,
              sql: row.sql,
            });
          }
        }

        if (base.tables.some((t) => t.name === "d1_migrations")) {
          const migs = db
            .prepare("SELECT * FROM d1_migrations ORDER BY id ASC LIMIT 200")
            .all() as Array<Record<string, unknown>>;
          base.appliedMigrations = migs.map((m) => ({
            id: m["id"],
            name: m["name"],
            applied_at: m["applied_at"],
          }));
        }
      });
    } catch (err) {
      base.error = err instanceof Error ? err.message : String(err);
    }

    return base;
  });

  return { projectDir: config.projectDir, databases };
}

export function queryD1(
  dir: string,
  sql: string,
  options: { binding?: string; objectId?: string; env?: string; limit?: number; maxCellBytes?: number } = {}
): {
  projectDir: string;
  binding: string | null;
  objectId: string;
  result: SafeQueryResult;
} {
  const config = loadWranglerProject(dir, options.env);
  const mapped = mapD1Bindings(config.stateDir, config.d1Databases).filter((r) => r.sqlite !== null);

  let target: MappedResource | undefined;
  if (options.binding) {
    target = mapped.find((r) => r.binding?.toLowerCase() === options.binding!.toLowerCase());
  } else if (options.objectId) {
    target = mapped.find((r) => r.sqlite!.objectId.toLowerCase().startsWith(options.objectId!.toLowerCase()));
  } else if (mapped.length === 1) {
    target = mapped[0];
  }

  if (!target || !target.sqlite) {
    const available = mapped.map((m) => m.binding ?? m.sqlite!.objectId).join(", ");
    throw new Error(
      mapped.length === 0
        ? `No initialized local D1 SQLite database found under ${config.stateDir}.`
        : `Could not unambiguously resolve D1 database. Available: ${available}`
    );
  }

  const result = executeReadOnlyQuery(target.sqlite.sqlitePath, sql, {
    limit: options.limit ?? DEFAULT_QUERY_LIMIT,
    maxCellBytes: options.maxCellBytes ?? DEFAULT_MAX_CELL_BYTES,
    redact: true,
  });

  return {
    projectDir: config.projectDir,
    binding: target.binding,
    objectId: target.sqlite.objectId,
    result,
  };
}

export function listKv(
  dir: string,
  options: { binding?: string; prefix?: string; limit?: number; env?: string } = {}
): KvListResult {
  const config = loadWranglerProject(dir, options.env);
  let mapped = mapKvBindings(config.stateDir, config.kvNamespaces);
  const limit = Math.max(1, Math.min(options.limit ?? 100, 1000));
  const nowSec = Math.floor(Date.now() / 1000);

  if (options.binding) {
    const q = options.binding.toLowerCase();
    mapped = mapped.filter(
      (r) =>
        r.binding?.toLowerCase() === q ||
        r.matchedIdentifier?.toLowerCase() === q ||
        r.sqlite?.objectId.toLowerCase().startsWith(q)
    );
  }

  const namespaces: KvNamespaceListing[] = mapped.map((res) => {
    const listing: KvNamespaceListing = {
      binding: res.binding,
      status: res.status,
      configuredId: res.configuredId,
      matchedIdentifier: res.matchedIdentifier,
      matchQuality: res.matchQuality,
      sqlite: res.sqlite,
      blobsDir: res.blobsDir,
      totalEntries: 0,
      returnedEntries: 0,
      truncated: false,
      entries: [],
    };

    if (!res.sqlite) {
      return listing;
    }

    try {
      withReadOnlyDb(res.sqlite.sqlitePath, (db) => {
        const hasEntries = db
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_mf_entries'")
          .get();
        if (!hasEntries) {
          return;
        }

        const totalRow = options.prefix
          ? (db
              .prepare("SELECT COUNT(*) AS c FROM _mf_entries WHERE key >= ? AND key < ?")
              .get(options.prefix, `${options.prefix}\uffff`) as { c: number } | undefined)
          : (db.prepare("SELECT COUNT(*) AS c FROM _mf_entries").get() as { c: number } | undefined);

        listing.totalEntries = Number(totalRow?.c ?? 0);

        const rows = (
          options.prefix
            ? db
                .prepare(
                  "SELECT key, blob_id, expiration, metadata FROM _mf_entries WHERE key >= ? AND key < ? ORDER BY key ASC LIMIT ?"
                )
                .all(options.prefix, `${options.prefix}\uffff`, limit + 1)
            : db
                .prepare("SELECT key, blob_id, expiration, metadata FROM _mf_entries ORDER BY key ASC LIMIT ?")
                .all(limit + 1)
        ) as Array<{ key: string; blob_id: string; expiration: number | null; metadata: string | null }>;

        if (rows.length > limit) {
          listing.truncated = true;
          rows.length = limit;
        }

        listing.entries = rows.map((row) => {
          const blobPath = res.blobsDir ? path.join(res.blobsDir, row.blob_id) : null;
          let blobExists = false;
          let blobBytes: number | null = null;
          if (blobPath && fs.existsSync(blobPath)) {
            blobExists = true;
            try {
              blobBytes = fs.statSync(blobPath).size;
            } catch {
              blobBytes = null;
            }
          }
          const exp = row.expiration !== null && row.expiration !== undefined ? Number(row.expiration) : null;
          return {
            key: row.key,
            blobId: row.blob_id,
            expiration: exp,
            expired: exp !== null && exp <= nowSec,
            metadata: safeParseJson(row.metadata, true),
            blobExists,
            blobBytes,
          };
        });

        listing.returnedEntries = listing.entries.length;
      });
    } catch (err) {
      listing.error = err instanceof Error ? err.message : String(err);
    }

    return listing;
  });

  return { projectDir: config.projectDir, namespaces };
}

export function getKv(
  dir: string,
  key: string,
  options: { binding?: string; objectId?: string; env?: string; maxBytes?: number } = {}
): KvGetResult {
  const config = loadWranglerProject(dir, options.env);
  const mapped = mapKvBindings(config.stateDir, config.kvNamespaces).filter((r) => r.sqlite !== null);
  const nowSec = Math.floor(Date.now() / 1000);

  let target: MappedResource | undefined;
  if (options.binding) {
    target = mapped.find((r) => r.binding?.toLowerCase() === options.binding!.toLowerCase());
  } else if (options.objectId) {
    target = mapped.find((r) => r.sqlite!.objectId.toLowerCase().startsWith(options.objectId!.toLowerCase()));
  } else if (mapped.length === 1) {
    target = mapped[0];
  }

  if (!target || !target.sqlite) {
    const available = mapped.map((m) => m.binding ?? m.matchedIdentifier ?? m.sqlite!.objectId).join(", ");
    throw new Error(
      mapped.length === 0
        ? `No initialized local KV namespace found under ${config.stateDir}.`
        : `Specify a KV binding or objectId. Available: ${available}`
    );
  }

  const row = withReadOnlyDb(target.sqlite.sqlitePath, (db) => {
    const hasEntries = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_mf_entries'")
      .get();
    if (!hasEntries) {
      return null;
    }
    return db
      .prepare("SELECT key, blob_id, expiration, metadata FROM _mf_entries WHERE key = ?")
      .get(key) as { key: string; blob_id: string; expiration: number | null; metadata: string | null } | undefined;
  });

  if (!row) {
    return {
      projectDir: config.projectDir,
      binding: target.binding,
      objectId: target.sqlite.objectId,
      key,
      found: false,
      expiration: null,
      expired: false,
      metadata: null,
      blobId: null,
      blobExists: false,
      decoded: null,
    };
  }

  const exp = row.expiration !== null && row.expiration !== undefined ? Number(row.expiration) : null;
  let blobPath: string | null = null;
  if (target.blobsDir) {
    const resolvedBase = path.resolve(target.blobsDir);
    const candidateBlob = path.resolve(resolvedBase, row.blob_id);
    if (candidateBlob.startsWith(resolvedBase + path.sep)) {
      blobPath = candidateBlob;
    }
  }
  let blobExists = false;
  let decoded: DecodedPayload | null = null;

  if (blobPath && fs.existsSync(blobPath)) {
    blobExists = true;
    const maxBytes = options.maxBytes ?? 16384;
    const totalSize = fs.statSync(blobPath).size;
    const readLen = Math.min(totalSize, maxBytes + 4096);
    const prefixBuf = Buffer.allocUnsafe(readLen);
    let bytesRead = 0;
    const fd = fs.openSync(blobPath, "r");
    try {
      if (readLen > 0) {
        bytesRead = fs.readSync(fd, prefixBuf, 0, readLen, 0);
      }
    } finally {
      fs.closeSync(fd);
    }
    decoded = decodeKvBlob(prefixBuf.subarray(0, bytesRead), {
      maxBytes,
      redact: true,
      keyName: key,
      totalByteLength: totalSize,
    });
  }

  return {
    projectDir: config.projectDir,
    binding: target.binding,
    objectId: target.sqlite.objectId,
    key,
    found: true,
    expiration: exp,
    expired: exp !== null && exp <= nowSec,
    metadata: safeParseJson(row.metadata, true),
    blobId: row.blob_id,
    blobExists,
    decoded,
  };
}

export function inspectDo(
  dir: string,
  options: {
    namespace?: string;
    instanceName?: string;
    includeKvValues?: boolean;
    kvLimit?: number;
    env?: string;
  } = {}
): DoInspectResult {
  const config = loadWranglerProject(dir, options.env);
  const nsDirs = getDoNamespaceDirs(config.stateDir);
  const includeKvValues = options.includeKvValues ?? true;
  const kvLimit = Math.max(1, Math.min(options.kvLimit ?? 100, 500));
  const nowMs = Date.now();

  const namespaces: DoNamespaceInspection[] = [];

  for (const nsDir of nsDirs) {
    const matched = matchDoNamespaceToBinding(nsDir, config);
    if (options.namespace) {
      const q = options.namespace.toLowerCase();
      const hits =
        nsDir.toLowerCase().includes(q) ||
        matched.binding?.toLowerCase() === q ||
        matched.className?.toLowerCase() === q;
      if (!hits) {
        continue;
      }
    }

    const nsFullPath = path.join(config.stateDir, "do", nsDir);
    const sqliteFiles = listObjectSqliteFiles(nsFullPath);
    const instances: DoInstanceInspection[] = [];

    for (const file of sqliteFiles) {
      const inst: DoInstanceInspection = {
        objectId: file.objectId,
        name: null,
        sqlite: file,
        systemTables: [],
        businessTables: [],
        kvEntryCount: 0,
        kvEntries: [],
        kvTruncated: false,
        metadataKeys: [],
      };

      try {
        withReadOnlyDb(file.sqlitePath, (db) => {
          const tables = db
            .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
            .all() as Array<{ name: string }>;
          const tableNames = new Set(tables.map((t) => t.name));

          if (tableNames.has("__miniflare_do_name")) {
            const nameRow = db.prepare("SELECT name FROM __miniflare_do_name LIMIT 1").get() as
              | { name: string }
              | undefined;
            if (nameRow?.name) {
              inst.name = nameRow.name;
            }
          }

          for (const t of tables) {
            const countRow = db
              .prepare(`SELECT COUNT(*) AS c FROM ${quoteIdent(t.name)}`)
              .get() as { c: number } | undefined;
            const cols = db
              .prepare(`PRAGMA table_info(${quoteIdent(t.name)})`)
              .all() as Array<{ name: string; type: string; pk: number }>;

            const summary: DoTableSummary = {
              name: t.name,
              kind: isSystemDoTable(t.name) ? "system" : "business",
              rowCount: Number(countRow?.c ?? 0),
              columns: cols.map((c) => ({ name: c.name, type: c.type, pk: Boolean(c.pk) })),
            };

            if (summary.kind === "system") {
              inst.systemTables.push(summary);
            } else {
              inst.businessTables.push(summary);
            }
          }

          if (tableNames.has("_cf_KV")) {
            const cRow = db.prepare("SELECT COUNT(*) AS c FROM _cf_KV").get() as { c: number } | undefined;
            inst.kvEntryCount = Number(cRow?.c ?? 0);

            if (includeKvValues) {
              const kvRows = db
                .prepare("SELECT key, value FROM _cf_KV ORDER BY key ASC LIMIT ?")
                .all(kvLimit + 1) as Array<{ key: string; value: unknown }>;
              if (kvRows.length > kvLimit) {
                inst.kvTruncated = true;
                kvRows.length = kvLimit;
              }
              inst.kvEntries = kvRows.map((r) => {
                const decoded = decodeDoKvValue(r.value, r.key, true);
                return {
                  key: r.key,
                  format: decoded.format,
                  byteLength: decoded.byteLength,
                  value: decoded.value,
                };
              });
            }
          }

          if (tableNames.has("_cf_METADATA")) {
            const metaRows = db
              .prepare("SELECT key, value FROM _cf_METADATA ORDER BY key ASC LIMIT 50")
              .all() as Array<{ key: number; value: unknown }>;
            inst.metadataKeys = metaRows.map((r) => {
              const decoded = decodeDoKvValue(r.value, undefined, true);
              return {
                key: Number(r.key),
                format: decoded.format,
                byteLength: decoded.byteLength,
              };
            });
          }
        });
      } catch (err) {
        inst.error = err instanceof Error ? err.message : String(err);
      }

      if (options.instanceName) {
        const q = options.instanceName.toLowerCase();
        const matchInst =
          inst.name?.toLowerCase().includes(q) || inst.objectId.toLowerCase().startsWith(q);
        if (!matchInst) {
          continue;
        }
      }

      instances.push(inst);
    }

    // Read pending alarms from metadata.sqlite
    const metaPath = path.join(nsFullPath, "metadata.sqlite");
    let metadataSqlite: SqliteFileStats | null = null;
    const pendingAlarms: DoAlarmEntry[] = [];

    if (fs.existsSync(metaPath)) {
      metadataSqlite = {
        sqlitePath: metaPath,
        fileName: "metadata.sqlite",
        objectId: "metadata",
        sqliteBytes: fs.statSync(metaPath).size,
        walBytes: fs.existsSync(`${metaPath}-wal`) ? fs.statSync(`${metaPath}-wal`).size : 0,
        shmBytes: fs.existsSync(`${metaPath}-shm`) ? fs.statSync(`${metaPath}-shm`).size : 0,
        totalBytes:
          fs.statSync(metaPath).size +
          (fs.existsSync(`${metaPath}-wal`) ? fs.statSync(`${metaPath}-wal`).size : 0) +
          (fs.existsSync(`${metaPath}-shm`) ? fs.statSync(`${metaPath}-shm`).size : 0),
      };

      try {
        withReadOnlyDb(metaPath, (db) => {
          const hasAlarm = db
            .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_cf_ALARM'")
            .get();
          if (!hasAlarm) {
            return;
          }
          const rows = db
            .prepare("SELECT actor_id, scheduled_time, actor_name FROM _cf_ALARM ORDER BY scheduled_time ASC LIMIT 200")
            .all() as Array<{ actor_id: string; scheduled_time: number; actor_name: string | null }>;
          for (const row of rows) {
            const ts = Number(row.scheduled_time);
            pendingAlarms.push({
              actorId: row.actor_id,
              actorName: row.actor_name ?? null,
              scheduledTime: ts,
              scheduledIso: Number.isFinite(ts) ? new Date(ts).toISOString() : null,
              overdue: Number.isFinite(ts) && ts < nowMs,
            });
          }
        });
      } catch {
        // Non-fatal alarm read failure
      }
    }

    namespaces.push({
      namespaceDir: nsDir,
      binding: matched.binding,
      className: matched.className,
      instances,
      pendingAlarms,
      metadataSqlite,
    });
  }

  return { projectDir: config.projectDir, namespaces };
}

export function listR2(
  dir: string,
  options: { binding?: string; prefix?: string; limit?: number; env?: string } = {}
): R2ListResult {
  const config = loadWranglerProject(dir, options.env);
  let mapped = mapR2Bindings(config.stateDir, config.r2Buckets);
  const limit = Math.max(1, Math.min(options.limit ?? 100, 1000));

  if (options.binding) {
    const q = options.binding.toLowerCase();
    mapped = mapped.filter(
      (r) =>
        r.binding?.toLowerCase() === q ||
        r.matchedIdentifier?.toLowerCase() === q ||
        r.sqlite?.objectId.toLowerCase().startsWith(q)
    );
  }

  const buckets: R2BucketListing[] = mapped.map((res) => {
    const listing: R2BucketListing = {
      binding: res.binding,
      status: res.status,
      configuredId: res.configuredId,
      matchedIdentifier: res.matchedIdentifier,
      matchQuality: res.matchQuality,
      sqlite: res.sqlite,
      blobsDir: res.blobsDir,
      totalObjects: 0,
      returnedObjects: 0,
      truncated: false,
      objects: [],
    };

    if (!res.sqlite) {
      return listing;
    }

    try {
      withReadOnlyDb(res.sqlite.sqlitePath, (db) => {
        const hasObjects = db
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_mf_objects'")
          .get();
        if (!hasObjects) {
          return;
        }

        const totalRow = options.prefix
          ? (db
              .prepare("SELECT COUNT(*) AS c FROM _mf_objects WHERE key >= ? AND key < ?")
              .get(options.prefix, `${options.prefix}\uffff`) as { c: number } | undefined)
          : (db.prepare("SELECT COUNT(*) AS c FROM _mf_objects").get() as { c: number } | undefined);

        listing.totalObjects = Number(totalRow?.c ?? 0);

        const rows = (
          options.prefix
            ? db
                .prepare("SELECT * FROM _mf_objects WHERE key >= ? AND key < ? ORDER BY key ASC LIMIT ?")
                .all(options.prefix, `${options.prefix}\uffff`, limit + 1)
            : db.prepare("SELECT * FROM _mf_objects ORDER BY key ASC LIMIT ?").all(limit + 1)
        ) as Array<Record<string, unknown>>;

        if (rows.length > limit) {
          listing.truncated = true;
          rows.length = limit;
        }

        listing.objects = rows.map((row) => mapR2Row(row, res.blobsDir));
        listing.returnedObjects = listing.objects.length;
      });
    } catch (err) {
      listing.error = err instanceof Error ? err.message : String(err);
    }

    return listing;
  });

  return { projectDir: config.projectDir, buckets };
}

function mapR2Row(row: Record<string, unknown>, blobsDir: string | null): R2ObjectSummary {
  const blobId = typeof row["blob_id"] === "string" ? row["blob_id"] : null;
  const uploaded =
    row["uploaded"] !== null && row["uploaded"] !== undefined ? Number(row["uploaded"]) : null;
  const blobExists = Boolean(blobId && blobsDir && fs.existsSync(path.join(blobsDir, blobId)));

  return {
    key: String(row["key"] ?? ""),
    blobId,
    version: typeof row["version"] === "string" ? row["version"] : null,
    size: row["size"] !== null && row["size"] !== undefined ? Number(row["size"]) : null,
    etag: typeof row["etag"] === "string" ? row["etag"] : null,
    uploaded,
    uploadedIso: uploaded !== null && Number.isFinite(uploaded) ? new Date(uploaded).toISOString() : null,
    httpMetadata: safeParseJson(row["http_metadata"], true),
    customMetadata: safeParseJson(row["custom_metadata"], true),
    checksums: safeParseJson(row["checksums"], true),
    blobExists,
  };
}

export function headR2(
  dir: string,
  key: string,
  options: { binding?: string; objectId?: string; env?: string } = {}
): {
  projectDir: string;
  binding: string | null;
  objectId: string;
  found: boolean;
  object: R2ObjectSummary | null;
} {
  const config = loadWranglerProject(dir, options.env);
  const mapped = mapR2Bindings(config.stateDir, config.r2Buckets).filter((r) => r.sqlite !== null);

  let target: MappedResource | undefined;
  if (options.binding) {
    target = mapped.find((r) => r.binding?.toLowerCase() === options.binding!.toLowerCase());
  } else if (options.objectId) {
    target = mapped.find((r) => r.sqlite!.objectId.toLowerCase().startsWith(options.objectId!.toLowerCase()));
  } else if (mapped.length === 1) {
    target = mapped[0];
  }

  if (!target || !target.sqlite) {
    throw new Error(`No matching local R2 bucket SQLite store found under ${config.stateDir}.`);
  }

  const row = withReadOnlyDb(target.sqlite.sqlitePath, (db) => {
    const hasObjects = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_mf_objects'")
      .get();
    if (!hasObjects) {
      return undefined;
    }
    return db.prepare("SELECT * FROM _mf_objects WHERE key = ? LIMIT 1").get(key) as
      | Record<string, unknown>
      | undefined;
  });

  return {
    projectDir: config.projectDir,
    binding: target.binding,
    objectId: target.sqlite.objectId,
    found: Boolean(row),
    object: row ? mapR2Row(row, target.blobsDir) : null,
  };
}

export function queryLocalTraces(
  dir: string,
  options: {
    traceId?: string;
    service?: string;
    kind?: string;
    outcome?: string;
    errorsOnly?: boolean;
    level?: string;
    search?: string;
    limit?: number;
    includeLogs?: boolean;
  } = {}
): LocalTracesResult {
  const config = loadWranglerProject(dir);
  const obsFiles = getObsSqliteFiles(config.stateDir);
  const limit = Math.max(1, Math.min(options.limit ?? 50, 500));
  const includeLogs = options.includeLogs ?? true;

  const stores: LocalTracesResult["stores"] = [];
  const spans: TraceSpanRecord[] = [];
  const logs: TraceLogRecord[] = [];
  let truncatedSpans = false;
  let truncatedLogs = false;

  for (const file of obsFiles) {
    let totalSpans = 0;
    let totalLogs = 0;
    let errorSpans = 0;
    const services: string[] = [];
    const outcomes: Record<string, number> = {};

    try {
      withReadOnlyDb(file.sqlitePath, (db) => {
        const tables = new Set(
          (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(
            (r) => r.name
          )
        );

        if (tables.has("spans")) {
          totalSpans = Number(
            ((db.prepare("SELECT COUNT(*) AS c FROM spans").get() as { c: number } | undefined)?.c) ?? 0
          );
          errorSpans = Number(
            ((db
              .prepare(
                "SELECT COUNT(*) AS c FROM spans WHERE error IS NOT NULL OR (outcome IS NOT NULL AND outcome NOT IN ('ok', 'unknown'))"
              )
              .get() as { c: number } | undefined)?.c) ?? 0
          );

          for (const r of db
            .prepare("SELECT DISTINCT service FROM spans WHERE service IS NOT NULL ORDER BY service")
            .all() as Array<{ service: string }>) {
            services.push(r.service);
          }
          for (const r of db
            .prepare("SELECT COALESCE(outcome, 'null') AS outcome, COUNT(*) AS c FROM spans GROUP BY outcome")
            .all() as Array<{ outcome: string; c: number }>) {
            outcomes[r.outcome] = Number(r.c);
          }

          if (spans.length < limit) {
            const where: string[] = [];
            const params: Array<string | number> = [];

            if (options.traceId) {
              where.push("trace_id = ?");
              params.push(options.traceId);
            }
            if (options.service) {
              where.push("service = ?");
              params.push(options.service);
            }
            if (options.kind) {
              where.push("kind = ?");
              params.push(options.kind);
            }
            if (options.outcome) {
              where.push("outcome = ?");
              params.push(options.outcome);
            }
            if (options.errorsOnly) {
              where.push("(error IS NOT NULL OR (outcome IS NOT NULL AND outcome NOT IN ('ok', 'unknown')))");
            }
            if (options.search) {
              where.push("(name LIKE ? OR error LIKE ? OR service LIKE ?)");
              const pat = `%${options.search}%`;
              params.push(pat, pat, pat);
            }

            const remaining = limit - spans.length;
            const sql = `SELECT trace_id, span_id, parent_id, service, name, kind, start_ms, duration_ms, outcome, error, attributes, created_at
              FROM spans
              ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
              ORDER BY start_ms DESC
              LIMIT ?`;

            const rows = db.prepare(sql).all(...params, remaining + 1) as Array<Record<string, unknown>>;
            if (rows.length > remaining) {
              truncatedSpans = true;
              rows.length = remaining;
            }

            for (const row of rows) {
              const decodedAttr = decodeSpanAttributes(row["attributes"], true);
              spans.push({
                traceId: String(row["trace_id"] ?? ""),
                spanId: String(row["span_id"] ?? ""),
                parentId: typeof row["parent_id"] === "string" ? row["parent_id"] : null,
                service: typeof row["service"] === "string" ? row["service"] : null,
                name: typeof row["name"] === "string" ? row["name"] : null,
                kind: typeof row["kind"] === "string" ? row["kind"] : null,
                startMs: row["start_ms"] !== null && row["start_ms"] !== undefined ? Number(row["start_ms"]) : null,
                durationMs:
                  row["duration_ms"] !== null && row["duration_ms"] !== undefined
                    ? Number(row["duration_ms"])
                    : null,
                outcome: typeof row["outcome"] === "string" ? row["outcome"] : null,
                error: typeof row["error"] === "string" ? redactString(truncateString(row["error"])) : null,
                attributesFormat: decodedAttr.format,
                attributes: decodedAttr.value,
                createdAt: typeof row["created_at"] === "string" ? row["created_at"] : null,
              });
            }
          }
        }

        if (tables.has("logs")) {
          totalLogs = Number(
            ((db.prepare("SELECT COUNT(*) AS c FROM logs").get() as { c: number } | undefined)?.c) ?? 0
          );

          if (includeLogs && logs.length < limit) {
            const where: string[] = [];
            const params: Array<string | number> = [];

            if (options.traceId) {
              where.push("trace_id = ?");
              params.push(options.traceId);
            }
            if (options.level) {
              where.push("LOWER(level) = LOWER(?)");
              params.push(options.level);
            }
            if (options.errorsOnly) {
              where.push("LOWER(level) IN ('error', 'fatal')");
            }
            if (options.search) {
              where.push("(message LIKE ? OR operation LIKE ?)");
              const pat = `%${options.search}%`;
              params.push(pat, pat);
            }

            const remaining = limit - logs.length;
            const sql = `SELECT trace_id, span_id, seq, ts_ms, level, message, operation, created_at
              FROM logs
              ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
              ORDER BY ts_ms DESC, seq DESC
              LIMIT ?`;

            const rows = db.prepare(sql).all(...params, remaining + 1) as Array<Record<string, unknown>>;
            if (rows.length > remaining) {
              truncatedLogs = true;
              rows.length = remaining;
            }

            for (const row of rows) {
              logs.push({
                traceId: String(row["trace_id"] ?? ""),
                spanId: typeof row["span_id"] === "string" ? row["span_id"] : null,
                seq: Number(row["seq"] ?? 0),
                tsMs: row["ts_ms"] !== null && row["ts_ms"] !== undefined ? Number(row["ts_ms"]) : null,
                level: typeof row["level"] === "string" ? row["level"] : null,
                message:
                  typeof row["message"] === "string"
                    ? redactString(truncateString(row["message"]))
                    : null,
                operation: typeof row["operation"] === "string" ? row["operation"] : null,
                createdAt: typeof row["created_at"] === "string" ? row["created_at"] : null,
              });
            }
          }
        }
      });
    } catch {
      // Captured as 0 counts if unreadable
    }

    stores.push({
      sqlite: file,
      walWarning: file.walBytes >= LARGE_WAL_WARN_BYTES,
      totalSpans,
      totalLogs,
      errorSpans,
      services,
      outcomes,
    });
  }

  return {
    projectDir: config.projectDir,
    stores,
    spans,
    logs,
    truncatedSpans,
    truncatedLogs,
  };
}

export async function preflightCheck(
  dir: string,
  options: { env?: string; probeExplorer?: boolean; explorerPorts?: number[] } = {}
): Promise<PreflightReport> {
  const config = loadWranglerProject(dir, options.env);
  const explorer =
    options.probeExplorer === false
      ? {
          active: false,
          mode: "offline_only" as const,
          endpoint: null,
          port: null,
          statusCode: null,
          probedPorts: [],
        }
      : await probeLocalExplorer(options.explorerPorts);

  const checks: PreflightCheckItem[] = [];

  // 1. Config checks
  if (!config.configPath) {
    checks.push({
      id: "config.missing",
      severity: "fail",
      category: "config",
      message: "No wrangler.jsonc, wrangler.json, or wrangler.toml found in target directory.",
    });
  } else if (config.parseError) {
    checks.push({
      id: "config.parse_error",
      severity: "fail",
      category: "config",
      message: `Failed to parse ${path.basename(config.configPath)}: ${config.parseError}`,
    });
  } else {
    checks.push({
      id: "config.loaded",
      severity: "ok",
      category: "config",
      message: `Loaded ${path.basename(config.configPath)} (${config.configFormat})${config.name ? ` for worker "${config.name}"` : ""}.`,
      details: {
        format: config.configFormat,
        environments: config.environments,
      },
    });

    if (!config.name) {
      checks.push({
        id: "config.missing_name",
        severity: "warn",
        category: "config",
        message: "Worker 'name' is not declared in wrangler config.",
      });
    }
    if (!config.compatibilityDate) {
      checks.push({
        id: "config.missing_compatibility_date",
        severity: "warn",
        category: "config",
        message: "Missing 'compatibility_date' in wrangler config.",
      });
    }
    if (config.main && !fs.existsSync(path.resolve(config.projectDir, config.main))) {
      checks.push({
        id: "config.missing_main",
        severity: "fail",
        category: "config",
        message: `Configured main entrypoint does not exist: ${config.main}`,
      });
    }

    // 1b. Static KV/D1 binding ID, preview isolation, and env.<name> non-inheritable drift checks
    checks.push(...analyzeBindingPreflight(config, { env: options.env }));
  }

  // 2. `.dev.vars` key-only reconciliation (NEVER reads or returns values)
  const defaultDevVars = config.devVars.find((d) => !d.env);
  const targetEnvDevVars = options.env ? config.devVars.find((d) => d.env === options.env) : undefined;
  const activeDevVars = targetEnvDevVars ?? defaultDevVars;

  if (config.exampleVarsKeys.length > 0) {
    const presentKeys = new Set([...(activeDevVars?.keys ?? []), ...config.varsKeys]);
    const missingFromLocal = config.exampleVarsKeys.filter((k) => !presentKeys.has(k));
    if (missingFromLocal.length > 0) {
      checks.push({
        id: "secrets.missing_dev_vars_keys",
        severity: "warn",
        category: "secrets",
        message: `${missingFromLocal.length} key(s) from example env template are missing in local .dev.vars / wrangler vars (names only).`,
        details: { missingKeys: missingFromLocal },
      });
    } else {
      checks.push({
        id: "secrets.dev_vars_complete",
        severity: "ok",
        category: "secrets",
        message: `All ${config.exampleVarsKeys.length} example template variable key(s) are accounted for (values not inspected).`,
      });
    }
  } else if (config.devVars.length > 0) {
    checks.push({
      id: "secrets.dev_vars_detected",
      severity: "info",
      category: "secrets",
      message: `Detected ${config.devVars.length} .dev.vars file(s) with ${config.devVars.reduce((s, d) => s + d.keys.length, 0)} key name(s); values are never read.`,
      details: {
        files: config.devVars.map((d) => ({ file: d.file, keyCount: d.keys.length, keys: d.keys })),
      },
    });
  }

  if (activeDevVars && config.varsKeys.length > 0) {
    const overlap = activeDevVars.keys.filter((k) => config.varsKeys.includes(k));
    if (overlap.length > 0) {
      checks.push({
        id: "secrets.vars_overlap",
        severity: "warn",
        category: "secrets",
        message: `${overlap.length} key(s) appear in both wrangler [vars] and ${activeDevVars.file} (local override drift risk).`,
        details: { overlappingKeys: overlap },
      });
    }
  }

  // 3. Local state directory & bindings reconciliation
  if (!config.hasStateDir) {
    checks.push({
      id: "storage.no_state_dir",
      severity: "info",
      category: "storage",
      message: "No .wrangler/state/v3 directory present yet (run wrangler dev to initialize local state).",
    });
  } else {
    const counts = summarizeProjectState(config);

    // Check unmapped orphaned sqlite stores
    const unmappedTotal = counts.d1Unmapped + counts.kvUnmapped + counts.r2Unmapped;
    if (unmappedTotal > 0) {
      checks.push({
        id: "storage.unmapped_stores",
        severity: "warn",
        category: "storage",
        message: `Found ${unmappedTotal} unmapped local SQLite store(s) not matching current wrangler bindings (D1=${counts.d1Unmapped}, KV=${counts.kvUnmapped}, R2=${counts.r2Unmapped}).`,
        details: {
          d1Unmapped: counts.d1Unmapped,
          kvUnmapped: counts.kvUnmapped,
          r2Unmapped: counts.r2Unmapped,
        },
      });
    } else {
      checks.push({
        id: "storage.bindings_mapped",
        severity: "ok",
        category: "storage",
        message: `Local bindings clean (D1=${counts.d1Mapped}, KV=${counts.kvMapped}, R2=${counts.r2Mapped}, DO instances=${counts.doInstances}).`,
      });
    }

    // Large WAL warning
    if (counts.largeWalFiles.length > 0) {
      checks.push({
        id: "storage.large_wal",
        severity: "warn",
        category: "storage",
        message: `${counts.largeWalFiles.length} SQLite WAL file(s) exceed 1 MiB without checkpointing (total WAL ${(counts.totalWalBytes / (1024 * 1024)).toFixed(2)} MiB).`,
        details: { files: counts.largeWalFiles },
      });
    }

    // D1 local migration drift check
    const d1Insp = inspectD1(config.projectDir, { env: options.env });
    for (const dbInfo of d1Insp.databases) {
      if (dbInfo.status === "mapped" && dbInfo.binding) {
        const cfg = config.d1Databases.find((d) => d.binding === dbInfo.binding);
        const migDir = path.resolve(config.projectDir, cfg?.migrationsDir ?? "migrations");
        if (fs.existsSync(migDir) && fs.statSync(migDir).isDirectory()) {
          const sqlFiles = fs
            .readdirSync(migDir)
            .filter((f) => f.endsWith(".sql"))
            .sort();
          const appliedNames = new Set(dbInfo.appliedMigrations.map((m) => String(m.name ?? "")));
          const pending = sqlFiles.filter((f) => !appliedNames.has(f));
          if (pending.length > 0) {
            checks.push({
              id: `migrations.pending.${dbInfo.binding}`,
              severity: "warn",
              category: "migrations",
              message: `D1 binding "${dbInfo.binding}" has ${pending.length} unapplied migration file(s) in ${path.relative(config.projectDir, migDir)}.`,
              details: { binding: dbInfo.binding, pending },
            });
          } else if (sqlFiles.length > 0) {
            checks.push({
              id: `migrations.synced.${dbInfo.binding}`,
              severity: "ok",
              category: "migrations",
              message: `D1 binding "${dbInfo.binding}" has all ${sqlFiles.length} migration(s) applied.`,
            });
          }
        }
      }
    }

    // Durable Objects pending alarms check
    const doInsp = inspectDo(config.projectDir, { includeKvValues: false, env: options.env });
    const allAlarms = doInsp.namespaces.flatMap((ns) =>
      ns.pendingAlarms.map((a) => ({ namespace: ns.namespaceDir, ...a }))
    );
    const overdueAlarms = allAlarms.filter((a) => a.overdue);
    if (overdueAlarms.length > 0) {
      checks.push({
        id: "durable_objects.overdue_alarms",
        severity: "warn",
        category: "durable_objects",
        message: `${overdueAlarms.length} overdue Durable Object alarm(s) pending in local metadata.sqlite.`,
        details: { overdueCount: overdueAlarms.length, totalPending: allAlarms.length },
      });
    } else if (allAlarms.length > 0) {
      checks.push({
        id: "durable_objects.pending_alarms",
        severity: "info",
        category: "durable_objects",
        message: `${allAlarms.length} scheduled Durable Object alarm(s) pending.`,
      });
    }

    // Observability error span rate
    if (counts.observabilityStores > 0) {
      const traceSummary = queryLocalTraces(config.projectDir, { limit: 1, includeLogs: false });
      const errCount = traceSummary.stores.reduce((s, st) => s + st.errorSpans, 0);
      if (errCount > 0) {
        checks.push({
          id: "observability.error_spans",
          severity: "warn",
          category: "observability",
          message: `Local observability trace store contains ${errCount} error span(s) out of ${counts.observabilitySpans} total spans (${counts.observabilityLogs} logs).`,
          details: { errorSpans: errCount, totalSpans: counts.observabilitySpans, totalLogs: counts.observabilityLogs },
        });
      } else {
        checks.push({
          id: "observability.clean",
          severity: "ok",
          category: "observability",
          message: `Local observability store healthy: ${counts.observabilitySpans} spans, ${counts.observabilityLogs} logs, 0 error spans.`,
        });
      }
    }
  }

  // 4. Runtime mode check
  checks.push({
    id: "runtime.explorer",
    severity: "info",
    category: "runtime",
    message: explorer.active
      ? `Active wrangler dev Local Explorer detected at ${explorer.endpoint} (dual live+offline mode).`
      : "No active wrangler dev Local Explorer detected on default localhost ports (offline read-only mode).",
  });

  const summary = {
    ok: checks.filter((c) => c.severity === "ok").length,
    warn: checks.filter((c) => c.severity === "warn").length,
    fail: checks.filter((c) => c.severity === "fail").length,
    info: checks.filter((c) => c.severity === "info").length,
  };

  const status: PreflightReport["status"] =
    summary.fail > 0 ? "fail" : summary.warn > 0 ? "warn" : "pass";

  return {
    projectDir: config.projectDir,
    workerName: config.name,
    status,
    explorer,
    summary,
    checks,
  };
}
