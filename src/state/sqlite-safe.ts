import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export const DEFAULT_QUERY_LIMIT = 100;
export const MAX_QUERY_LIMIT = 1000;
export const DEFAULT_MAX_CELL_BYTES = 4096;

export interface SafeQueryOptions {
  limit?: number;
  maxCellBytes?: number;
  redact?: boolean;
}

export interface SafeQueryResult {
  columns: string[];
  rows: Record<string, unknown>[];
  rowCount: number;
  truncated: boolean;
  limit: number;
  durationMs: number;
}

const ALLOWED_START_KEYWORDS = new Set(["SELECT", "WITH", "EXPLAIN", "PRAGMA"]);

const FORBIDDEN_KEYWORDS = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "REPLACE",
  "DROP",
  "ALTER",
  "CREATE",
  "ATTACH",
  "DETACH",
  "VACUUM",
  "REINDEX",
  "LOAD_EXTENSION",
  "BEGIN",
  "COMMIT",
  "ROLLBACK",
  "SAVEPOINT",
  "RELEASE",
  "ANALYZE",
  "TRIGGER",
  "UPSERT",
  "RETURNING",
]);

const ALLOWED_READONLY_PRAGMAS = new Set([
  "TABLE_INFO",
  "TABLE_XINFO",
  "INDEX_LIST",
  "INDEX_INFO",
  "INDEX_XINFO",
  "FOREIGN_KEY_LIST",
  "DATABASE_LIST",
  "TABLE_LIST",
  "JOURNAL_MODE",
  "PAGE_SIZE",
  "PAGE_COUNT",
  "FREELIST_COUNT",
  "ENCODING",
  "USER_VERSION",
  "SCHEMA_VERSION",
  "COMPILE_OPTIONS",
]);

const NON_SENSITIVE_FIELD_NAMES = new Set([
  "key",
  "primary_key",
  "foreign_key",
  "sort_key",
  "partition_key",
  "cache_key",
  "public_key",
  "idempotency_key",
  "unique_key",
  "lookup_key",
  "row_key",
  "hash_key",
  "range_key",
  "object_key",
  "r2_key",
  "kv_key",
  "storage_key",
  "binding_key",
  "shard_key",
  "composite_key",
  "index_key",
  "routing_key",
  "join_key",
  "group_key",
  "parent_key",
  "entry_key",
  "record_key",
  "blob_key",
  "asset_key",
  "file_key",
  "s3_key",
  "meta_key",
  "metadata_key",
  "key_id",
  "key_name",
  "key_type",
  "key_count",
  "key_prefix",
  "token_count",
  "max_tokens",
  "input_tokens",
  "output_tokens",
  "total_tokens",
  "prompt_tokens",
  "completion_tokens",
  "token_type",
  "token_limit",
  "password_hash_algo",
]);

const SENSITIVE_FIELD_EXACT = new Set([
  "private_key",
  "secret",
  "secret_key",
  "client_secret",
  "api_secret",
  "password",
  "passwd",
  "pwd",
  "passphrase",
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "session_token",
  "api_key",
  "authorization",
  "cookie",
  "set_cookie",
  "x_api_key",
  "cf_access_client_secret",
  "recovery",
  "recovery_code",
  "vapid_private_key",
  "credential",
  "credentials",
]);

const SENSITIVE_FIELD_SUFFIXES = [
  "_secret",
  "_password",
  "_passwd",
  "_pwd",
  "_passphrase",
  "_private_key",
  "_api_key",
  "_key",
  "_access_token",
  "_refresh_token",
  "_auth_token",
  "_token",
  "_bearer",
  "_credential",
  "_credentials",
  "_cookie",
];

const FORBIDDEN_QUOTED_IDENTIFIERS = new Set(["LOAD_EXTENSION"]);

/**
 * Open a SQLite database strictly in read-only mode with query_only + busy_timeout safeguards.
 */
export function openReadOnlyDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 1000;");
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

export function withReadOnlyDb<T>(dbPath: string, fn: (db: DatabaseSync) => T): T {
  const db = openReadOnlyDb(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/**
 * Strip SQL comments and string/identifier literals to inspect structural tokens safely.
 * Also captures unquoted names of delimited identifiers ("...", `...`, [...]) so dangerous
 * function names cannot be smuggled past static checks via identifier quoting.
 */
function stripSqlLiteralsAndComments(sql: string): { stripped: string; quotedIdentifiers: string[] } {
  let out = "";
  const quotedIdentifiers: string[] = [];
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    // Line comment --
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < sql.length && sql[i] !== "\n") {
        i += 1;
      }
      out += " ";
      continue;
    }

    // Block comment /* ... */
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) {
        i += 1;
      }
      i += 2;
      out += " ";
      continue;
    }

    // Single-quoted string literal
    if (ch === "'") {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      out += " '' ";
      continue;
    }

    // Double-quoted or backtick identifier
    if (ch === '"' || ch === "`") {
      const quote = ch;
      let identText = "";
      i += 1;
      while (i < sql.length) {
        if (sql[i] === quote && sql[i + 1] === quote) {
          identText += quote;
          i += 2;
          continue;
        }
        if (sql[i] === quote) {
          i += 1;
          break;
        }
        identText += sql[i]!;
        i += 1;
      }
      quotedIdentifiers.push(identText);
      out += " IDENT ";
      continue;
    }

    // SQLite bracket-quoted identifier [...]
    if (ch === "[") {
      let identText = "";
      i += 1;
      while (i < sql.length && sql[i] !== "]") {
        identText += sql[i]!;
        i += 1;
      }
      if (i < sql.length && sql[i] === "]") {
        i += 1;
      }
      quotedIdentifiers.push(identText);
      out += " IDENT ";
      continue;
    }

    out += ch;
    i += 1;
  }
  return { stripped: out, quotedIdentifiers };
}

/**
 * Enforce strict read-only SQL guardrails:
 * - Single statement only (no internal semicolons)
 * - Allowed entry statements: SELECT, WITH, EXPLAIN, read-only PRAGMA (including schema-qualified)
 * - Blocks all write/DDL/extension/attach commands (including quoted load_extension)
 */
export function assertSafeReadOnlySql(sql: string): { normalizedSql: string; statementType: string } {
  if (typeof sql !== "string" || sql.trim().length === 0) {
    throw new Error("SQL query must be a non-empty string.");
  }

  const { stripped: rawStripped, quotedIdentifiers } = stripSqlLiteralsAndComments(sql);
  const stripped = rawStripped.trim();
  if (stripped.length === 0) {
    throw new Error("SQL query contains no executable statement.");
  }

  // Strip a single optional trailing semicolon and reject any remaining semicolons.
  const withoutTrailingSemi = stripped.replace(/;\s*$/, "");
  if (withoutTrailingSemi.includes(";")) {
    throw new Error("Multiple SQL statements are prohibited in read-only mode.");
  }

  const tokens = withoutTrailingSemi
    .split(/[^A-Za-z0-9_]+/)
    .map((t) => t.toUpperCase())
    .filter((t) => t.length > 0);

  const first = tokens[0];
  if (!first || !ALLOWED_START_KEYWORDS.has(first)) {
    throw new Error(`Disallowed SQL statement type '${first ?? ""}'. Only read-only SELECT, WITH, EXPLAIN, or whitelisted PRAGMA statements are permitted.`);
  }

  for (const token of tokens) {
    if (FORBIDDEN_KEYWORDS.has(token)) {
      throw new Error(`Forbidden SQL keyword '${token}' detected. Write, DDL, ATTACH, and extension operations are blocked.`);
    }
  }

  for (const ident of quotedIdentifiers) {
    const upper = ident.trim().toUpperCase();
    if (FORBIDDEN_QUOTED_IDENTIFIERS.has(upper)) {
      throw new Error(`Forbidden SQL identifier '${ident}' detected. Extension loading operations are blocked.`);
    }
  }

  if (first === "PRAGMA") {
    if (withoutTrailingSemi.includes("=")) {
      throw new Error("Writable PRAGMA assignments are prohibited.");
    }
    // Allow optional schema qualifier: PRAGMA [schema.]pragma_name[(arg)]
    const afterPragma = withoutTrailingSemi.replace(/^PRAGMA\s+/i, "").trim();
    const pragmaMatch = /^(?:(?:[A-Za-z_][A-Za-z0-9_]*|IDENT)\s*\.\s*)?([A-Za-z_][A-Za-z0-9_]*)/i.exec(afterPragma);
    const pragmaName = pragmaMatch?.[1]?.toUpperCase();
    if (!pragmaName || !ALLOWED_READONLY_PRAGMAS.has(pragmaName)) {
      throw new Error(`PRAGMA '${pragmaName ?? ""}' is not in the read-only allowlist.`);
    }
  }

  // Also strip optional trailing semicolon from the original SQL for clean execution.
  const normalizedSql = sql.trim().replace(/;\s*$/, "");
  return { normalizedSql, statementType: first };
}

function normalizeFieldName(fieldName: string): string {
  return fieldName
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/[-\s.]+/g, "_")
    .toLowerCase();
}

export function isSensitiveFieldName(fieldName: string | undefined): boolean {
  if (!fieldName) {
    return false;
  }
  const normalized = normalizeFieldName(fieldName);
  if (NON_SENSITIVE_FIELD_NAMES.has(normalized)) {
    return false;
  }
  if (SENSITIVE_FIELD_EXACT.has(normalized)) {
    return true;
  }
  return SENSITIVE_FIELD_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

export function redactString(input: string): string {
  let out = input;

  // PEM private key blocks
  out = out.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    "[REDACTED:PEM_PRIVATE_KEY]"
  );

  // Authorization headers / Bearer & Basic tokens
  out = out.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "$1 [REDACTED:TOKEN]");
  out = out.replace(/\b(Basic)\s+[A-Za-z0-9+/=]{12,}/gi, "$1 [REDACTED:CREDENTIALS]");

  // JWT tokens (header.payload.signature)
  out = out.replace(
    /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    "[REDACTED:JWT]"
  );

  // Well-known API key prefixes
  out = out.replace(
    /\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|gh[po]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|xox[baprs]-[0-9A-Za-z-]{10,}|cf_[A-Za-z0-9_-]{20,})\b/g,
    "[REDACTED:API_KEY]"
  );

  return out;
}

export function redactSecrets(value: unknown, fieldName?: string, depth = 0): unknown {
  if (depth > 12) {
    return "[MAX_DEPTH]";
  }

  if (fieldName && isSensitiveFieldName(fieldName)) {
    if (value === null || value === undefined || value === "") {
      return value;
    }
    // Redact ANY non-empty value type (primitives, booleans, arrays, nested objects, binary)
    // so sensitive keys never fall through to unredacted recursive traversal.
    return "[REDACTED]";
  }

  if (typeof value === "string") {
    return redactString(value);
  }
  if (typeof value === "bigint") {
    return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
  }
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (value instanceof Uint8Array) {
    return formatBinarySummary(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSecrets(item, undefined, depth + 1));
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = redactSecrets(v, k, depth + 1);
  }
  return out;
}

export function formatBinarySummary(buf: Uint8Array): string {
  const hash = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 16);
  return `<binary ${buf.byteLength} bytes, sha256=${hash}>`;
}

export function truncateString(text: string, maxBytes = DEFAULT_MAX_CELL_BYTES): string {
  const byteLen = Buffer.byteLength(text, "utf8");
  if (byteLen <= maxBytes) {
    return text;
  }
  // Slice cleanly by UTF-8 bytes without splitting surrogate pairs awkwardly
  const sliced = Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8");
  return `${sliced}... [truncated ${byteLen - maxBytes} bytes]`;
}

export function sanitizeCellValue(
  value: unknown,
  columnName?: string,
  maxCellBytes = DEFAULT_MAX_CELL_BYTES,
  redact = true
): unknown {
  if (value === null || value === undefined) {
    return null;
  }
  if (value instanceof Uint8Array) {
    return formatBinarySummary(value);
  }
  if (typeof value === "bigint") {
    return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
  }
  if (typeof value === "string") {
    if (redact && isSensitiveFieldName(columnName)) {
      return value.length > 0 ? "[REDACTED]" : "";
    }
    const safe = redact ? redactString(value) : value;
    return truncateString(safe, maxCellBytes);
  }
  return value;
}

export function executeReadOnlyQuery(
  dbPath: string,
  sql: string,
  options: SafeQueryOptions = {}
): SafeQueryResult {
  const { normalizedSql } = assertSafeReadOnlySql(sql);
  const limit = Math.max(1, Math.min(options.limit ?? DEFAULT_QUERY_LIMIT, MAX_QUERY_LIMIT));
  const maxCellBytes = options.maxCellBytes ?? DEFAULT_MAX_CELL_BYTES;
  const redact = options.redact ?? true;

  const startedAt = Date.now();
  return withReadOnlyDb(dbPath, (db) => {
    const stmt = db.prepare(normalizedSql);
    const rows: Record<string, unknown>[] = [];
    let columns: string[] = [];
    let truncated = false;

    for (const rawRow of stmt.iterate()) {
      const record = rawRow as Record<string, unknown>;
      if (columns.length === 0) {
        columns = Object.keys(record);
      }
      if (rows.length >= limit) {
        truncated = true;
        break;
      }
      const cleanRow: Record<string, unknown> = {};
      for (const col of columns) {
        cleanRow[col] = sanitizeCellValue(record[col], col, maxCellBytes, redact);
      }
      rows.push(cleanRow);
    }

    return {
      columns,
      rows,
      rowCount: rows.length,
      truncated,
      limit,
      durationMs: Date.now() - startedAt,
    };
  });
}
