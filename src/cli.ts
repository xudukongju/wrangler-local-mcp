#!/usr/bin/env node
import path from "node:path";
import { runStdioMcpServer, SERVER_NAME, SERVER_VERSION } from "./mcp/server.js";
import {
  discoverProjects,
  inspectD1,
  inspectDo,
  listKv,
  listR2,
  preflightCheck,
  queryLocalTraces,
} from "./state/inspector.js";
import { createSnapshot, diffSnapshots, listSnapshots } from "./state/snapshot.js";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function padTag(severity: "ok" | "warn" | "fail" | "info"): string {
  switch (severity) {
    case "ok":
      return "[OK]  ";
    case "warn":
      return "[WARN]";
    case "fail":
      return "[FAIL]";
    case "info":
      return "[INFO]";
  }
}

function printHelp(): void {
  const text = `${SERVER_NAME} v${SERVER_VERSION}
Read-only dual-mode MCP server and diagnostic CLI for Cloudflare Wrangler local state.

Usage:
  wrangler-local-mcp                         Start stdio MCP server (default)
  wrangler-local-mcp serve                   Start stdio MCP server explicitly
  wrangler-local-mcp doctor [dir] [options]  Run read-only local state & preflight check
  wrangler-local-mcp inspect [dir] [options] Inspect D1, KV, R2, Durable Objects, or Traces
  wrangler-local-mcp snapshot [dir] [opts]   Create or list local state snapshots
  wrangler-local-mcp diff [dir] <A> [B]      Diff two snapshots or snapshot A vs live state

Options:
  --json                 Emit structured JSON output
  --env <name>           Target wrangler [env.<name>] section
  --no-probe             Skip localhost wrangler dev Local Explorer probe
  --traces               Inspect local observability traces & logs (with inspect)
  --do                   Inspect Durable Objects & alarms (with inspect)
  --kv                   Inspect KV namespaces & keys (with inspect)
  --d1                   Inspect D1 databases & migrations (with inspect)
  --r2                   Inspect R2 buckets & objects (with inspect)
  --binding <name>       Filter by binding / namespace name
  --limit <n>            Max items to show (default 25)
  --label <name>         Optional snapshot label (with snapshot)
  --list                 List existing snapshots (with snapshot)
  -h, --help             Show this help
  -v, --version          Show version
`;
  process.stdout.write(text);
}

interface ParsedFlags {
  positional: string[];
  json: boolean;
  env?: string;
  noProbe: boolean;
  traces: boolean;
  do: boolean;
  kv: boolean;
  d1: boolean;
  r2: boolean;
  binding?: string;
  limit?: number;
  label?: string;
  list: boolean;
}

function parseFlags(args: string[]): ParsedFlags {
  const result: ParsedFlags = {
    positional: [],
    json: false,
    noProbe: false,
    traces: false,
    do: false,
    kv: false,
    d1: false,
    r2: false,
    list: false,
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    switch (arg) {
      case "--json":
        result.json = true;
        break;
      case "--no-probe":
        result.noProbe = true;
        break;
      case "--traces":
        result.traces = true;
        break;
      case "--do":
        result.do = true;
        break;
      case "--kv":
        result.kv = true;
        break;
      case "--d1":
        result.d1 = true;
        break;
      case "--r2":
        result.r2 = true;
        break;
      case "--list":
        result.list = true;
        break;
      case "--env":
        result.env = args[i + 1];
        i += 1;
        break;
      case "--binding":
        result.binding = args[i + 1];
        i += 1;
        break;
      case "--label":
        result.label = args[i + 1];
        i += 1;
        break;
      case "--limit": {
        const parsed = Number(args[i + 1]);
        if (Number.isFinite(parsed) && parsed > 0) {
          result.limit = Math.floor(parsed);
        }
        i += 1;
        break;
      }
      default:
        if (!arg.startsWith("-")) {
          result.positional.push(arg);
        }
        break;
    }
  }

  return result;
}

async function runDoctor(args: string[]): Promise<void> {
  const flags = parseFlags(args);
  const targetDir = path.resolve(flags.positional[0] ?? process.cwd());

  const [discovery, preflight] = await Promise.all([
    discoverProjects(targetDir, { maxDepth: 2, probeExplorer: !flags.noProbe }),
    preflightCheck(targetDir, { env: flags.env, probeExplorer: !flags.noProbe }),
  ]);

  const d1 = inspectD1(targetDir, { env: flags.env });
  const kv = listKv(targetDir, { env: flags.env, limit: 20 });
  const r2 = listR2(targetDir, { env: flags.env, limit: 20 });
  const doInfo = inspectDo(targetDir, { env: flags.env, includeKvValues: false });
  const traces = queryLocalTraces(targetDir, { limit: 1, includeLogs: false });

  const payload = {
    version: SERVER_VERSION,
    targetDir,
    explorer: preflight.explorer,
    preflight,
    discoveredProjects: discovery.projects.length,
    storage: {
      d1: d1.databases.map((db) => ({
        binding: db.binding,
        status: db.status,
        tables: db.tables.length,
        migrations: db.appliedMigrations.length,
        walBytes: db.sqlite?.walBytes ?? 0,
      })),
      kv: kv.namespaces.map((ns) => ({
        binding: ns.binding,
        status: ns.status,
        entries: ns.totalEntries,
        blobsDir: Boolean(ns.blobsDir),
        walBytes: ns.sqlite?.walBytes ?? 0,
      })),
      r2: r2.buckets.map((b) => ({
        binding: b.binding,
        status: b.status,
        objects: b.totalObjects,
        walBytes: b.sqlite?.walBytes ?? 0,
      })),
      durableObjects: doInfo.namespaces.map((ns) => ({
        namespace: ns.namespaceDir,
        binding: ns.binding,
        className: ns.className,
        instances: ns.instances.map((inst) => ({
          name: inst.name,
          objectId: inst.objectId.slice(0, 12),
          businessTables: inst.businessTables.length,
          kvEntries: inst.kvEntryCount,
          walBytes: inst.sqlite.walBytes,
        })),
        pendingAlarms: ns.pendingAlarms.length,
      })),
      observability: traces.stores.map((st) => ({
        objectId: st.sqlite.objectId.slice(0, 12),
        spans: st.totalSpans,
        logs: st.totalLogs,
        errorSpans: st.errorSpans,
        walBytes: st.sqlite.walBytes,
        walWarning: st.walWarning,
      })),
    },
  };

  if (flags.json) {
    process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
    return;
  }

  const lines: string[] = [];
  lines.push(`${SERVER_NAME} v${SERVER_VERSION}  --  Local State Doctor`);
  lines.push("------------------------------------------------------------------------");
  lines.push(`Target   : ${targetDir}`);
  lines.push(`Worker   : ${preflight.workerName ?? "(unnamed)"}`);
  lines.push(
    `Mode     : ${preflight.explorer.active ? `Live + Offline (${preflight.explorer.endpoint})` : "Offline read-only (.wrangler/state/v3)"}`
  );
  lines.push(
    `Status   : ${preflight.status.toUpperCase()} (${preflight.summary.ok} ok, ${preflight.summary.warn} warn, ${preflight.summary.fail} fail, ${preflight.summary.info} info)`
  );
  lines.push("");

  lines.push("Local State Inventory");
  if (d1.databases.length > 0) {
    for (const db of d1.databases) {
      const label = db.binding ?? db.sqlite?.objectId.slice(0, 12) ?? "unknown";
      lines.push(
        `  D1   ${label.padEnd(24)} ${db.status.padEnd(15)} tables=${db.tables.length} migrations=${db.appliedMigrations.length} wal=${formatBytes(db.sqlite?.walBytes ?? 0)}`
      );
    }
  }
  if (kv.namespaces.length > 0) {
    for (const ns of kv.namespaces) {
      const label = ns.binding ?? ns.matchedIdentifier ?? ns.sqlite?.objectId.slice(0, 12) ?? "unknown";
      lines.push(
        `  KV   ${label.padEnd(24)} ${ns.status.padEnd(15)} entries=${ns.totalEntries} blobs=${ns.blobsDir ? "yes" : "no"} wal=${formatBytes(ns.sqlite?.walBytes ?? 0)}`
      );
    }
  }
  if (r2.buckets.length > 0) {
    for (const b of r2.buckets) {
      const label = b.binding ?? b.matchedIdentifier ?? b.sqlite?.objectId.slice(0, 12) ?? "unknown";
      lines.push(
        `  R2   ${label.padEnd(24)} ${b.status.padEnd(15)} objects=${b.totalObjects} wal=${formatBytes(b.sqlite?.walBytes ?? 0)}`
      );
    }
  }
  if (doInfo.namespaces.length > 0) {
    for (const ns of doInfo.namespaces) {
      const instSummary = ns.instances
        .map((i) => `${i.name ?? i.objectId.slice(0, 12)}(tables=${i.businessTables.length}, _cf_KV=${i.kvEntryCount})`)
        .join(", ");
      lines.push(
        `  DO   ${(ns.className ?? ns.namespaceDir).padEnd(24)} instances=${ns.instances.length} alarms=${ns.pendingAlarms.length}${instSummary ? `  [${instSummary}]` : ""}`
      );
    }
  }
  if (traces.stores.length > 0) {
    for (const st of traces.stores) {
      lines.push(
        `  OBS  ${st.sqlite.objectId.slice(0, 12).padEnd(24)} spans=${st.totalSpans} logs=${st.totalLogs} errors=${st.errorSpans} wal=${formatBytes(st.sqlite.walBytes)}${st.walWarning ? " [WAL > 1 MiB]" : ""}`
      );
    }
  }
  if (
    d1.databases.length === 0 &&
    kv.namespaces.length === 0 &&
    r2.buckets.length === 0 &&
    doInfo.namespaces.length === 0 &&
    traces.stores.length === 0
  ) {
    lines.push("  (no local Miniflare v3 storage artifacts found)");
  }

  lines.push("");
  lines.push("Preflight Checks");
  for (const chk of preflight.checks) {
    lines.push(`  ${padTag(chk.severity)} ${chk.message}`);
  }

  if (discovery.projects.length > 1) {
    lines.push("");
    lines.push(`Discovered Projects (${discovery.projects.length})`);
    for (const p of discovery.projects) {
      const rel = path.relative(targetDir, p.config.projectDir) || ".";
      lines.push(
        `  - ${rel.padEnd(28)} worker=${p.config.name ?? "(unnamed)"} state=${p.config.hasStateDir ? "present" : "none"}`
      );
    }
  }

  process.stdout.write(lines.join("\n") + "\n");
}

function runInspect(args: string[]): void {
  const flags = parseFlags(args);
  const targetDir = path.resolve(flags.positional[0] ?? process.cwd());
  const limit = flags.limit ?? 25;

  const anySelected = flags.traces || flags.do || flags.kv || flags.d1 || flags.r2;
  const out: Record<string, unknown> = { projectDir: targetDir };

  if (flags.d1 || !anySelected) {
    out["d1"] = inspectD1(targetDir, { binding: flags.binding, env: flags.env });
  }
  if (flags.kv || !anySelected) {
    out["kv"] = listKv(targetDir, { binding: flags.binding, limit, env: flags.env });
  }
  if (flags.r2 || !anySelected) {
    out["r2"] = listR2(targetDir, { binding: flags.binding, limit, env: flags.env });
  }
  if (flags.do || !anySelected) {
    out["do"] = inspectDo(targetDir, { namespace: flags.binding, includeKvValues: true, kvLimit: limit, env: flags.env });
  }
  if (flags.traces || !anySelected) {
    out["traces"] = queryLocalTraces(targetDir, { limit, includeLogs: true });
  }

  process.stdout.write(JSON.stringify(out, null, 2) + "\n");
}

function runSnapshot(args: string[]): void {
  const flags = parseFlags(args);
  const targetDir = path.resolve(flags.positional[0] ?? process.cwd());

  if (flags.list) {
    const snapshots = listSnapshots(targetDir);
    if (flags.json) {
      process.stdout.write(JSON.stringify({ projectDir: targetDir, snapshots }, null, 2) + "\n");
      return;
    }
    if (snapshots.length === 0) {
      process.stdout.write(`No snapshots found under ${targetDir}/.wrangler-local-mcp/snapshots\n`);
      return;
    }
    for (const s of snapshots) {
      process.stdout.write(
        `${s.id}  created=${s.createdAt}  files=${s.fileCount}  size=${formatBytes(s.totalCopiedBytes)}\n`
      );
    }
    return;
  }

  const created = createSnapshot(targetDir, { label: flags.label });
  if (flags.json) {
    process.stdout.write(
      JSON.stringify(
        {
          id: created.manifest.id,
          label: created.manifest.label,
          createdAt: created.manifest.createdAt,
          snapshotDir: created.snapshotDir,
          copiedFiles: created.manifest.copiedFiles.length,
          totalCopiedBytes: created.manifest.totalCopiedBytes,
        },
        null,
        2
      ) + "\n"
    );
    return;
  }

  process.stdout.write(
    `Snapshot created: ${created.manifest.id}\n` +
      `Path  : ${created.snapshotDir}\n` +
      `Files : ${created.manifest.copiedFiles.length} (${formatBytes(created.manifest.totalCopiedBytes)})\n`
  );
}

function runDiff(args: string[]): void {
  const flags = parseFlags(args);
  let targetDir: string;
  let snapA: string | undefined;
  let snapB: string | undefined;

  if (flags.positional.length === 1) {
    targetDir = process.cwd();
    snapA = flags.positional[0];
  } else if (flags.positional.length === 2) {
    // Support both `diff <dir> <snapA>` and `diff <snapA> <snapB>` in cwd
    const first = flags.positional[0]!;
    const second = flags.positional[1]!;
    if (first.includes("/") || first === "." || first === "..") {
      targetDir = path.resolve(first);
      snapA = second;
    } else {
      targetDir = process.cwd();
      snapA = first;
      snapB = second;
    }
  } else {
    targetDir = path.resolve(flags.positional[0] ?? process.cwd());
    snapA = flags.positional[1];
    snapB = flags.positional[2];
  }

  if (!snapA) {
    process.stderr.write("Usage: wrangler-local-mcp diff [dir] <snapA> [snapB] [--json]\n");
    process.exitCode = 1;
    return;
  }

  const result = diffSnapshots(targetDir, snapA, snapB);
  if (flags.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return;
  }

  const lines: string[] = [];
  lines.push(`Diff: ${result.from.id}  ->  ${result.to.id}`);
  lines.push(`Changes detected: ${result.hasChanges ? "YES" : "NO"}`);
  if (result.d1.length > 0) {
    lines.push(`  D1 changes: ${result.d1.length} store(s)`);
    for (const d of result.d1) {
      lines.push(
        `    - ${d.binding ?? d.storeKey}: +tables=[${d.addedTables.join(",")}] -tables=[${d.removedTables.join(",")}] rowDeltas=${JSON.stringify(d.rowDeltas)}`
      );
    }
  }
  if (result.kv.length > 0) {
    lines.push(`  KV changes: ${result.kv.length} namespace(s)`);
    for (const k of result.kv) {
      lines.push(
        `    - ${k.binding ?? k.storeKey}: +${k.addedKeys.length} -${k.removedKeys.length} ~${k.changedKeys.length}`
      );
    }
  }
  if (result.r2.length > 0) {
    lines.push(`  R2 changes: ${result.r2.length} bucket(s)`);
    for (const r of result.r2) {
      lines.push(
        `    - ${r.binding ?? r.storeKey}: +${r.addedKeys.length} -${r.removedKeys.length} ~${r.changedKeys.length}`
      );
    }
  }
  if (result.durableObjects.length > 0) {
    lines.push(`  DO changes: ${result.durableObjects.length} namespace(s)`);
    for (const d of result.durableObjects) {
      lines.push(
        `    - ${d.namespaceDir}: +inst=${d.addedInstances.length} -inst=${d.removedInstances.length} changedInst=${d.instanceChanges.length} alarmDelta=${d.alarmDelta.delta}`
      );
    }
  }
  lines.push(
    `  Observability: spans=${result.observability.spanDelta >= 0 ? "+" : ""}${result.observability.spanDelta} logs=${result.observability.logDelta >= 0 ? "+" : ""}${result.observability.logDelta} errors=${result.observability.errorSpanDelta >= 0 ? "+" : ""}${result.observability.errorSpanDelta}`
  );

  process.stdout.write(lines.join("\n") + "\n");
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];

  if (!cmd || cmd === "serve") {
    await runStdioMcpServer();
    return;
  }

  if (cmd === "-h" || cmd === "--help" || cmd === "help") {
    printHelp();
    return;
  }

  if (cmd === "-v" || cmd === "--version" || cmd === "version") {
    process.stdout.write(`${SERVER_VERSION}\n`);
    return;
  }

  const rest = argv.slice(1);
  switch (cmd) {
    case "doctor":
      await runDoctor(rest);
      return;
    case "inspect":
      runInspect(rest);
      return;
    case "snapshot":
      runSnapshot(rest);
      return;
    case "diff":
      runDiff(rest);
      return;
    default:
      process.stderr.write(`Unknown command '${cmd}'. Run 'wrangler-local-mcp --help' for usage.\n`);
      process.exitCode = 1;
  }
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`${SERVER_NAME} error: ${msg}\n`);
  process.exitCode = 1;
});
