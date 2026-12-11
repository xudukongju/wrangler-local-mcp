import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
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
} from "../state/inspector.js";
import { createSnapshot, diffSnapshots, listSnapshots } from "../state/snapshot.js";

export const SERVER_NAME = "wrangler-local-mcp";

function resolveServerVersion(): string {
  try {
    // src/mcp/server.ts -> src/mcp/.. -> src/.. -> repo root; dist/mcp/server.js resolves the same way.
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
    if (typeof pkg.version === "string" && pkg.version.length > 0) {
      return pkg.version;
    }
  } catch {
    // Fall through to the fallback constant when package.json is unavailable.
  }
  return "0.1.2";
}

export const SERVER_VERSION = resolveServerVersion();

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const SNAPSHOT_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

function okJson(payload: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function errText(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ error: message }, null, 2),
      },
    ],
  };
}

function resolveDir(dir?: string): string {
  return dir && dir.trim().length > 0 ? dir : process.cwd();
}

export function createWranglerLocalMcpServer(): McpServer {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  // 1. cf_local_discover
  server.registerTool(
    "cf_local_discover",
    {
      title: "Discover Local Wrangler Projects",
      description:
        "Discover Cloudflare Wrangler projects (single or monorepo) under a directory, map local .wrangler/state/v3 assets (D1, KV, R2, Durable Objects, Observability traces, WAL sizes), and probe whether a live wrangler dev Local Explorer is active.",
      inputSchema: {
        dir: z.string().optional().describe("Root directory to scan (defaults to current working directory)."),
        maxDepth: z.number().int().min(0).max(8).optional().describe("Directory recursion depth (default 4)."),
        probeExplorer: z.boolean().optional().describe("Probe localhost wrangler dev Local Explorer API (default true)."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      try {
        const result = await discoverProjects(resolveDir(args.dir), {
          maxDepth: args.maxDepth,
          probeExplorer: args.probeExplorer,
        });
        return okJson(result);
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 2. cf_preflight_check
  server.registerTool(
    "cf_preflight_check",
    {
      title: "Cloudflare Local Preflight Check",
      description:
        "Run read-only preflight diagnostics on a Wrangler project: config validation, KV/D1 binding ID and preview isolation checks (missing id/database_id, id === preview_id, duplicate ID collisions), named env.<name> non-inheritable binding drift detection, .dev.vars key-only reconciliation (never reads values), unmapped local SQLite stores, large uncheckpointed WAL warnings, pending D1 migrations, Durable Object alarms, and local observability error counts.",
      inputSchema: {
        dir: z.string().optional().describe("Wrangler project directory (defaults to cwd)."),
        env: z.string().optional().describe("Optional wrangler [env.<name>] target."),
        probeExplorer: z.boolean().optional().describe("Probe live wrangler dev Local Explorer (default true)."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      try {
        const report = await preflightCheck(resolveDir(args.dir), {
          env: args.env,
          probeExplorer: args.probeExplorer,
        });
        return okJson(report);
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 3. cf_d1_inspect
  server.registerTool(
    "cf_d1_inspect",
    {
      title: "Inspect Local D1 Databases",
      description:
        "Inspect local Miniflare v3 D1 SQLite databases (mapped, uninitialized, and unmapped): tables, columns, row counts, indexes, d1_migrations history, and WAL/SQLite sizes.",
      inputSchema: {
        dir: z.string().optional().describe("Wrangler project directory (defaults to cwd)."),
        binding: z.string().optional().describe("Optional D1 binding name, database ID, or 64-hex object ID prefix."),
        env: z.string().optional().describe("Optional wrangler environment name."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      try {
        return okJson(inspectD1(resolveDir(args.dir), { binding: args.binding, env: args.env }));
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 4. cf_d1_query
  server.registerTool(
    "cf_d1_query",
    {
      title: "Query Local D1 (Read-Only SQL)",
      description:
        "Execute a strictly read-only SQL query (SELECT, WITH, EXPLAIN, or whitelisted read-only PRAGMA) against a local D1 SQLite database. Blocks multi-statement, write/DDL, ATTACH, and LOAD_EXTENSION. Defaults to LIMIT 100, truncates cells at 4KB, redacts secrets, and summarizes binary blobs.",
      inputSchema: {
        dir: z.string().optional().describe("Wrangler project directory (defaults to cwd)."),
        sql: z.string().min(1).describe("Single read-only SQL statement (SELECT / WITH / EXPLAIN / read-only PRAGMA)."),
        binding: z.string().optional().describe("D1 binding name (optional when only one local D1 database exists)."),
        objectId: z.string().optional().describe("Optional 64-hex object ID (or prefix) for unmapped D1 stores."),
        limit: z.number().int().min(1).max(1000).optional().describe("Maximum rows to return (default 100, max 1000)."),
        env: z.string().optional().describe("Optional wrangler environment name."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      try {
        return okJson(
          queryD1(resolveDir(args.dir), args.sql, {
            binding: args.binding,
            objectId: args.objectId,
            limit: args.limit,
            env: args.env,
          })
        );
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 5. cf_kv_list
  server.registerTool(
    "cf_kv_list",
    {
      title: "List Local KV Entries",
      description:
        "List keys, expiration status, metadata, and blob sizes across local Miniflare v3 KV namespaces (including exact 64-hex binding mapping and unmapped namespaces).",
      inputSchema: {
        dir: z.string().optional().describe("Wrangler project directory (defaults to cwd)."),
        binding: z.string().optional().describe("Optional KV binding name, namespace ID, or object ID prefix."),
        prefix: z.string().optional().describe("Optional key prefix filter."),
        limit: z.number().int().min(1).max(1000).optional().describe("Maximum entries per namespace (default 100)."),
        env: z.string().optional().describe("Optional wrangler environment name."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      try {
        return okJson(
          listKv(resolveDir(args.dir), {
            binding: args.binding,
            prefix: args.prefix,
            limit: args.limit,
            env: args.env,
          })
        );
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 6. cf_kv_get
  server.registerTool(
    "cf_kv_get",
    {
      title: "Read Local KV Value",
      description:
        "Read and safely decode a single key from a local Miniflare v3 KV namespace blob store, with automatic secret redaction, binary digest summarization, and size truncation.",
      inputSchema: {
        dir: z.string().optional().describe("Wrangler project directory (defaults to cwd)."),
        key: z.string().min(1).describe("Exact KV key to fetch."),
        binding: z.string().optional().describe("KV binding name (optional when only one initialized KV store exists)."),
        objectId: z.string().optional().describe("Optional 64-hex object ID prefix for unmapped KV stores."),
        maxBytes: z.number().int().min(64).max(131072).optional().describe("Maximum text bytes to return (default 16384)."),
        env: z.string().optional().describe("Optional wrangler environment name."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      try {
        return okJson(
          getKv(resolveDir(args.dir), args.key, {
            binding: args.binding,
            objectId: args.objectId,
            maxBytes: args.maxBytes,
            env: args.env,
          })
        );
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 7. cf_do_inspect
  server.registerTool(
    "cf_do_inspect",
    {
      title: "Inspect Local Durable Objects",
      description:
        "Inspect local Durable Object namespaces and instances: reverse-lookup readable names via __miniflare_do_name, separate system tables (_cf_*, __miniflare_*) from SQLite business tables, V8-decode _cf_KV entries (with secret redaction), and list pending alarms from metadata.sqlite (_cf_ALARM).",
      inputSchema: {
        dir: z.string().optional().describe("Wrangler project directory (defaults to cwd)."),
        namespace: z.string().optional().describe("Filter by DO directory name, binding name, or class name."),
        instanceName: z.string().optional().describe("Filter by readable instance name or object ID prefix."),
        includeKvValues: z.boolean().optional().describe("Include V8-decoded _cf_KV entries (default true)."),
        kvLimit: z.number().int().min(1).max(500).optional().describe("Max _cf_KV entries per instance (default 100)."),
        env: z.string().optional().describe("Optional wrangler environment name."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      try {
        return okJson(
          inspectDo(resolveDir(args.dir), {
            namespace: args.namespace,
            instanceName: args.instanceName,
            includeKvValues: args.includeKvValues,
            kvLimit: args.kvLimit,
            env: args.env,
          })
        );
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 8. cf_r2_list
  server.registerTool(
    "cf_r2_list",
    {
      title: "List or Head Local R2 Objects",
      description:
        "List objects and metadata (size, etag, version, uploaded timestamp, http/custom metadata, checksums) from local Miniflare v3 R2 buckets without streaming binary payloads into context. Supply `key` for single-object head metadata.",
      inputSchema: {
        dir: z.string().optional().describe("Wrangler project directory (defaults to cwd)."),
        binding: z.string().optional().describe("Optional R2 bucket binding, bucket name, or object ID prefix."),
        key: z.string().optional().describe("Optional exact object key to return head metadata for one object."),
        prefix: z.string().optional().describe("Optional key prefix filter for listing."),
        limit: z.number().int().min(1).max(1000).optional().describe("Max objects per bucket (default 100)."),
        env: z.string().optional().describe("Optional wrangler environment name."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      try {
        if (args.key) {
          return okJson(
            headR2(resolveDir(args.dir), args.key, {
              binding: args.binding,
              env: args.env,
            })
          );
        }
        return okJson(
          listR2(resolveDir(args.dir), {
            binding: args.binding,
            prefix: args.prefix,
            limit: args.limit,
            env: args.env,
          })
        );
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 9. cf_local_traces
  server.registerTool(
    "cf_local_traces",
    {
      title: "Query Local Observability Traces & Logs",
      description:
        "Read Wrangler 4.118+ local observability traces and logs from observability/miniflare-wobs-trace-store (including active WAL data), decoding SQLite JSONB span attributes cleanly with secret redaction.",
      inputSchema: {
        dir: z.string().optional().describe("Wrangler project directory (defaults to cwd)."),
        traceId: z.string().optional().describe("Filter by exact trace_id."),
        service: z.string().optional().describe("Filter spans by service name."),
        kind: z.string().optional().describe("Filter spans by kind (e.g. http, do, kv)."),
        outcome: z.string().optional().describe("Filter spans by outcome (e.g. ok, exception)."),
        errorsOnly: z.boolean().optional().describe("Return only error spans and error/fatal logs."),
        level: z.string().optional().describe("Filter logs by level (e.g. error, warn, info)."),
        search: z.string().optional().describe("Substring match on span name/error or log message/operation."),
        limit: z.number().int().min(1).max(500).optional().describe("Max spans and logs to return (default 50)."),
        includeLogs: z.boolean().optional().describe("Include matching rows from the logs table (default true)."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      try {
        return okJson(
          queryLocalTraces(resolveDir(args.dir), {
            traceId: args.traceId,
            service: args.service,
            kind: args.kind,
            outcome: args.outcome,
            errorsOnly: args.errorsOnly,
            level: args.level,
            search: args.search,
            limit: args.limit,
            includeLogs: args.includeLogs,
          })
        );
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 10. cf_state_snapshot
  server.registerTool(
    "cf_state_snapshot",
    {
      title: "Create or List Local State Snapshots",
      description:
        "Reads .wrangler/state/v3 in read-only mode (zero writes to .sqlite/-wal data files) and saves an isolated snapshot (.sqlite + -wal + -shm triplets plus structural fingerprint) under .wrangler-local-mcp/snapshots/<id>/. Pass listOnly=true to list existing snapshots.",
      inputSchema: {
        dir: z.string().optional().describe("Wrangler project directory (defaults to cwd)."),
        label: z.string().optional().describe("Optional short label for the snapshot (e.g. before-migration)."),
        listOnly: z.boolean().optional().describe("If true, list existing snapshots instead of creating a new one."),
      },
      annotations: SNAPSHOT_ANNOTATIONS,
    },
    async (args) => {
      try {
        const targetDir = resolveDir(args.dir);
        if (args.listOnly) {
          return okJson({ projectDir: targetDir, snapshots: listSnapshots(targetDir) });
        }
        const created = createSnapshot(targetDir, { label: args.label });
        return okJson({
          snapshotDir: created.snapshotDir,
          id: created.manifest.id,
          label: created.manifest.label,
          createdAt: created.manifest.createdAt,
          copiedFileCount: created.manifest.copiedFiles.length,
          totalCopiedBytes: created.manifest.totalCopiedBytes,
          fingerprint: created.manifest.fingerprint,
        });
      } catch (err) {
        return errText(err);
      }
    }
  );

  // 11. cf_state_diff
  server.registerTool(
    "cf_state_diff",
    {
      title: "Diff Local Wrangler State Snapshots",
      description:
        "Compute a structured diff (D1 schema/row deltas, KV added/removed/changed keys, R2 objects, Durable Object instances/_cf_KV/business tables/alarms, observability counts) between two snapshots or between a snapshot and current live .wrangler/state/v3.",
      inputSchema: {
        dir: z.string().optional().describe("Wrangler project directory (defaults to cwd)."),
        snapA: z.string().min(1).describe("Baseline snapshot ID, ID prefix, or label."),
        snapB: z
          .string()
          .optional()
          .describe("Target snapshot ID/prefix/label; omit or pass 'live' to diff against current state."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => {
      try {
        return okJson(diffSnapshots(resolveDir(args.dir), args.snapA, args.snapB));
      } catch (err) {
        return errText(err);
      }
    }
  );

  return server;
}

export async function runStdioMcpServer(): Promise<void> {
  const server = createWranglerLocalMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
