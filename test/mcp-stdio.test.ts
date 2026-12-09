import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { createSyntheticWranglerFixture } from "./fixtures.js";

const pkgVersion = (JSON.parse(readFileSync(path.resolve(process.cwd(), "package.json"), "utf8")) as { version: string }).version;

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id?: number;
  result?: unknown;
  error?: { code: number; message: string };
}

class StdioMcpTestClient {
  private child;
  private buffer = "";
  private nextId = 1;
  private pending = new Map<number, { resolve: (r: JsonRpcResponse) => void; reject: (e: Error) => void }>();

  constructor(cliPath: string) {
    this.child = spawn(process.execPath, [cliPath], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      let idx = this.buffer.indexOf("\n");
      while (idx !== -1) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (line.length > 0) {
          let parsed: JsonRpcResponse;
          try {
            parsed = JSON.parse(line) as JsonRpcResponse;
          } catch (err) {
            for (const p of this.pending.values()) {
              p.reject(new Error(`Non-JSON line emitted on stdout: ${line}`));
            }
            this.pending.clear();
            return;
          }
          if (parsed.id !== undefined) {
            const waiter = this.pending.get(parsed.id);
            if (waiter) {
              this.pending.delete(parsed.id);
              waiter.resolve(parsed);
            }
          }
        }
        idx = this.buffer.indexOf("\n");
      }
    });
  }

  request(method: string, params: Record<string, unknown> = {}): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for response to ${method}`));
      }, 10_000);
      this.pending.set(id, {
        resolve: (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.child.stdin.write(payload);
    });
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  async close(): Promise<void> {
    this.child.stdin.end();
    await new Promise<void>((resolve) => {
      this.child.once("exit", () => resolve());
      setTimeout(() => {
        this.child.kill();
        resolve();
      }, 2000);
    });
  }
}

test("MCP stdio end-to-end: initialize -> tools/list (11 tools) -> tools/call", async () => {
  const fx = createSyntheticWranglerFixture();
  const cliPath = path.resolve(process.cwd(), "dist", "cli.js");
  const client = new StdioMcpTestClient(cliPath);

  try {
    const init = await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test-client", version: "0.0.1" },
    });
    assert.equal(init.error, undefined);
    const initResult = init.result as { serverInfo: { name: string; version: string } };
    assert.equal(initResult.serverInfo.name, "wrangler-local-mcp");
    assert.equal(initResult.serverInfo.version, pkgVersion);

    client.notify("notifications/initialized");

    const listRes = await client.request("tools/list");
    const tools = (listRes.result as { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> }).tools;
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "cf_d1_inspect",
      "cf_d1_query",
      "cf_do_inspect",
      "cf_kv_get",
      "cf_kv_list",
      "cf_local_discover",
      "cf_local_traces",
      "cf_preflight_check",
      "cf_r2_list",
      "cf_state_diff",
      "cf_state_snapshot",
    ]);
    for (const tool of tools) {
      assert.equal(tool.annotations?.readOnlyHint, true, `Tool ${tool.name} missing readOnlyHint: true`);
    }

    // Call cf_local_discover & cf_preflight_check
    const discCall = await client.request("tools/call", {
      name: "cf_local_discover",
      arguments: { dir: fx.rootDir, probeExplorer: false },
    });
    const discData = JSON.parse(
      (discCall.result as { content: Array<{ text: string }> }).content[0]!.text
    ) as { projects: Array<{ config: { name: string } }> };
    assert.equal(discData.projects[0]?.config.name, "demo-worker");

    const preCall = await client.request("tools/call", {
      name: "cf_preflight_check",
      arguments: { dir: fx.workerDir, probeExplorer: false },
    });
    const preText = (preCall.result as { content: Array<{ text: string }> }).content[0]!.text;
    assert.ok(!preText.includes(fx.secretSentinel));

    // Call cf_d1_inspect, cf_kv_list, cf_kv_get, cf_r2_list
    const d1InspCall = await client.request("tools/call", {
      name: "cf_d1_inspect",
      arguments: { dir: fx.workerDir },
    });
    const d1InspData = JSON.parse(
      (d1InspCall.result as { content: Array<{ text: string }> }).content[0]!.text
    ) as { databases: Array<{ binding: string | null }> };
    assert.ok(d1InspData.databases.some((d) => d.binding === "APP_DB"));

    const kvListCall = await client.request("tools/call", {
      name: "cf_kv_list",
      arguments: { dir: fx.workerDir },
    });
    const kvListData = JSON.parse(
      (kvListCall.result as { content: Array<{ text: string }> }).content[0]!.text
    ) as { namespaces: Array<{ totalEntries: number }> };
    assert.equal(kvListData.namespaces[0]?.totalEntries, 3);

    const kvGetCall = await client.request("tools/call", {
      name: "cf_kv_get",
      arguments: { dir: fx.workerDir, binding: "CACHE_KV", key: "config:site" },
    });
    const kvGetData = JSON.parse(
      (kvGetCall.result as { content: Array<{ text: string }> }).content[0]!.text
    ) as { found: boolean; decoded: { value: { api_key: string } } };
    assert.equal(kvGetData.found, true);
    assert.equal(kvGetData.decoded.value.api_key, "[REDACTED]");

    const r2Call = await client.request("tools/call", {
      name: "cf_r2_list",
      arguments: { dir: fx.workerDir },
    });
    const r2Data = JSON.parse(
      (r2Call.result as { content: Array<{ text: string }> }).content[0]!.text
    ) as { buckets: Array<{ totalObjects: number }> };
    assert.equal(r2Data.buckets[0]?.totalObjects, 1);

    // Call cf_do_inspect
    const doCall = await client.request("tools/call", {
      name: "cf_do_inspect",
      arguments: { dir: fx.workerDir },
    });
    const doText = (doCall.result as { content: Array<{ text: string }> }).content[0]!.text;
    const doData = JSON.parse(doText) as { namespaces: Array<{ instances: Array<{ name: string }> }> };
    assert.equal(doData.namespaces[0]?.instances[0]?.name, "room-alpha");

    // Call cf_local_traces
    const traceCall = await client.request("tools/call", {
      name: "cf_local_traces",
      arguments: { dir: fx.workerDir, limit: 10 },
    });
    const traceData = JSON.parse(
      (traceCall.result as { content: Array<{ text: string }> }).content[0]!.text
    ) as { spans: Array<{ attributesFormat: string }> };
    assert.equal(traceData.spans.length, 2);
    assert.equal(traceData.spans[0]?.attributesFormat, "jsonb");

    // Call cf_d1_query with a forbidden write query -> must return isError=true
    const badQuery = await client.request("tools/call", {
      name: "cf_d1_query",
      arguments: { dir: fx.workerDir, binding: "APP_DB", sql: "DROP TABLE users" },
    });
    assert.equal((badQuery.result as { isError?: boolean }).isError, true);

    // Call cf_state_snapshot then cf_state_diff
    const snapCall = await client.request("tools/call", {
      name: "cf_state_snapshot",
      arguments: { dir: fx.workerDir, label: "mcp-test" },
    });
    const snapData = JSON.parse(
      (snapCall.result as { content: Array<{ text: string }> }).content[0]!.text
    ) as { id: string };
    assert.ok(snapData.id.includes("mcp-test"));

    const diffCall = await client.request("tools/call", {
      name: "cf_state_diff",
      arguments: { dir: fx.workerDir, snapA: snapData.id },
    });
    const diffData = JSON.parse(
      (diffCall.result as { content: Array<{ text: string }> }).content[0]!.text
    ) as { hasChanges: boolean };
    assert.equal(diffData.hasChanges, false);

    // Path traversal on cf_state_diff -> must return isError=true
    const traversalDiff = await client.request("tools/call", {
      name: "cf_state_diff",
      arguments: { dir: fx.workerDir, snapA: "../../decoy", snapB: "live" },
    });
    assert.equal((traversalDiff.result as { isError?: boolean }).isError, true);

    // Non-existent directory on discover/preflight/inspect -> must return isError=true
    const missingDir = path.join(fx.rootDir, "missing-dir-mcp-check");
    for (const toolName of ["cf_local_discover", "cf_preflight_check", "cf_d1_inspect"]) {
      const missingRes = await client.request("tools/call", {
        name: toolName,
        arguments: { dir: missingDir },
      });
      assert.equal(
        (missingRes.result as { isError?: boolean }).isError,
        true,
        `Expected ${toolName} to return isError=true for non-existent dir`
      );
    }
  } finally {
    await client.close();
    fx.cleanup();
  }
});
