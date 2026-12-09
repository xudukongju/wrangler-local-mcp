import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

interface PackageJsonShape {
  name: string;
  version: string;
  mcpName?: string;
  [key: string]: unknown;
}

interface ServerJsonShape {
  $schema?: string;
  name: string;
  description: string;
  version: string;
  repository?: { url: string; source: string };
  packages?: Array<{
    registryType: string;
    identifier: string;
    version?: string;
    transport: { type: string };
  }>;
  [key: string]: unknown;
}

function readJson<T>(relPath: string): T {
  const abs = path.resolve(process.cwd(), relPath);
  return JSON.parse(readFileSync(abs, "utf8")) as T;
}

test("server.json matches package.json mcpName and version exactly", () => {
  const pkg = readJson<PackageJsonShape>("package.json");
  const server = readJson<ServerJsonShape>("server.json");

  assert.equal(pkg.mcpName, "io.github.xudukongju/wrangler-local-mcp", "package.json must declare mcpName for registry verification");
  assert.equal(server.name, pkg.mcpName, "server.json name must exactly match package.json mcpName");
  assert.equal(server.version, pkg.version, "server.json version must exactly match package.json version");

  const npmPackages = (server.packages ?? []).filter((p) => p.registryType === "npm");
  assert.equal(npmPackages.length, 1, "server.json should declare exactly one npm package");
  const npmPkg = npmPackages[0]!;
  assert.equal(npmPkg.identifier, pkg.name, "npm package identifier must match package.json name");
  assert.equal(npmPkg.version, pkg.version, "npm package version in server.json must match package.json version");
});

test("server.json satisfies required fields of the official MCP registry schema", () => {
  const server = readJson<ServerJsonShape>("server.json");

  // ServerDetail required: name, description, version.
  assert.match(server.name, /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/, "name must be reverse-DNS style with exactly one slash");
  assert.equal(server.name.split("/").length, 2, "name must contain exactly one slash");
  assert.ok(server.name.length >= 3 && server.name.length <= 200, "name length within 3..200");
  assert.ok(typeof server.description === "string" && server.description.length >= 1, "description required");
  assert.ok(server.description.length <= 100, `description must be <= 100 chars (got ${server.description.length})`);
  assert.ok(typeof server.version === "string" && server.version.length > 0, "version required");
  assert.ok(!/^[~^>=]/.test(server.version) && !server.version.endsWith(".*") && server.version !== "latest",
    "version must be a specific version, not a range or dist-tag");

  // Package required: registryType, identifier, transport.
  for (const p of server.packages ?? []) {
    assert.equal(p.registryType, "npm");
    assert.ok(p.identifier.length > 0, "package identifier required");
    assert.equal(p.transport.type, "stdio", "stdio transport required for this package");
    if (p.version !== undefined) {
      assert.ok(!/^[~^>=]/.test(p.version) && p.version !== "latest", "package version must be specific");
    }
  }

  // Repository required: url, source.
  assert.ok(server.repository, "repository should be present for transparency");
  assert.equal(server.repository!.url, "https://github.com/xudukongju/wrangler-local-mcp");
  assert.equal(server.repository!.source, "github");

  // Schema URI pin.
  assert.equal(server.$schema, "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json");
});
