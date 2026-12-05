export interface ExplorerProbeResult {
  active: boolean;
  mode: "live_and_offline" | "offline_only";
  endpoint: string | null;
  port: number | null;
  statusCode: number | null;
  probedPorts: number[];
  summary?: Record<string, unknown>;
}

const DEFAULT_EXPLORER_PORTS = [8787, 8788, 8789, 8976];

async function probePort(port: number, timeoutMs: number): Promise<ExplorerProbeResult | null> {
  const endpoint = `http://127.0.0.1:${port}/cdn-cgi/local/explorer/api`;
  try {
    const response = await fetch(endpoint, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });

    // Wrangler's Local Explorer API responds with 200 (or JSON payload) when mounted.
    const contentType = response.headers.get("content-type") ?? "";
    if (response.ok && contentType.includes("application/json")) {
      let summary: Record<string, unknown> | undefined;
      try {
        const data = (await response.json()) as unknown;
        if (data && typeof data === "object" && !Array.isArray(data)) {
          summary = data as Record<string, unknown>;
        }
      } catch {
        // Non-critical JSON body failure
      }
      return {
        active: true,
        mode: "live_and_offline",
        endpoint,
        port,
        statusCode: response.status,
        probedPorts: [port],
        summary,
      };
    }

    // Some wrangler versions mount sub-routes under /cdn-cgi/local/explorer/api/
    if (response.status === 404 && response.headers.get("x-miniflare-explorer")) {
      return {
        active: true,
        mode: "live_and_offline",
        endpoint,
        port,
        statusCode: response.status,
        probedPorts: [port],
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Best-effort read-only probe for a running `wrangler dev` Local Explorer API on localhost.
 * Fails silently and fast (default 350ms) so offline inspection is never slowed down.
 */
export async function probeLocalExplorer(
  ports: number[] = DEFAULT_EXPLORER_PORTS,
  timeoutMs = 350
): Promise<ExplorerProbeResult> {
  const uniquePorts = Array.from(new Set(ports)).filter((p) => Number.isInteger(p) && p > 0 && p <= 65535);
  const attempts = await Promise.all(uniquePorts.map((p) => probePort(p, timeoutMs)));
  const hit = attempts.find((a): a is ExplorerProbeResult => a !== null);

  if (hit) {
    return {
      ...hit,
      probedPorts: uniquePorts,
    };
  }

  return {
    active: false,
    mode: "offline_only",
    endpoint: null,
    port: null,
    statusCode: null,
    probedPorts: uniquePorts,
  };
}
