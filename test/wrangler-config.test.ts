import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  discoverWranglerProjects,
  loadWranglerProject,
  parseDevVarsKeysOnly,
  parseJsonc,
  parseToml,
} from "../src/config/wrangler-config.js";

test("parseJsonc strips comments and trailing commas while preserving URLs in strings", () => {
  const input = `{
    // line comment
    "name": "worker-a",
    /* block
       comment */
    "url": "https://example.test/a//b/*not-comment*/",
    "flags": ["nodejs_compat",],
  }`;
  const parsed = parseJsonc(input);
  assert.equal(parsed["name"], "worker-a");
  assert.equal(parsed["url"], "https://example.test/a//b/*not-comment*/");
  assert.deepEqual(parsed["flags"], ["nodejs_compat"]);
});

test("parseToml handles tables, array tables, multiline arrays, inline tables, and [env.*]", () => {
  const toml = `
# Top-level config
name = "toml-worker"
main = "src/index.ts"
compatibility_date = "2026-02-01"
compatibility_flags = [
  "nodejs_compat",
  "streams_enable_constructors", # inline comment
]

[observability]
enabled = true

[vars]
APP_ENV = "local"
LIMIT = 100

[[kv_namespaces]]
binding = "KV_A"
id = "11112222333344445555666677778888"

[[kv_namespaces]]
binding = "KV_B"
id = "99998888777766665555444433332222"

[[d1_databases]]
binding = "MAIN_DB"
database_name = "main"
database_id = "db-123"

[durable_objects]
bindings = [
  { name = "HUB", class_name = "HubDO" },
]

[env.production]
name = "toml-worker-prod"

[env.production.vars]
APP_ENV = "prod"
`;

  const parsed = parseToml(toml);
  assert.equal(parsed["name"], "toml-worker");
  assert.deepEqual(parsed["compatibility_flags"], ["nodejs_compat", "streams_enable_constructors"]);
  assert.equal((parsed["observability"] as Record<string, unknown>)["enabled"], true);
  assert.equal(((parsed["kv_namespaces"] as unknown[]) ?? []).length, 2);
  assert.equal(((parsed["d1_databases"] as unknown[]) ?? []).length, 1);
  assert.equal(
    (((parsed["durable_objects"] as Record<string, unknown>)["bindings"] as Array<Record<string, unknown>>)[0]?.[
      "class_name"
    ]),
    "HubDO"
  );
  assert.equal(
    ((parsed["env"] as Record<string, Record<string, unknown>>)["production"]?.["name"]),
    "toml-worker-prod"
  );
});

test("parseDevVarsKeysOnly extracts key names only and never exposes values", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "devvars-test-"));
  try {
    const file = path.join(tmp, ".dev.vars");
    fs.writeFileSync(
      file,
      "# comment\nexport FIRST_KEY=ultra-secret-1\nSECOND_KEY = ultra-secret-2\nINVALID LINE\n"
    );
    const keys = parseDevVarsKeysOnly(file);
    assert.deepEqual(keys, ["FIRST_KEY", "SECOND_KEY"]);
    assert.ok(!JSON.stringify(keys).includes("ultra-secret"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("discoverWranglerProjects finds multiple workers in a monorepo and loads env overrides", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "monorepo-test-"));
  try {
    fs.mkdirSync(path.join(tmp, "apps", "api"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "apps", "web"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "apps", "api", "wrangler.toml"),
      `name = "api-worker"\n[env.staging]\nname = "api-worker-staging"\n`
    );
    fs.writeFileSync(path.join(tmp, "apps", "web", "wrangler.json"), JSON.stringify({ name: "web-worker" }));

    const found = discoverWranglerProjects(tmp);
    assert.equal(found.length, 2);
    assert.deepEqual(
      found.map((f) => f.name),
      ["api-worker", "web-worker"]
    );

    const staging = loadWranglerProject(path.join(tmp, "apps", "api"), "staging");
    assert.equal(staging.name, "api-worker-staging");
    assert.deepEqual(staging.environments, ["staging"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
