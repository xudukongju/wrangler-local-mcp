# Security Policy

## Safety Model

`wrangler-local-mcp` is designed as a **read-only local inspection tool** for Cloudflare Wrangler / Miniflare v3 state (requires Node.js `>=22.13.0` for unflagged `node:sqlite`):

1. **Read-only SQLite handles & WAL `-shm` behavior**: Every database connection is opened with `readOnly: true` and immediately hardened with `PRAGMA query_only = ON` and `PRAGMA busy_timeout = 1000`. Main `.sqlite` files and `-wal` journals are guaranteed byte-for-byte unmodified. When databases are in active WAL mode, SQLite's reader protocol may update volatile read-mark metadata in the companion `-shm` shared-memory index file; `-shm` contains no user payload and is safely rebuilt by SQLite/Wrangler.
2. **SQL query guardrails**: User-supplied D1 queries reject multiple statements, DDL/DML writes (`INSERT`, `UPDATE`, `DELETE`, `DROP`, `ALTER`, `CREATE`, `REPLACE`), and dangerous commands (`ATTACH`, `DETACH`, `LOAD_EXTENSION` including quoted/bracketed identifier forms, `VACUUM`, writable `PRAGMA`s).
3. **Secret isolation for `.dev.vars`**: Preflight checks parse only variable key names from `.dev.vars*` files; values are discarded immediately and never returned or logged.
4. **Best-effort output redaction & truncation**: Common secret patterns (Bearer/Basic credentials, JWTs, well-known API key prefixes, PEM private keys) and sensitive field names (`*_secret`, `*_password`, `*_token`, `*_key`, `privateKey`, etc. — regardless of value type, while preserving structural names such as `primary_key`, `kv_key`, `r2_key`, `public_key`, `key`) are automatically redacted. This redaction is best-effort and cannot guarantee intercepting arbitrary custom plaintext values stored under generic field names. Large cells (>4 KB) and large KV blobs are truncated or read by bounded prefix with SHA-256 summaries.
5. **Isolated snapshots & path containment**: `cf_state_snapshot` / `snapshot` copies state triplets (`.sqlite`, `-wal`, `-shm`) exclusively into `.wrangler-local-mcp/snapshots/<id>/` without modifying `.sqlite`/`-wal` files inside `.wrangler/`. Snapshot identifiers are strictly allowlisted (`[A-Za-z0-9_-]{1,128}`) and path-containment checked to prevent directory traversal. For best consistency when taking snapshots, stop active `wrangler dev` writers first.

## Reporting a Vulnerability

If you discover a security issue (such as a SQL guardrail bypass, secret value exposure, or unintended filesystem write), please report it privately via GitHub Security Advisories on `https://github.com/xudukongju/wrangler-local-mcp/security/advisories` or open a minimal issue without sensitive payloads.
