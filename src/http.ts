#!/usr/bin/env node
// Local HTTP bridge for Job Application MCP.
//
// Exposes a tiny HTTP API on 127.0.0.1 so non-stdio clients (e.g. the Chrome
// extension) can invoke the same free-core tools. Bind is localhost-only.
// Optional bearer token via JOB_MCP_HTTP_TOKEN.
//
// This is part of the FREE CORE — no network egress, only a local loopback
// listener. It never submits anything; it only runs the same local tools the
// stdio server exposes.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import { openDb } from "./store/db.js";
import { createServer as createMcpServer, listedTools } from "./server.js";
import { safeEqual } from "./lib/crypto.js";
import { buildSystemReport } from "./lib/detect.js";
import {
  validateSettings,
  maskApiKey,
  isKeySet,
  effectiveSettings,
  type SettingsPatch,
} from "./lib/settings.js";
import {
  readAllSettings,
  writeSettings,
  applyPersistedSettingsToEnv,
  applySessionSecretToEnv,
} from "./store/settings.js";

const PORT = Number(process.env.JOB_MCP_HTTP_PORT ?? 8787);

function bridgeToken(): string | undefined {
  return process.env.JOB_MCP_HTTP_TOKEN;
}

/** When set, refuse to start without a bearer token (e.g. cloudflared tunnel to the bridge). */
function bridgeRequireAuth(): boolean {
  return process.env.JOB_MCP_HTTP_REQUIRE_AUTH === "1";
}

interface BridgeResponse {
  ok: boolean;
  tool?: string;
  summary?: string;
  data?: unknown;
  notes?: string[];
  error?: string;
}

async function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1_000_000) reject(new Error("body too large"));
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

/**
 * CORS: this bridge is loopback-only, but we still must not let an arbitrary
 * web origin drive it. Allow only the Chrome extension scheme and localhost
 * loopback origins. The Origin is reflected only if it matches; otherwise no
 * ACAO header is sent, so the browser blocks cross-origin reads.
 */
export function allowedOrigin(req: IncomingMessage): string | null {
  const origin = req.headers["origin"];
  if (!origin) return null; // non-browser clients (curl, extension bg) — no CORS header needed
  if (/^chrome-extension:\/\/[a-z]+$/i.test(origin)) return origin;
  if (/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) return origin;
  return null;
}

function send(res: ServerResponse, status: number, payload: BridgeResponse, req?: IncomingMessage) {
  const json = JSON.stringify(payload);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "X-Content-Type-Options": "nosniff",
  };
  if (req) {
    const origin = allowedOrigin(req);
    if (origin) {
      headers["Access-Control-Allow-Origin"] = origin;
      headers["Vary"] = "Origin";
    }
  }
  res.writeHead(status, headers);
  res.end(json);
}

function authorized(req: IncomingMessage): boolean {
  const token = bridgeToken();
  if (!token) {
    // Tunnel requests arrive as loopback — require an explicit token when locked down.
    return !bridgeRequireAuth();
  }
  const header = req.headers["authorization"] ?? "";
  // Constant-time compare so a shared secret on loopback isn't leaked via timing.
  return safeEqual(header, `Bearer ${token}`);
}

export async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (req.method === "OPTIONS") {
    // Only preflight for allowed origins; others get a bare 204 (no ACAO).
    send(res, 204, { ok: true }, req);
    return;
  }

  if (req.url === "/health" && req.method === "GET") {
    const data: { status: string; tools?: string[] } = { status: "up" };
    if (authorized(req)) {
      data.tools = listedTools().map((t) => t.name);
    }
    send(res, 200, { ok: true, data }, req);
    return;
  }

  // ── One-click setup endpoints (v0.4.0) ───────────────────────
  // All three are bearer-gated like /call when JOB_MCP_HTTP_TOKEN is set, so a
  // shared-secret bridge does not leak the system report or accept settings
  // writes from an unauthenticated origin.

  if (req.url === "/detect" && req.method === "GET") {
    if (!authorized(req)) {
      send(res, 401, { ok: false, error: "unauthorized" }, req);
      return;
    }
    try {
      const report = await buildSystemReport({ bridgeStatus: "running", port: PORT });
      send(res, 200, { ok: true, data: report }, req);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      send(res, 500, { ok: false, error: message }, req);
    }
    return;
  }

  if (req.url === "/settings" && req.method === "GET") {
    if (!authorized(req)) {
      send(res, 401, { ok: false, error: "unauthorized" }, req);
      return;
    }
    const s = effectiveSettings(readAllSettings(), process.env);
    send(res, 200, {
      ok: true,
      data: {
        ai_provider: s.ai_provider,
        ai_model: s.ai_model,
        ai_base_url: s.ai_base_url,
        // The raw key is NEVER returned — only the masked form + a presence flag.
        ai_api_key: maskApiKey(s.ai_api_key),
        ai_api_key_present: isKeySet(s.ai_api_key),
      },
    }, req);
    return;
  }

  if (req.url === "/settings" && req.method === "POST") {
    if (!authorized(req)) {
      send(res, 401, { ok: false, error: "unauthorized" }, req);
      return;
    }
    let parsed: Partial<SettingsPatch>;
    try {
      parsed = JSON.parse(await readBody(req)) as Partial<SettingsPatch>;
    } catch {
      send(res, 400, { ok: false, error: "invalid JSON body" }, req);
      return;
    }
    const v = validateSettings(parsed);
    if (!v.ok) {
      send(res, 400, { ok: false, error: v.error }, req);
      return;
    }
    try {
      writeSettings(v.value);
      if ("ai_api_key" in v.value) {
        applySessionSecretToEnv(v.value.ai_api_key ?? null);
      }
      // Mutate this process's env so the next /call picks up the new settings
      // with no restart (getProvider reads process.env at call time).
      applyPersistedSettingsToEnv();
      const after = effectiveSettings(readAllSettings(), process.env);
      send(res, 200, {
        ok: true,
        summary: "settings applied",
        data: {
          applied: Object.keys(v.value),
          ai_api_key: maskApiKey(after.ai_api_key),
          ai_api_key_present: isKeySet(after.ai_api_key),
        },
      }, req);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      send(res, 500, { ok: false, error: message }, req);
    }
    return;
  }

  if (req.url === "/call" && req.method === "POST") {
    if (!authorized(req)) {
      send(res, 401, { ok: false, error: "unauthorized" }, req);
      return;
    }
    let parsed: { name?: string; arguments?: unknown };
    try {
      parsed = JSON.parse(await readBody(req)) as { name?: string; arguments?: unknown };
    } catch {
      send(res, 400, { ok: false, error: "invalid JSON body" }, req);
      return;
    }
    const tool = listedTools().find((t) => t.name === (parsed.name ?? ""));
    if (!tool) {
      send(res, 404, { ok: false, error: `unknown tool: ${parsed.name}` }, req);
      return;
    }
    const validation = tool.inputSchema.safeParse(parsed.arguments ?? {});
    if (!validation.success) {
      send(res, 400, {
        ok: false,
        tool: parsed.name,
        error: `invalid arguments: ${validation.error.message}`,
      }, req);
      return;
    }
    try {
      const result = await tool.run(validation.data);
      send(res, 200, {
        ok: true,
        tool: parsed.name,
        summary: result.summary,
        data: result.data,
        notes: result.notes,
      }, req);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      send(res, 500, { ok: false, tool: parsed.name, error: message }, req);
    }
    return;
  }

  send(res, 404, { ok: false, error: `not found: ${req.method} ${req.url}` }, req);
}

async function main(): Promise<void> {
  if (bridgeRequireAuth() && !bridgeToken()) {
    console.error(
      "JOB_MCP_HTTP_REQUIRE_AUTH=1 is set but JOB_MCP_HTTP_TOKEN is missing. " +
        "Set a long random bearer token before exposing the bridge (e.g. via cloudflared)."
    );
    process.exit(1);
  }

  // Initialise the DB and (defensively) the MCP server factory so any startup
  // errors surface immediately.
  openDb();
  // Apply any persisted one-click settings (v0.4.0) to process.env so the
  // bridge starts with the user's chosen AI provider, not just ambient env.
  // Empty store = no-op (env-only users unaffected).
  applyPersistedSettingsToEnv();
  createMcpServer();

  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      send(res, 500, { ok: false, error: message });
    });
  });

  server.listen(PORT, "127.0.0.1", () => {
    const addr = server.address();
    const host = addr && typeof addr === "object" ? `http://${addr.address}:${addr.port}` : "?";
    process.stdout.write(
      `job-application-mcp HTTP bridge listening on ${host}\n` +
        `  GET  /health        — liveness (tool list only when bearer authorized)\n` +
        `  GET  /detect        — system report (bridge + AI + data state)\n` +
        `  GET  /settings      — current AI settings (key masked)\n` +
        `  POST /settings      — apply AI settings (applies live, no restart)\n` +
        `  POST /call          — invoke a tool: { "name", "arguments" }\n` +
        (bridgeToken() || bridgeRequireAuth()
          ? "  auth: Bearer token required (JOB_MCP_HTTP_TOKEN)\n"
          : "  auth: none (set JOB_MCP_HTTP_TOKEN to require a bearer token)\n")
    );
  });

  const shutdown = (sig: string) => {
    process.stderr.write(`\n${sig} received, shutting down.\n`);
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

// Only start the server when run as the entry point, not when imported (e.g. by
// tests importing `allowedOrigin`). Avoids a side-effect listener on import.
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  main().catch((err) => {
    console.error("job-application-mcp HTTP bridge failed to start:", err);
    process.exit(1);
  });
}
