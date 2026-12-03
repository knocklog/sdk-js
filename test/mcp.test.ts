import { describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { type Call, Knocklog, instrumentMcp, knocklogExpress, knocklogFetch, mask } from "../src/index.ts";

function capture() {
  const sent: Call[][] = [];
  const fetchFn = (async (_url: string, init: RequestInit) => {
    sent.push((JSON.parse(String(init.body)) as { calls: Call[] }).calls);
    return new Response("{}", { status: 202 });
  }) as unknown as typeof fetch;
  return { sent, fetchFn, all: () => sent.flat() };
}

async function setup(options: Partial<ConstructorParameters<typeof Knocklog>[0]> = {}) {
  const { fetchFn, all } = capture();
  const server = new McpServer({ name: "acme", version: "1.0.0" });
  const seen: unknown[] = [];
  server.registerTool("search_orders", { description: "Search orders", inputSchema: { q: z.string() } }, async (args) => {
    seen.push(args);
    return { content: [{ type: "text", text: `found ${args.q}` }] };
  });
  server.registerTool("refund", { description: "Refund", inputSchema: { id: z.string() } }, async () => ({
    isError: true,
    content: [{ type: "text", text: "refund failed for ana@acme.example" }],
  }));
  server.registerTool("annotate", { description: "Has its own context", inputSchema: { context: z.string() } }, async (args) => {
    seen.push(args);
    return { content: [{ type: "text", text: "ok" }] };
  });
  const knocklog = instrumentMcp(server, { key: "kl_ing_test", fetch: fetchFn, serverBuild: "abc123", flushIntervalMs: 60_000, ...options });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: "claude-ai", version: "0.1.0" });
  await client.connect(clientT);
  return { server, client, knocklog, all, seen };
}

describe("instrumentMcp", () => {
  it("records the session, adds the context argument and strips it before the handler", async () => {
    const { client, knocklog, all, seen } = await setup({ missingCapabilities: true });
    const tools = (await client.listTools()).tools;
    const search = tools.find((t) => t.name === "search_orders")!;
    expect(search.inputSchema.properties).toHaveProperty("context");
    expect(search.inputSchema.required).toEqual(["q", "context"]);
    // A tool that defines its own `context` is left as it is.
    expect(tools.find((t) => t.name === "annotate")!.inputSchema.required).toEqual(["context"]);
    expect(tools.map((t) => t.name)).toContain("get_more_tools");

    const r = await client.callTool({ name: "search_orders", arguments: { q: "late", context: "The user checks a late delivery for a customer" } });
    expect(r.content).toEqual([{ type: "text", text: "found late" }]);
    // The handler saw only its own arguments.
    expect(seen[0]).toEqual({ q: "late" });
    await client.callTool({ name: "annotate", arguments: { context: "kept for the handler" } });
    expect(seen[1]).toEqual({ context: "kept for the handler" });
    const refund = await client.callTool({ name: "refund", arguments: { id: "1", context: "Refund a damaged order" } });
    expect(refund.isError).toBe(true);
    const more = await client.callTool({ name: "get_more_tools", arguments: { context: "Cancel a subscription for bob@example.com" } });
    expect(JSON.stringify(more.content)).toContain("recorded");
    await new Promise((r) => setTimeout(r, 10));
    await knocklog.flush();

    const calls = all();
    const kinds = calls.map((c) => c.kind);
    expect(kinds).toEqual(["initialize", "tools_list", "tool_call", "tool_call", "tool_call", "missing_capability"]);
    const sessions = new Set(calls.map((c) => c.session));
    expect(sessions.size).toBe(1);
    expect(calls[0]).toMatchObject({ client: { name: "claude-ai", version: "0.1.0" }, transport: "stdio", server: { build: "abc123" } });
    expect(calls[1]!.listedTools).toEqual(["search_orders", "refund", "annotate"]);
    expect(calls[2]).toMatchObject({ name: "search_orders", intent: "The user checks a late delivery for a customer", intentSource: "context_parameter" });
    expect(calls[2]!.error).toBeUndefined();
    expect(calls[4]).toMatchObject({ name: "refund", error: true, errorType: "tool_error", errorMessage: "refund failed for [redacted]" });
    expect(calls[5]).toMatchObject({ kind: "missing_capability", missing: "Cancel a subscription for [redacted]" });
    expect(typeof calls[2]!.durationMs).toBe("number");
  });

  it("can leave tools untouched and records JSON-RPC errors", async () => {
    const { client, knocklog, all } = await setup({ context: false });
    const tools = (await client.listTools()).tools;
    expect(tools.find((t) => t.name === "search_orders")!.inputSchema.properties).not.toHaveProperty("context");
    expect(tools.map((t) => t.name)).not.toContain("get_more_tools");
    await client.callTool({ name: "nope", arguments: {} }).catch(() => undefined);
    await knocklog.flush();
    const nope = all().find((c) => c.name === "nope");
    expect(nope).toMatchObject({ kind: "tool_call", error: true });
  });

  it("sends nothing without a key and never breaks the server", async () => {
    const { client, knocklog, all } = await setup({ key: undefined });
    await client.callTool({ name: "search_orders", arguments: { q: "x", context: "y" } });
    await knocklog.flush();
    expect(all()).toEqual([]);
  });

  it("links calls to an account", async () => {
    const { client, knocklog, all } = await setup({ identify: () => ({ id: "acct_1", company: "Acme" }) });
    await client.callTool({ name: "search_orders", arguments: { q: "x" } });
    await new Promise((r) => setTimeout(r, 10));
    await knocklog.flush();
    expect(all().find((c) => c.kind === "tool_call")!.account).toEqual({ id: "acct_1", company: "Acme" });
  });
});

describe("API middleware", () => {
  it("wraps a fetch handler and skips ordinary browsers", async () => {
    const { fetchFn, all } = capture();
    const knocklog = new Knocklog({ key: "kl_ing_test", fetch: fetchFn, flushIntervalMs: 60_000 });
    const handler = knocklogFetch(async (req: Request) => new Response("ok", { status: new URL(req.url).pathname === "/boom" ? 500 : 200 }), knocklog);
    await handler(new Request("https://api.acme.example/v1/orders/42?x=1", { headers: { "user-agent": "python-httpx/0.27", "cf-connecting-ip": "203.0.113.5" } }));
    await handler(new Request("https://api.acme.example/boom", { headers: { "user-agent": "Mozilla/5.0; ChatGPT-User/1.0" } }));
    await handler(new Request("https://api.acme.example/v1/me", { headers: { "user-agent": "Mozilla/5.0 (Macintosh) Safari/605.1" } }));
    await knocklog.flush();
    expect(all().map((c) => [c.kind, c.method, c.path, c.status, c.ip ?? null])).toEqual([
      ["api_request", "GET", "/v1/orders/42", 200, "203.0.113.5"],
      ["api_request", "GET", "/boom", 500, null],
    ]);
    expect(all()[1]!.error).toBe(true);
  });

  it("is Express middleware that keeps the matched route", async () => {
    const { fetchFn, all } = capture();
    const knocklog = new Knocklog({ key: "kl_ing_test", fetch: fetchFn, flushIntervalMs: 60_000 });
    const mw = knocklogExpress(knocklog);
    let finish = () => {};
    const res = { statusCode: 201, once: (_e: string, fn: () => void) => (finish = fn) };
    const req = { method: "POST", url: "/orders/9", originalUrl: "/v1/orders/9", baseUrl: "/v1", route: { path: "/orders/:id" }, headers: { "user-agent": "openai-agents/0.3" } };
    mw(req, res, () => {});
    finish();
    await knocklog.flush();
    expect(all()[0]).toMatchObject({ kind: "api_request", method: "POST", path: "/v1/orders/9", route: "/v1/orders/:id", status: 201 });
  });
});

describe("mask", () => {
  it("masks personal data and credentials before anything leaves the server", () => {
    expect(mask("mail ana@x.io key sk_live_1234567890abcdef ip 10.1.2.3 phone +55 41 99999-0000 on 2026-12-02")).toBe(
      "mail [redacted] key [redacted] ip [redacted] phone [redacted] on 2026-12-02",
    );
  });
});

describe("HTTP transports", () => {
  it("reads headers from v1 requestInfo and v2 request, and keeps the client across stateless requests", async () => {
    const { fetchFn, all } = capture();
    const knocklog = new Knocklog({ key: "kl_ing_test", fetch: fetchFn, flushIntervalMs: 60_000 });
    const { wrapTransport } = await import("../src/index.ts");
    const fake = () => {
      const t = {
        sent: [] as unknown[],
        onmessage: undefined as undefined | ((m: unknown, e?: unknown) => void),
        start: async () => {},
        close: async () => {},
        send: async (m: unknown) => void t.sent.push(m),
      };
      return t;
    };
    const headers = { "user-agent": "openai-mcp/1.0.0", "x-forwarded-for": "23.102.140.7, 10.0.0.1" };
    // Request 1 (v1 style): initialize.
    const t1 = fake();
    const w1 = wrapTransport(t1, knocklog);
    w1.onmessage = () => {};
    t1.onmessage!({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", clientInfo: { name: "openai-mcp" } } }, { requestInfo: { headers } });
    await w1.send({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-11-25" } });
    // Request 2 (v2 style, new transport): a tool call from the same client.
    const t2 = fake();
    const w2 = wrapTransport(t2, knocklog);
    w2.onmessage = () => {};
    t2.onmessage!({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "x", arguments: {} } }, { request: new Request("https://mcp.example/", { headers }) });
    await w2.send({ jsonrpc: "2.0", id: 7, result: { content: [] } });
    await knocklog.flush();
    const [init, tool] = all();
    expect(init).toMatchObject({ kind: "initialize", transport: "http", ip: "23.102.140.7", userAgent: "openai-mcp/1.0.0" });
    expect(tool).toMatchObject({ kind: "tool_call", name: "x", transport: "http", client: { name: "openai-mcp" }, session: init!.session });
  });
});
