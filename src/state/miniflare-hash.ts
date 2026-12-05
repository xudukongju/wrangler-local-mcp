import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  D1BindingConfig,
  KvBindingConfig,
  R2BindingConfig,
} from "../config/wrangler-config.js";

export const MINIFLARE_KV_UNIQUE_KEY = "miniflare-KVNamespaceObject";
export const MINIFLARE_D1_UNIQUE_KEY = "miniflare-D1DatabaseObject";
export const MINIFLARE_R2_UNIQUE_KEY = "miniflare-R2BucketObject";
export const MINIFLARE_OBS_UNIQUE_KEY = "miniflare-wobs-trace-store";

export type ResourceMappingStatus = "mapped" | "not_initialized" | "unmapped";

export interface SqliteFileStats {
  sqlitePath: string;
  fileName: string;
  objectId: string;
  sqliteBytes: number;
  walBytes: number;
  shmBytes: number;
  totalBytes: number;
}

export interface MappedResource {
  kind: "d1" | "kv" | "r2";
  status: ResourceMappingStatus;
  binding: string | null;
  configuredId: string | null;
  matchedIdentifier: string | null;
  matchQuality: "exact_64" | "prefix_32" | "blob_reverse_64" | null;
  sqlite: SqliteFileStats | null;
  blobsDir: string | null;
  blobCount: number;
}

const HEX_64_SQLITE_RE = /^([0-9a-f]{64})\.sqlite$/i;

/**
 * Exact Miniflare v3 / workerd Durable Object ID derivation from (uniqueKey, name):
 *   key      = SHA-256(uniqueKey)
 *   nameHmac = HMAC-SHA256(key, name)[0..16]
 *   hmac     = HMAC-SHA256(key, nameHmac)[0..16]
 *   objectId = hex(nameHmac || hmac) (64 lowercase hex characters)
 */
export function computeMiniflareObjectId(uniqueKey: string, name: string): string {
  const key = crypto.createHash("sha256").update(uniqueKey).digest();
  const nameHmac = crypto.createHmac("sha256", key).update(name).digest().subarray(0, 16);
  const hmac = crypto.createHmac("sha256", key).update(nameHmac).digest().subarray(0, 16);
  return Buffer.concat([nameHmac, hmac]).toString("hex");
}

export function getSqliteFileStats(sqlitePath: string): SqliteFileStats {
  const fileName = path.basename(sqlitePath);
  const objectId = fileName.replace(/\.sqlite$/i, "");
  const safeSize = (p: string): number => {
    try {
      return fs.statSync(p).size;
    } catch {
      return 0;
    }
  };
  const sqliteBytes = safeSize(sqlitePath);
  const walBytes = safeSize(`${sqlitePath}-wal`);
  const shmBytes = safeSize(`${sqlitePath}-shm`);
  return {
    sqlitePath,
    fileName,
    objectId,
    sqliteBytes,
    walBytes,
    shmBytes,
    totalBytes: sqliteBytes + walBytes + shmBytes,
  };
}

export function listObjectSqliteFiles(dirPath: string): SqliteFileStats[] {
  if (!fs.existsSync(dirPath)) {
    return [];
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }

  const results: SqliteFileStats[] = [];
  for (const ent of entries) {
    if (!ent.isFile()) {
      continue;
    }
    if (ent.name === "metadata.sqlite") {
      continue;
    }
    if (!HEX_64_SQLITE_RE.test(ent.name)) {
      continue;
    }
    results.push(getSqliteFileStats(path.join(dirPath, ent.name)));
  }

  return results.sort((a, b) => a.fileName.localeCompare(b.fileName));
}

function scanBlobDirectories(kindRootDir: string, uniqueKey: string): Map<string, { dirName: string; blobsDir: string; blobCount: number }> {
  const byObjectId = new Map<string, { dirName: string; blobsDir: string; blobCount: number }>();
  if (!fs.existsSync(kindRootDir)) {
    return byObjectId;
  }

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(kindRootDir, { withFileTypes: true });
  } catch {
    return byObjectId;
  }

  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name === uniqueKey) {
      continue;
    }
    const blobsDir = path.join(kindRootDir, ent.name, "blobs");
    if (!fs.existsSync(blobsDir)) {
      continue;
    }
    let blobCount = 0;
    try {
      blobCount = fs.readdirSync(blobsDir).length;
    } catch {
      blobCount = 0;
    }
    const objectId = computeMiniflareObjectId(uniqueKey, ent.name);
    byObjectId.set(objectId, { dirName: ent.name, blobsDir, blobCount });
  }

  return byObjectId;
}

function findMatchingSqlite(
  uniqueKey: string,
  candidates: string[],
  available: SqliteFileStats[],
  usedIds: Set<string>
): { sqlite: SqliteFileStats; identifier: string; matchQuality: "exact_64" | "prefix_32" } | null {
  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    const expected = computeMiniflareObjectId(uniqueKey, candidate);
    const exact = available.find((f) => !usedIds.has(f.objectId) && f.objectId.toLowerCase() === expected);
    if (exact) {
      return { sqlite: exact, identifier: candidate, matchQuality: "exact_64" };
    }
    const prefix32 = expected.slice(0, 32);
    const pref = available.find((f) => !usedIds.has(f.objectId) && f.objectId.toLowerCase().startsWith(prefix32));
    if (pref) {
      return { sqlite: pref, identifier: candidate, matchQuality: "prefix_32" };
    }
  }
  return null;
}

function countBlobs(blobsDir: string | null): number {
  if (!blobsDir || !fs.existsSync(blobsDir)) {
    return 0;
  }
  try {
    return fs.readdirSync(blobsDir).length;
  } catch {
    return 0;
  }
}

export function mapD1Bindings(stateDir: string, bindings: D1BindingConfig[]): MappedResource[] {
  const sqliteDir = path.join(stateDir, "d1", MINIFLARE_D1_UNIQUE_KEY);
  const available = listObjectSqliteFiles(sqliteDir);
  const used = new Set<string>();
  const mapped: MappedResource[] = [];

  for (const b of bindings) {
    const candidates = [b.previewDatabaseId, b.databaseId, b.databaseName, b.binding].filter(
      (v): v is string => Boolean(v)
    );
    const match = findMatchingSqlite(MINIFLARE_D1_UNIQUE_KEY, candidates, available, used);
    if (match) {
      used.add(match.sqlite.objectId);
      mapped.push({
        kind: "d1",
        status: "mapped",
        binding: b.binding,
        configuredId: b.databaseId ?? b.previewDatabaseId ?? b.databaseName ?? null,
        matchedIdentifier: match.identifier,
        matchQuality: match.matchQuality,
        sqlite: match.sqlite,
        blobsDir: null,
        blobCount: 0,
      });
    } else {
      mapped.push({
        kind: "d1",
        status: "not_initialized",
        binding: b.binding,
        configuredId: b.databaseId ?? b.previewDatabaseId ?? b.databaseName ?? null,
        matchedIdentifier: null,
        matchQuality: null,
        sqlite: null,
        blobsDir: null,
        blobCount: 0,
      });
    }
  }

  for (const file of available) {
    if (used.has(file.objectId)) {
      continue;
    }
    mapped.push({
      kind: "d1",
      status: "unmapped",
      binding: null,
      configuredId: null,
      matchedIdentifier: null,
      matchQuality: null,
      sqlite: file,
      blobsDir: null,
      blobCount: 0,
    });
  }

  return mapped;
}

export function mapKvBindings(stateDir: string, bindings: KvBindingConfig[]): MappedResource[] {
  const kindRoot = path.join(stateDir, "kv");
  const sqliteDir = path.join(kindRoot, MINIFLARE_KV_UNIQUE_KEY);
  const available = listObjectSqliteFiles(sqliteDir);
  const blobMap = scanBlobDirectories(kindRoot, MINIFLARE_KV_UNIQUE_KEY);
  const used = new Set<string>();
  const mapped: MappedResource[] = [];

  for (const b of bindings) {
    const candidates = [b.previewId, b.id, b.binding].filter((v): v is string => Boolean(v));
    const match = findMatchingSqlite(MINIFLARE_KV_UNIQUE_KEY, candidates, available, used);
    if (match) {
      used.add(match.sqlite.objectId);
      const blobEntry = blobMap.get(match.sqlite.objectId.toLowerCase());
      const candidateBlobsDir = path.join(kindRoot, match.identifier, "blobs");
      const blobsDir = blobEntry?.blobsDir ?? (fs.existsSync(candidateBlobsDir) ? candidateBlobsDir : null);
      mapped.push({
        kind: "kv",
        status: "mapped",
        binding: b.binding,
        configuredId: b.id ?? b.previewId ?? null,
        matchedIdentifier: match.identifier,
        matchQuality: match.matchQuality,
        sqlite: match.sqlite,
        blobsDir,
        blobCount: blobEntry?.blobCount ?? countBlobs(blobsDir),
      });
    } else {
      mapped.push({
        kind: "kv",
        status: "not_initialized",
        binding: b.binding,
        configuredId: b.id ?? b.previewId ?? null,
        matchedIdentifier: null,
        matchQuality: null,
        sqlite: null,
        blobsDir: null,
        blobCount: 0,
      });
    }
  }

  for (const file of available) {
    if (used.has(file.objectId)) {
      continue;
    }
    const blobEntry = blobMap.get(file.objectId.toLowerCase());
    mapped.push({
      kind: "kv",
      status: "unmapped",
      binding: null,
      configuredId: null,
      matchedIdentifier: blobEntry?.dirName ?? null,
      matchQuality: blobEntry ? "blob_reverse_64" : null,
      sqlite: file,
      blobsDir: blobEntry?.blobsDir ?? null,
      blobCount: blobEntry?.blobCount ?? 0,
    });
  }

  return mapped;
}

export function mapR2Bindings(stateDir: string, bindings: R2BindingConfig[]): MappedResource[] {
  const kindRoot = path.join(stateDir, "r2");
  const sqliteDir = path.join(kindRoot, MINIFLARE_R2_UNIQUE_KEY);
  const available = listObjectSqliteFiles(sqliteDir);
  const blobMap = scanBlobDirectories(kindRoot, MINIFLARE_R2_UNIQUE_KEY);
  const used = new Set<string>();
  const mapped: MappedResource[] = [];

  for (const b of bindings) {
    const candidates = [b.previewBucketName, b.bucketName, b.binding].filter((v): v is string => Boolean(v));
    const match = findMatchingSqlite(MINIFLARE_R2_UNIQUE_KEY, candidates, available, used);
    if (match) {
      used.add(match.sqlite.objectId);
      const blobEntry = blobMap.get(match.sqlite.objectId.toLowerCase());
      const candidateBlobsDir = path.join(kindRoot, match.identifier, "blobs");
      const blobsDir = blobEntry?.blobsDir ?? (fs.existsSync(candidateBlobsDir) ? candidateBlobsDir : null);
      mapped.push({
        kind: "r2",
        status: "mapped",
        binding: b.binding,
        configuredId: b.bucketName ?? b.previewBucketName ?? null,
        matchedIdentifier: match.identifier,
        matchQuality: match.matchQuality,
        sqlite: match.sqlite,
        blobsDir,
        blobCount: blobEntry?.blobCount ?? countBlobs(blobsDir),
      });
    } else {
      mapped.push({
        kind: "r2",
        status: "not_initialized",
        binding: b.binding,
        configuredId: b.bucketName ?? b.previewBucketName ?? null,
        matchedIdentifier: null,
        matchQuality: null,
        sqlite: null,
        blobsDir: null,
        blobCount: 0,
      });
    }
  }

  for (const file of available) {
    if (used.has(file.objectId)) {
      continue;
    }
    const blobEntry = blobMap.get(file.objectId.toLowerCase());
    mapped.push({
      kind: "r2",
      status: "unmapped",
      binding: null,
      configuredId: null,
      matchedIdentifier: blobEntry?.dirName ?? null,
      matchQuality: blobEntry ? "blob_reverse_64" : null,
      sqlite: file,
      blobsDir: blobEntry?.blobsDir ?? null,
      blobCount: blobEntry?.blobCount ?? 0,
    });
  }

  return mapped;
}
