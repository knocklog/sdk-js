# Knocklog SDK for MCP servers and APIs (JavaScript/TypeScript)

See which AI agents use your MCP server and your API: Claude.ai, ChatGPT, Cursor, Claude Code and
the rest, which tools they call, how long each call takes, what fails, what the agent was trying
to do and what it wished your server could do. Real use is kept apart from the catalog and uptime
robots that only check that your server answers, and hosted clients are verified against the
addresses their operators publish.

No dependencies. Node 18+, Cloudflare Workers, Deno and Bun. Works with the official MCP SDK v1
(`@modelcontextprotocol/sdk`) and v2 (`@modelcontextprotocol/server`), over stdio and HTTP.

## Install

```bash
npm install https://knocklog.ai/sdk/knocklog-sdk-latest.tgz
```

Get the ingest key (`kl_ing_...`) from your project at https://knocklog.ai/report.

## MCP server

```ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { instrumentMcp } from "@knocklog/sdk";

const server = new McpServer({ name: "acme", version: "1.0.0" });
// ...register tools...

const knocklog = instrumentMcp(server, {
  key: process.env.KNOCKLOG_INGEST_KEY,
  serverVersion: "1.0.0",
  missingCapabilities: true, // adds get_more_tools
  identify: ({ authInfo }) => (authInfo ? { id: authInfo.clientId } : undefined),
});
await server.connect(transport);

// stdio servers: send what is left when the client goes away
process.stdin.on("end", () => knocklog.shutdown());
```

On Cloudflare Workers, pass `waitUntil: ctx.waitUntil.bind(ctx)` so calls are sent after the
response.

### What agents see

- Every tool gets an optional `context` argument ("why is this tool being called"). The SDK takes
  it out before your handler runs. Turn it off with `context: false`, or change the wording with
  `context: { description: "..." }`.
- With `missingCapabilities: true`, a `get_more_tools` tool lets agents say what they needed and
  could not find.

## HTTP API

```ts
import { knocklogFetch, knocklogExpress } from "@knocklog/sdk";

// Workers, Hono, Bun, Deno, Next.js route handlers
export default { fetch: knocklogFetch(app.fetch, { key: env.KNOCKLOG_INGEST_KEY }) };

// Express / Connect
app.use(knocklogExpress({ key: process.env.KNOCKLOG_INGEST_KEY }));
```

By default ordinary browser requests are skipped (`only: "all"` sends everything).

## What is sent, and what is not

Sent: the kind of request, tool/resource/prompt names, timings, outcomes and error text (masked),
the client's own name, User-Agent and address (Knocklog checks it and keeps only the network
prefix), the intent text (masked) and the account you return from `identify`.

Never sent: tool arguments or results, resource contents, prompt contents, request or response
bodies. Emails, phone numbers, card numbers, addresses and credentials are masked in the SDK and
again on Knocklog's side. `beforeSend` lets you change or drop any call.

## License

MIT
