import fs from "node:fs";
import path from "node:path";

export interface D1BindingConfig {
  binding: string;
  databaseName?: string;
  databaseId?: string;
  previewDatabaseId?: string;
  migrationsDir?: string;
}

export interface KvBindingConfig {
  binding: string;
  id?: string;
  previewId?: string;
}

export interface R2BindingConfig {
  binding: string;
  bucketName?: string;
  previewBucketName?: string;
}

export interface DurableObjectBindingConfig {
  name: string;
  className: string;
  scriptName?: string;
  environment?: string;
}

export interface MigrationConfig {
  tag: string;
  newClasses?: string[];
  newSqliteClasses?: string[];
  deletedClasses?: string[];
  renamedClasses?: Array<{ from: string; to: string }>;
}

export interface WorkflowBindingConfig {
  binding: string;
  name: string;
  className?: string;
}

export interface DevVarsKeyInventory {
  file: string;
  env?: string;
  keys: string[];
}

export interface BindingSectionInventory {
  d1Databases: D1BindingConfig[];
  kvNamespaces: KvBindingConfig[];
  r2Buckets: R2BindingConfig[];
  durableObjects: DurableObjectBindingConfig[];
}

export interface WranglerConfigSummary {
  configPath: string | null;
  configFormat: "jsonc" | "json" | "toml" | null;
  projectDir: string;
  stateDir: string;
  hasStateDir: boolean;
  name: string | null;
  main: string | null;
  compatibilityDate: string | null;
  compatibilityFlags: string[];
  accountId: string | null;
  observabilityEnabled: boolean;
  env: string | null;
  environments: string[];
  d1Databases: D1BindingConfig[];
  kvNamespaces: KvBindingConfig[];
  r2Buckets: R2BindingConfig[];
  durableObjects: DurableObjectBindingConfig[];
  topLevelBindings: BindingSectionInventory;
  envBindings: Record<string, BindingSectionInventory>;
  migrations: MigrationConfig[];
  workflows: WorkflowBindingConfig[];
  varsKeys: string[];
  devVars: DevVarsKeyInventory[];
  exampleVarsKeys: string[];
  parseError?: string;
}

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".wrangler",
  ".wrangler-local-mcp",
  "dist",
  "dist-test",
  "build",
  ".next",
  ".nuxt",
  ".svelte-kit",
  "coverage",
  "target",
  ".venv",
  "__pycache__",
]);

const CONFIG_CANDIDATES: Array<{ file: string; format: "jsonc" | "json" | "toml" }> = [
  { file: "wrangler.jsonc", format: "jsonc" },
  { file: "wrangler.json", format: "json" },
  { file: "wrangler.toml", format: "toml" },
];

/**
 * Strip single-line (//), multi-line (/* *\/) comments and trailing commas from JSONC
 * while preserving string literal contents verbatim.
 */
export function stripJsonc(input: string): string {
  let noComments = "";
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < input.length) {
    const ch = input[i]!;
    const next = input[i + 1];

    if (inString) {
      noComments += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      noComments += ch;
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < input.length && input[i] !== "\n" && input[i] !== "\r") {
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) {
        if (input[i] === "\n") {
          noComments += "\n";
        }
        i += 1;
      }
      i += 2;
      continue;
    }

    noComments += ch;
    i += 1;
  }

  // Second pass: remove trailing commas before `}` or `]` outside strings.
  let out = "";
  inString = false;
  escaped = false;
  for (let j = 0; j < noComments.length; j += 1) {
    const ch = noComments[j]!;
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === ",") {
      let k = j + 1;
      while (k < noComments.length && /\s/.test(noComments[k]!)) {
        k += 1;
      }
      const lookahead = noComments[k];
      if (lookahead === "}" || lookahead === "]") {
        continue;
      }
    }

    out += ch;
  }

  return out;
}

export function parseJsonc(input: string): Record<string, unknown> {
  const cleaned = stripJsonc(input);
  const parsed: unknown = JSON.parse(cleaned);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected JSON/JSONC root to be an object");
  }
  return parsed as Record<string, unknown>;
}

function stripTomlComment(line: string): string {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function splitTomlPath(rawPath: string): string[] {
  const segments: string[] = [];
  let cur = "";
  let inQuote: '"' | "'" | null = null;
  let escaped = false;

  for (let i = 0; i < rawPath.length; i += 1) {
    const ch = rawPath[i]!;
    if (inQuote) {
      if (inQuote === '"' && escaped) {
        cur += ch;
        escaped = false;
      } else if (inQuote === '"' && ch === "\\") {
        escaped = true;
      } else if (ch === inQuote) {
        inQuote = null;
      } else {
        cur += ch;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === ".") {
      const trimmed = cur.trim();
      if (trimmed.length > 0) {
        segments.push(trimmed);
      }
      cur = "";
    } else {
      cur += ch;
    }
  }

  const tail = cur.trim();
  if (tail.length > 0) {
    segments.push(tail);
  }
  return segments;
}

function splitTopLevel(input: string, delimiter: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let inQuote: '"' | "'" | null = null;
  let escaped = false;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (inQuote) {
      cur += ch;
      if (inQuote === '"' && escaped) {
        escaped = false;
      } else if (inQuote === '"' && ch === "\\") {
        escaped = true;
      } else if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      inQuote = ch;
      cur += ch;
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
      cur += ch;
      continue;
    }
    if (ch === "]") {
      bracketDepth -= 1;
      cur += ch;
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      cur += ch;
      continue;
    }
    if (ch === "}") {
      braceDepth -= 1;
      cur += ch;
      continue;
    }

    if (ch === delimiter && bracketDepth === 0 && braceDepth === 0) {
      parts.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }

  if (cur.trim().length > 0) {
    parts.push(cur);
  }
  return parts;
}

function findTopLevelEquals(line: string): number {
  let inQuote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (inQuote) {
      if (inQuote === '"' && escaped) {
        escaped = false;
      } else if (inQuote === '"' && ch === "\\") {
        escaped = true;
      } else if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === "=") {
      return i;
    }
  }
  return -1;
}

function unescapeTomlBasicString(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) {
      out += "\\";
      break;
    }
    switch (next) {
      case "b":
        out += "\b";
        i += 1;
        break;
      case "t":
        out += "\t";
        i += 1;
        break;
      case "n":
        out += "\n";
        i += 1;
        break;
      case "f":
        out += "\f";
        i += 1;
        break;
      case "r":
        out += "\r";
        i += 1;
        break;
      case '"':
        out += '"';
        i += 1;
        break;
      case "\\":
        out += "\\";
        i += 1;
        break;
      case "u": {
        const hex = raw.slice(i + 2, i + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCodePoint(parseInt(hex, 16));
          i += 5;
        } else {
          out += "\\u";
          i += 1;
        }
        break;
      }
      case "U": {
        const hex = raw.slice(i + 2, i + 10);
        if (/^[0-9a-fA-F]{8}$/.test(hex)) {
          out += String.fromCodePoint(parseInt(hex, 16));
          i += 9;
        } else {
          out += "\\U";
          i += 1;
        }
        break;
      }
      default:
        out += next;
        i += 1;
        break;
    }
  }
  return out;
}

function parseTomlValue(rawValue: string): unknown {
  const val = rawValue.trim();
  if (val.length === 0) {
    return "";
  }

  if (val.startsWith('"""') && val.endsWith('"""') && val.length >= 6) {
    const inner = val.slice(3, -3).replace(/^\r?\n/, "");
    return unescapeTomlBasicString(inner);
  }
  if (val.startsWith("'''") && val.endsWith("'''") && val.length >= 6) {
    return val.slice(3, -3).replace(/^\r?\n/, "");
  }
  if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
    return unescapeTomlBasicString(val.slice(1, -1));
  }
  if (val.startsWith("'") && val.endsWith("'") && val.length >= 2) {
    return val.slice(1, -1);
  }
  if (val === "true") {
    return true;
  }
  if (val === "false") {
    return false;
  }

  if (val.startsWith("[") && val.endsWith("]")) {
    const inner = val.slice(1, -1).trim();
    if (!inner) {
      return [];
    }
    return splitTopLevel(inner, ",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
      .map((item) => parseTomlValue(item));
  }

  if (val.startsWith("{") && val.endsWith("}")) {
    const inner = val.slice(1, -1).trim();
    const obj: Record<string, unknown> = {};
    if (!inner) {
      return obj;
    }
    for (const pair of splitTopLevel(inner, ",")) {
      const trimmedPair = pair.trim();
      if (!trimmedPair) {
        continue;
      }
      const eq = findTopLevelEquals(trimmedPair);
      if (eq === -1) {
        continue;
      }
      const keySegs = splitTomlPath(trimmedPair.slice(0, eq));
      const parsedVal = parseTomlValue(trimmedPair.slice(eq + 1));
      assignNested(obj, keySegs, parsedVal);
    }
    return obj;
  }

  // Hex / Octal / Binary integer
  if (/^0x[0-9a-fA-F_]+$/.test(val)) {
    return parseInt(val.replaceAll("_", ""), 16);
  }
  if (/^0o[0-7_]+$/.test(val)) {
    return parseInt(val.slice(2).replaceAll("_", ""), 8);
  }
  if (/^0b[01_]+$/.test(val)) {
    return parseInt(val.slice(2).replaceAll("_", ""), 2);
  }

  // Decimal integer or float
  if (/^[+-]?\d[\d_]*(\.\d[\d_]*)?([eE][+-]?\d[\d_]*)?$/.test(val)) {
    const n = Number(val.replaceAll("_", ""));
    if (!Number.isNaN(n)) {
      return n;
    }
  }

  // Date / timestamp or bare string fallback
  return val;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function assignNested(root: Record<string, unknown>, segments: string[], value: unknown): void {
  if (segments.length === 0) {
    return;
  }
  let target = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i]!;
    const existing = target[seg];
    if (Array.isArray(existing) && existing.length > 0 && isPlainObject(existing[existing.length - 1])) {
      target = existing[existing.length - 1] as Record<string, unknown>;
    } else if (isPlainObject(existing)) {
      target = existing;
    } else {
      const next: Record<string, unknown> = {};
      target[seg] = next;
      target = next;
    }
  }
  target[segments[segments.length - 1]!] = value;
}

function resolveTableTarget(
  root: Record<string, unknown>,
  segments: string[],
  isArrayTable: boolean
): Record<string, unknown> {
  let target = root;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    const isLast = i === segments.length - 1;
    const existing = target[seg];

    if (isLast && isArrayTable) {
      const entry: Record<string, unknown> = {};
      if (Array.isArray(existing)) {
        existing.push(entry);
      } else {
        target[seg] = [entry];
      }
      return entry;
    }

    if (Array.isArray(existing) && existing.length > 0 && isPlainObject(existing[existing.length - 1])) {
      target = existing[existing.length - 1] as Record<string, unknown>;
    } else if (isPlainObject(existing)) {
      target = existing;
    } else {
      const next: Record<string, unknown> = {};
      target[seg] = next;
      target = next;
    }
  }
  return target;
}

function countUnclosedDelimiters(text: string): number {
  let depth = 0;
  let inQuote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuote) {
      if (inQuote === '"' && escaped) {
        escaped = false;
      } else if (inQuote === '"' && ch === "\\") {
        escaped = true;
      } else if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === "[" || ch === "{") {
      depth += 1;
    } else if (ch === "]" || ch === "}") {
      depth -= 1;
    }
  }
  return depth;
}

/**
 * Zero-dependency TOML parser covering Wrangler's configuration surface:
 * tables, array-of-tables ([[...]]), nested [env.*], multiline arrays/strings, inline tables.
 */
export function parseToml(input: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  let currentTarget: Record<string, unknown> = root;
  const lines = input.replace(/\r\n/g, "\n").split("\n");

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    const cleaned = stripTomlComment(rawLine).trim();
    if (!cleaned) {
      continue;
    }

    if (cleaned.startsWith("[[") && cleaned.endsWith("]]")) {
      const header = cleaned.slice(2, -2).trim();
      currentTarget = resolveTableTarget(root, splitTomlPath(header), true);
      continue;
    }

    if (cleaned.startsWith("[") && cleaned.endsWith("]")) {
      const header = cleaned.slice(1, -1).trim();
      currentTarget = resolveTableTarget(root, splitTomlPath(header), false);
      continue;
    }

    const eqIdx = findTopLevelEquals(cleaned);
    if (eqIdx === -1) {
      continue;
    }

    const keyPart = cleaned.slice(0, eqIdx).trim();
    let valuePart = cleaned.slice(eqIdx + 1).trim();

    // Handle multiline triple-quoted strings
    if (
      (valuePart.startsWith('"""') && !(valuePart.length >= 6 && valuePart.endsWith('"""'))) ||
      (valuePart.startsWith("'''") && !(valuePart.length >= 6 && valuePart.endsWith("'''")))
    ) {
      const delim = valuePart.slice(0, 3);
      const chunks = [rawLine.slice(rawLine.indexOf("=") + 1).trimStart()];
      while (i + 1 < lines.length) {
        i += 1;
        const nextRaw = lines[i]!;
        chunks.push(nextRaw);
        if (nextRaw.includes(delim)) {
          break;
        }
      }
      valuePart = chunks.join("\n").trim();
    } else if (countUnclosedDelimiters(valuePart) > 0) {
      // Handle multiline arrays or inline tables
      let acc = valuePart;
      while (countUnclosedDelimiters(acc) > 0 && i + 1 < lines.length) {
        i += 1;
        const nextCleaned = stripTomlComment(lines[i]!).trim();
        if (nextCleaned) {
          acc += " " + nextCleaned;
        }
      }
      valuePart = acc;
    }

    const keySegments = splitTomlPath(keyPart);
    assignNested(currentTarget, keySegments, parseTomlValue(valuePart));
  }

  return root;
}

/**
 * Strictly parses ONLY variable key names from a `.dev.vars` or `.env.example` file.
 * Values are immediately discarded and never retained in memory or returned.
 */
export function parseDevVarsKeysOnly(filePath: string): string[] {
  if (!fs.existsSync(filePath)) {
    return [];
  }
  const content = fs.readFileSync(filePath, "utf8");
  const keys = new Set<string>();
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    let key = trimmed.slice(0, eqIndex).trim();
    if (key.startsWith("export ")) {
      key = key.slice("export ".length).trim();
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      keys.add(key);
    }
  }
  return Array.from(keys).sort();
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function asStringArray(v: unknown): string[] {
  if (!Array.isArray(v)) {
    return [];
  }
  return v.filter((item): item is string => typeof item === "string");
}

function asRecordArray(v: unknown): Record<string, unknown>[] {
  if (!Array.isArray(v)) {
    return [];
  }
  return v.filter((item): item is Record<string, unknown> => isPlainObject(item));
}

function extractD1(raw: Record<string, unknown>): D1BindingConfig[] {
  return asRecordArray(raw["d1_databases"])
    .map((entry) => ({
      binding: asString(entry["binding"]) ?? "",
      databaseName: asString(entry["database_name"]),
      databaseId: asString(entry["database_id"]),
      previewDatabaseId: asString(entry["preview_database_id"]),
      migrationsDir: asString(entry["migrations_dir"]),
    }))
    .filter((item) => item.binding.length > 0);
}

function extractKv(raw: Record<string, unknown>): KvBindingConfig[] {
  return asRecordArray(raw["kv_namespaces"])
    .map((entry) => ({
      binding: asString(entry["binding"]) ?? "",
      id: asString(entry["id"]),
      previewId: asString(entry["preview_id"]),
    }))
    .filter((item) => item.binding.length > 0);
}

function extractR2(raw: Record<string, unknown>): R2BindingConfig[] {
  return asRecordArray(raw["r2_buckets"])
    .map((entry) => ({
      binding: asString(entry["binding"]) ?? "",
      bucketName: asString(entry["bucket_name"]),
      previewBucketName: asString(entry["preview_bucket_name"]),
    }))
    .filter((item) => item.binding.length > 0);
}

function extractDo(raw: Record<string, unknown>): DurableObjectBindingConfig[] {
  const doSection = isPlainObject(raw["durable_objects"]) ? raw["durable_objects"] : {};
  return asRecordArray(doSection["bindings"])
    .map((entry) => ({
      name: asString(entry["name"]) ?? "",
      className: asString(entry["class_name"]) ?? "",
      scriptName: asString(entry["script_name"]),
      environment: asString(entry["environment"]),
    }))
    .filter((item) => item.name.length > 0 && item.className.length > 0);
}

function extractMigrations(raw: Record<string, unknown>): MigrationConfig[] {
  return asRecordArray(raw["migrations"])
    .map((entry) => ({
      tag: asString(entry["tag"]) ?? "",
      newClasses: asStringArray(entry["new_classes"]),
      newSqliteClasses: asStringArray(entry["new_sqlite_classes"]),
      deletedClasses: asStringArray(entry["deleted_classes"]),
      renamedClasses: asRecordArray(entry["renamed_classes"])
        .map((r) => ({ from: asString(r["from"]) ?? "", to: asString(r["to"]) ?? "" }))
        .filter((r) => r.from.length > 0 && r.to.length > 0),
    }))
    .filter((item) => item.tag.length > 0);
}

function extractWorkflows(raw: Record<string, unknown>): WorkflowBindingConfig[] {
  return asRecordArray(raw["workflows"])
    .map((entry) => ({
      binding: asString(entry["binding"]) ?? "",
      name: asString(entry["name"]) ?? "",
      className: asString(entry["class_name"]),
    }))
    .filter((item) => item.binding.length > 0 || item.name.length > 0);
}

function extractObservabilityEnabled(raw: Record<string, unknown>): boolean {
  const obs = raw["observability"];
  if (typeof obs === "boolean") {
    return obs;
  }
  if (isPlainObject(obs)) {
    if (typeof obs["enabled"] === "boolean") {
      return obs["enabled"];
    }
    if (isPlainObject(obs["logs"]) && obs["logs"]["enabled"] === true) {
      return true;
    }
    if (isPlainObject(obs["traces"]) && obs["traces"]["enabled"] === true) {
      return true;
    }
  }
  return false;
}

function collectDevVarsInventory(projectDir: string): {
  devVars: DevVarsKeyInventory[];
  exampleVarsKeys: string[];
} {
  const devVars: DevVarsKeyInventory[] = [];
  const exampleKeys = new Set<string>();

  let entries: string[] = [];
  try {
    entries = fs.readdirSync(projectDir);
  } catch {
    return { devVars, exampleVarsKeys: [] };
  }

  for (const entry of entries.sort()) {
    const fullPath = path.join(projectDir, entry);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(fullPath);
    } catch {
      continue;
    }
    if (!stat.isFile()) {
      continue;
    }

    if (entry === ".dev.vars.example" || entry === ".env.example") {
      for (const k of parseDevVarsKeysOnly(fullPath)) {
        exampleKeys.add(k);
      }
      continue;
    }

    if (entry === ".dev.vars") {
      devVars.push({ file: entry, keys: parseDevVarsKeysOnly(fullPath) });
    } else if (entry.startsWith(".dev.vars.") && !entry.endsWith(".example") && !entry.endsWith(".sample")) {
      const env = entry.slice(".dev.vars.".length);
      devVars.push({ file: entry, env, keys: parseDevVarsKeysOnly(fullPath) });
    }
  }

  return { devVars, exampleVarsKeys: Array.from(exampleKeys).sort() };
}

export function assertExistingDirectory(dir: string): string {
  const resolved = path.resolve(dir);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new Error(`Directory does not exist: ${resolved}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`Path is not a directory: ${resolved}`);
  }
  return resolved;
}

export function loadWranglerProject(dir: string, envName?: string): WranglerConfigSummary {
  const projectDir = assertExistingDirectory(dir);
  const stateDir = path.join(projectDir, ".wrangler", "state", "v3");
  const hasStateDir = fs.existsSync(stateDir) && fs.statSync(stateDir).isDirectory();
  const { devVars, exampleVarsKeys } = collectDevVarsInventory(projectDir);

  let configPath: string | null = null;
  let configFormat: "jsonc" | "json" | "toml" | null = null;

  for (const candidate of CONFIG_CANDIDATES) {
    const full = path.join(projectDir, candidate.file);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      configPath = full;
      configFormat = candidate.format;
      break;
    }
  }

  const base: WranglerConfigSummary = {
    configPath,
    configFormat,
    projectDir,
    stateDir,
    hasStateDir,
    name: null,
    main: null,
    compatibilityDate: null,
    compatibilityFlags: [],
    accountId: null,
    observabilityEnabled: false,
    env: envName ?? null,
    environments: [],
    d1Databases: [],
    kvNamespaces: [],
    r2Buckets: [],
    durableObjects: [],
    topLevelBindings: {
      d1Databases: [],
      kvNamespaces: [],
      r2Buckets: [],
      durableObjects: [],
    },
    envBindings: {},
    migrations: [],
    workflows: [],
    varsKeys: [],
    devVars,
    exampleVarsKeys,
  };

  if (!configPath || !configFormat) {
    return base;
  }

  let raw: Record<string, unknown>;
  try {
    const text = fs.readFileSync(configPath, "utf8");
    raw = configFormat === "toml" ? parseToml(text) : parseJsonc(text);
  } catch (err) {
    base.parseError = err instanceof Error ? err.message : String(err);
    return base;
  }

  const envMap = isPlainObject(raw["env"]) ? raw["env"] : {};
  const environments = Object.keys(envMap).sort();
  const envSection = envName && isPlainObject(envMap[envName]) ? (envMap[envName] as Record<string, unknown>) : null;
  const effective: Record<string, unknown> = envSection ? { ...raw, ...envSection } : raw;

  const topLevelBindings: BindingSectionInventory = {
    d1Databases: extractD1(raw),
    kvNamespaces: extractKv(raw),
    r2Buckets: extractR2(raw),
    durableObjects: extractDo(raw),
  };

  const envBindings: Record<string, BindingSectionInventory> = {};
  for (const key of environments) {
    const rawEnv = isPlainObject(envMap[key]) ? (envMap[key] as Record<string, unknown>) : {};
    envBindings[key] = {
      d1Databases: extractD1(rawEnv),
      kvNamespaces: extractKv(rawEnv),
      r2Buckets: extractR2(rawEnv),
      durableObjects: extractDo(rawEnv),
    };
  }

  const varsObj = isPlainObject(effective["vars"]) ? effective["vars"] : {};
  const effectiveD1 = extractD1(effective);
  const effectiveKv = extractKv(effective);
  const effectiveR2 = extractR2(effective);
  const effectiveDo = extractDo(effective);

  return {
    ...base,
    name: asString(effective["name"]) ?? asString(raw["name"]) ?? null,
    main: asString(effective["main"]) ?? asString(raw["main"]) ?? null,
    compatibilityDate: asString(effective["compatibility_date"]) ?? asString(raw["compatibility_date"]) ?? null,
    compatibilityFlags: asStringArray(effective["compatibility_flags"] ?? raw["compatibility_flags"]),
    accountId: asString(effective["account_id"]) ?? asString(raw["account_id"]) ?? null,
    observabilityEnabled: extractObservabilityEnabled(effective) || extractObservabilityEnabled(raw),
    environments,
    d1Databases: effectiveD1.length > 0 ? effectiveD1 : topLevelBindings.d1Databases,
    kvNamespaces: effectiveKv.length > 0 ? effectiveKv : topLevelBindings.kvNamespaces,
    r2Buckets: effectiveR2.length > 0 ? effectiveR2 : topLevelBindings.r2Buckets,
    durableObjects: effectiveDo.length > 0 ? effectiveDo : topLevelBindings.durableObjects,
    topLevelBindings,
    envBindings,
    migrations: extractMigrations(raw),
    workflows: extractWorkflows(effective).length > 0 ? extractWorkflows(effective) : extractWorkflows(raw),
    varsKeys: Object.keys(varsObj).sort(),
  };
}

export function discoverWranglerProjects(rootDir: string, maxDepth = 4): WranglerConfigSummary[] {
  const resolvedRoot = assertExistingDirectory(rootDir);
  const foundDirs = new Set<string>();

  function visit(dir: string, depth: number): void {
    if (depth > maxDepth) {
      return;
    }

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    let hasConfig = false;
    for (const ent of entries) {
      if (ent.isFile() && CONFIG_CANDIDATES.some((c) => c.file === ent.name)) {
        hasConfig = true;
        break;
      }
    }

    const statePath = path.join(dir, ".wrangler", "state", "v3");
    const hasState = fs.existsSync(statePath) && fs.statSync(statePath).isDirectory();

    if (hasConfig || hasState) {
      foundDirs.add(dir);
    }

    for (const ent of entries) {
      if (!ent.isDirectory()) {
        continue;
      }
      if (SKIP_DIRS.has(ent.name)) {
        continue;
      }
      visit(path.join(dir, ent.name), depth + 1);
    }
  }

  visit(resolvedRoot, 0);

  return Array.from(foundDirs)
    .sort()
    .map((dir) => loadWranglerProject(dir));
}
