import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";

process.env.JOB_MCP_DATA_DIR = "./data-test-http-bridge-auth";
process.env.JOB_MCP_HTTP_TOKEN = "bridge-secret";
process.env.JOB_MCP_HTTP_REQUIRE_AUTH = "1";
delete process.env.JOB_MCP_HTTP_PORT;

let handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
let server: Server;
let port = 0;

before(async () => {
  const mod = await import("../src/http.js");
  handle = mod.handle;
  await new Promise<void>((resolve) => {
    server = createServer((req, res) =>
      handle(req, res).catch((err) => {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: String(err) }));
      })
    );
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      port = addr && typeof addr === "object" ? addr.port : 0;
      resolve();
    });
  });
});

after(() => server?.close());

async function getHealth(auth?: string) {
  const res = await fetch(`http://127.0.0.1:${port}/health`, {
    headers: auth ? { Authorization: `Bearer ${auth}` } : {},
  });
  return { status: res.status, body: (await res.json()) as { ok: boolean; data?: { tools?: string[]; status?: string } } };
}

test("GET /health without bearer does not expose tool names", async () => {
  const { status, body } = await getHealth();
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.data?.status, "up");
  assert.equal(body.data?.tools, undefined);
});

test("GET /health with valid bearer lists tools", async () => {
  const { body } = await getHealth("bridge-secret");
  assert.ok(body.data?.tools?.length);
  assert.ok(body.data?.tools?.length);
});

test("POST /call without bearer is rejected when token required", async () => {
  const res = await fetch(`http://127.0.0.1:${port}/call`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "get_profile", arguments: {} }),
  });
  assert.equal(res.status, 401);
});