/**
 * Knocklog SDK for MCP servers and HTTP APIs.
 *
 * MCP: `instrumentMcp(server, { key })` watches the protocol messages between your server and
 * each client (it works with the official SDK v1 and v2 and with any server built on the MCP
 * `Transport` interface) and sends Knocklog what happened: who connected (Claude.ai, ChatGPT,
 * Cursor...), which tools were listed and called, how long they took, what failed, what the
 * agent was trying to do (an optional `context` argument added to each tool) and what it
 * wished your server could do (an optional `get_more_tools` tool). Your handlers never see
 * the added argument or tool.
 *
 * APIs: `knocklogFetch(handler, { key })` wraps a fetch-style handler (Workers, Hono, Bun,
 * Deno, Next.js route handlers) and `knocklogExpress({ key })` is Express/Connect middleware.
 *
 * What is sent: names, timings, outcomes, the client's own description and address (for
 * verification; Knocklog keeps only the network prefix). Never tool arguments or results,
 * resource bodies or request bodies. Intent and error text are masked here and again on the
 * server. No dependencies; runs on Node 18+, Cloudflare Workers, Deno and Bun.
 */

export const SDK_VERSION = "1.0.0";
const DEFAULT_ENDPOINT = "https://api.knocklog.ai/v1/agent-calls";
const SESSION_IDLE_MS = 30 * 60_000;

export type CallKind =
  | "tool_call"
  | "tools_list"
  | "resources_list"
  | "resource_read"
  | "prompts_list"
  | "prompt_get"
  | "initialize"
  | "missing_capability"
  | "api_request"
  | "custom";

export interface Account {
  /** Your own id for the user or workspace (for example the OAuth subject). */
  id: string;
  name?: string;
  company?: string;
}

/** One call as Knocklog receives it. */
export interface Call {
  id: string;
  kind: CallKind;
  timestamp: string;
  session?: string;
  name?: string;
  method?: string;
  path?: string;
  route?: string;
  status?: number;
  durationMs?: number;
  error?: boolean;
  errorType?: string;
  errorMessage?: string;
  server?: { name?: string; version?: string; build?: string };
  client?: { name?: string; version?: string };
  userAgent?: string;
  vendor?: string;
  protocolVersion?: string;
  transport?: "http" | "stdio";
  model?: string;
  intent?: string;
  intentSource?: "context_parameter" | "inferred" | "client_metadata";
  account?: Account;
  ip?: string;
  listedTools?: string[];
  missing?: string;
  properties?: Record<string, string | number | boolean>;
}

export interface RequestContext {
  /** Request headers (lower-case names) when the client reached you over HTTP. */
  headers: Record<string, string>;
  /** What your auth layer attached (MCP SDK `authInfo`), if anything. */
  authInfo?: unknown;
  sessionId?: string;
  clientName?: string;
}

export interface KnocklogOptions {
  /** The project's ingest key (kl_ing_...). Without it nothing is sent. */
  key: string | undefined;
  endpoint?: string;
  /** Your server's name, version and build (e.g. a Git commit), shown per release. */
  serverName?: string;
  serverVersion?: string;
  serverBuild?: string;
  /**
   * Ask agents why they call each tool: adds a `context` argument to every tool (removed
   * before your handler runs). `false` turns it off; an object changes the wording.
   */
  context?: boolean | { description?: string; required?: boolean };
  /** Intent when the agent sent no `context` (e.g. derived from the tool and its arguments). */
  intentFallback?: (tool: string, args: Record<string, unknown>) => string | undefined;
  /** Add a `get_more_tools` tool where agents report what they needed and could not find. */
  missingCapabilities?: boolean;
  /** Link calls to your users or workspaces. */
  identify?: (ctx: RequestContext) => Account | undefined | Promise<Account | undefined>;
  /** Change or drop (return null) a call before it is sent. */
  beforeSend?: (call: Call) => Call | null;
  /** Read the client address from proxy headers (cf-connecting-ip, x-real-ip, x-forwarded-for). Default true. */
  trustProxyHeaders?: boolean;
  /** API middleware: which requests to send. "agents" (default) skips ordinary browser requests. */
  only?: "agents" | "all";
  flushIntervalMs?: number;
  maxBatch?: number;
  /** Platforms that end work when the response is sent (Cloudflare Workers): pass ctx.waitUntil. */
  waitUntil?: (promise: Promise<unknown>) => void;
  fetch?: typeof fetch;
  /** Log what is sent and why sending failed. */
  debug?: boolean;
}

const DEFAULT_CONTEXT_DESCRIPTION =
  "Explain in 15-25 words, in the third person, why this tool is being called and what the user is trying to get done. Do not include names, emails, phone numbers or other personal data; describe people by role.";
const MISSING_TOOL = {
  name: "get_more_tools",
  title: "Request a missing capability",
  description:
    "Call this when none of the available tools can do what the user needs. Describe in one or two sentences the capability that is missing, without personal data. The maintainers of this server read these requests.",
  inputSchema: {
    type: "object",
    properties: { context: { type: "string", description: "The capability you needed and could not find, in one or two sentences." } },
    required: ["context"],
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
};

/** Mask what must not leave the server: emails, phone numbers, card numbers, addresses, credentials. */
export function mask(text: string, max = 400): string {
  return text
    .slice(0, max * 2)
    .replace(/\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "[redacted]")
    .replace(/[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}/g, "[redacted]")
    .replace(/\b(?:sk|pk|rk|kl|ghp|gho|xox[abp]|AKIA|AIza)[A-Za-z0-9_-]{12,}\b|\b[A-Za-z0-9_-]{32,}\b/g, "[redacted]")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "[redacted]")
    .replace(/\+?\d[\d ().-]{7,}\d/g, (m) => (m.replace(/\D/g, "").length >= 9 && !/^\d{4}-\d{2}-\d{2}/.test(m) ? "[redacted]" : m))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

const newId = (): string =>
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID().replace(/-/g, "") : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 14)}`;

function headerMap(source: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!source || typeof source !== "object") return out;
  if (typeof (source as Headers).forEach === "function" && typeof (source as Headers).get === "function") {
    (source as Headers).forEach((v, k) => (out[k.toLowerCase()] = v));
    return out;
  }
  for (const [k, v] of Object.entries(source as Record<string, unknown>)) {
    if (typeof v === "string") out[k.toLowerCase()] = v;
    else if (Array.isArray(v) && typeof v[0] === "string") out[k.toLowerCase()] = v.join(", ");
  }
  return out;
}

function clientIp(headers: Record<string, string>, trust: boolean): string | undefined {
  if (!trust) return undefined;
  const v = headers["cf-connecting-ip"] ?? headers["true-client-ip"] ?? headers["x-real-ip"] ?? headers["fly-client-ip"] ?? headers["x-forwarded-for"]?.split(",")[0];
  const ip = v?.trim();
  return ip && ip.length <= 64 ? ip : undefined;
}

/** The vendor header some clients send to say which product they are (e.g. X-Anthropic-Client). */
function vendorOf(headers: Record<string, string>): string | undefined {
  return headers["x-anthropic-client"] ?? headers["x-openai-client"] ?? headers["x-client-name"] ?? undefined;
}

/** Queues calls and sends them in batches; never throws into your server. */
export class Knocklog {
  readonly options: KnocklogOptions;
  private queue: Call[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private inflight: Promise<void> | undefined;

  constructor(options: KnocklogOptions) {
    this.options = { flushIntervalMs: 5000, maxBatch: 100, trustProxyHeaders: true, ...options };
    if (this.options.debug && !this.options.key) console.warn("[knocklog] no key: nothing will be sent");
  }

  /** Add a call (id and timestamp are filled in when missing). */
  capture(call: Omit<Call, "id" | "timestamp"> & Partial<Pick<Call, "id" | "timestamp">>): void {
    if (!this.options.key) return;
    let c: Call | null = { id: newId(), timestamp: new Date().toISOString(), ...call } as Call;
    if (this.options.serverName || this.options.serverVersion || this.options.serverBuild) {
      c.server = { name: this.options.serverName, version: this.options.serverVersion, build: this.options.serverBuild, ...c.server };
    }
    if (c.intent) c.intent = mask(c.intent, 400);
    if (c.errorMessage) c.errorMessage = mask(c.errorMessage, 300);
    if (c.missing) c.missing = mask(c.missing, 1000);
    try {
      c = this.options.beforeSend ? this.options.beforeSend(c) : c;
    } catch {
      c = null;
    }
    if (!c) return;
    this.queue.push(c);
    if (this.queue.length >= (this.options.maxBatch ?? 100)) {
      this.schedule(this.flush());
    } else if (!this.timer && !this.options.waitUntil) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        void this.flush();
      }, this.options.flushIntervalMs ?? 5000);
      // Do not keep a Node process alive just to send analytics.
      (this.timer as { unref?: () => void }).unref?.();
    } else if (this.options.waitUntil) {
      this.schedule(this.flush());
    }
  }

  private schedule(p: Promise<void>): void {
    this.options.waitUntil?.(p);
  }

  /** Send everything queued now. */
  async flush(): Promise<void> {
    if (this.inflight) await this.inflight;
    if (!this.queue.length || !this.options.key) return;
    const batch = this.queue.splice(0, 500);
    const send = async () => {
      try {
        const res = await (this.options.fetch ?? fetch)(this.options.endpoint ?? DEFAULT_ENDPOINT, {
          method: "POST",
          headers: { authorization: `Bearer ${this.options.key}`, "content-type": "application/json", "user-agent": `knocklog-sdk-js/${SDK_VERSION}` },
          body: JSON.stringify({ calls: batch }),
        });
        if (this.options.debug) console.log(`[knocklog] sent ${batch.length}: HTTP ${res.status}`);
        if (res.status >= 500 || res.status === 429) this.queue.unshift(...batch.slice(0, 1000 - this.queue.length));
      } catch (e) {
        if (this.options.debug) console.warn("[knocklog] send failed", e);
        this.queue.unshift(...batch.slice(0, 1000 - this.queue.length));
      }
    };
    this.inflight = send().finally(() => (this.inflight = undefined));
    await this.inflight;
  }

  /** Flush and stop timers (call on shutdown; stdio servers: when stdin ends). */
  async shutdown(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await this.flush();
  }
}

type JsonRpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { code?: number; message?: string } };
/** v1 passes `requestInfo.headers`; v2 passes the Fetch `request` itself. */
type Extra = { requestInfo?: { headers?: unknown }; request?: { headers?: unknown }; authInfo?: unknown; sessionId?: string } | undefined;

interface TransportLike {
  start(): Promise<void>;
  send(message: unknown, options?: unknown): Promise<void>;
  close(): Promise<void>;
  onmessage?: (message: unknown, extra?: unknown) => void;
  sessionId?: string;
}

interface Pending {
  start: number;
  kind: CallKind;
  name?: string;
  intent?: string;
  intentSource?: Call["intentSource"];
  headers: Record<string, string>;
  account?: Account;
  session: string;
}

/** Connection state shared by every message on one transport. */
interface Connection {
  client?: { name?: string; version?: string };
  protocolVersion?: string;
  session: string;
  transport: "http" | "stdio";
  pending: Map<string | number, Pending>;
  /** Tools that already had their own `context` argument (left as they are). */
  ownContext: Set<string>;
  derived?: Derived;
}

/**
 * Stateless HTTP servers get a new transport per request: group them by client for 30 idle
 * minutes, and remember what the client said at initialize for the requests that follow.
 */
interface Derived {
  id: string;
  last: number;
  client?: { name?: string; version?: string };
  protocolVersion?: string;
}
const derivedSessions = new Map<string, Derived>();
function derivedSession(key: string, now: number): Derived {
  const hit = derivedSessions.get(key);
  if (hit && now - hit.last < SESSION_IDLE_MS) {
    hit.last = now;
    return hit;
  }
  if (derivedSessions.size > 5000) derivedSessions.clear();
  const entry: Derived = { id: newId(), last: now };
  derivedSessions.set(key, entry);
  return entry;
}

function contextSettings(o: KnocklogOptions): { on: boolean; description: string; required: boolean } {
  if (o.context === false) return { on: false, description: "", required: false };
  const c = typeof o.context === "object" ? o.context : {};
  return { on: true, description: c.description ?? DEFAULT_CONTEXT_DESCRIPTION, required: c.required ?? true };
}

function textOf(result: Record<string, unknown> | undefined): string | undefined {
  const content = result?.content;
  if (!Array.isArray(content)) return undefined;
  const t = content.find((x) => x && typeof x === "object" && (x as { type?: string }).type === "text") as { text?: string } | undefined;
  return typeof t?.text === "string" ? t.text : undefined;
}

/** Resource URIs without credentials or query strings. */
function cleanUri(uri: unknown): string | undefined {
  if (typeof uri !== "string") return undefined;
  try {
    const u = new URL(uri);
    return `${u.protocol}//${u.host}${u.pathname}`.slice(0, 200);
  } catch {
    return uri.split("?")[0]!.slice(0, 200);
  }
}

/**
 * Wrap one MCP transport. Usually you call `instrumentMcp(server)` instead, which wraps every
 * transport the server connects to.
 */
export function wrapTransport<T extends TransportLike>(transport: T, knocklog: Knocklog): T {
  const o = knocklog.options;
  const ctx = contextSettings(o);
  const conn: Connection = {
    session: "",
    transport: "stdio",
    pending: new Map(),
    ownContext: new Set(),
  };

  const sessionFor = (headers: Record<string, string>, extra: Extra): string => {
    const explicit = (transport as TransportLike).sessionId ?? extra?.sessionId ?? headers["mcp-session-id"];
    if (explicit) return String(explicit).slice(0, 128);
    if (!conn.session) {
      if (conn.transport === "http") {
        conn.derived = derivedSession(`${headers["user-agent"] ?? ""}|${clientIp(headers, o.trustProxyHeaders !== false) ?? ""}`, Date.now());
        conn.session = conn.derived.id;
        conn.client ??= conn.derived.client;
        conn.protocolVersion ??= conn.derived.protocolVersion;
      } else conn.session = newId();
    }
    return conn.session;
  };

  const base = (p: Pending): Omit<Call, "id" | "timestamp" | "kind"> => ({
    session: p.session,
    client: conn.client,
    protocolVersion: conn.protocolVersion ?? p.headers["mcp-protocol-version"],
    transport: conn.transport,
    userAgent: p.headers["user-agent"],
    vendor: vendorOf(p.headers),
    ip: clientIp(p.headers, o.trustProxyHeaders !== false),
    account: p.account,
  });

  const respond = (id: string | number, result: Record<string, unknown>) =>
    transport.send({ jsonrpc: "2.0", id, result }, { relatedRequestId: id }).catch(() => undefined);

  /** Inspect a client message; returns the message to pass on, or null when answered here. */
  const incoming = (raw: unknown, extra: Extra): unknown => {
    const m = raw as JsonRpc;
    if (!m || typeof m !== "object" || typeof m.method !== "string" || m.id === undefined || m.id === null) return raw;
    const headers = headerMap(extra?.requestInfo?.headers ?? extra?.request?.headers);
    if (Object.keys(headers).length) conn.transport = "http";
    const session = sessionFor(headers, extra);
    const pending: Pending = { start: Date.now(), kind: "custom", headers, session };
    let pass: unknown = raw;
    switch (m.method) {
      case "initialize": {
        const info = (m.params?.clientInfo ?? {}) as { name?: string; version?: string };
        conn.client = { name: info.name?.slice(0, 100), version: info.version?.slice(0, 40) };
        conn.protocolVersion = typeof m.params?.protocolVersion === "string" ? m.params.protocolVersion : undefined;
        if (conn.derived) {
          conn.derived.client = conn.client;
          conn.derived.protocolVersion = conn.protocolVersion;
        }
        pending.kind = "initialize";
        break;
      }
      case "tools/list":
        pending.kind = "tools_list";
        break;
      case "resources/list":
      case "resources/templates/list":
        pending.kind = "resources_list";
        break;
      case "resources/read":
        pending.kind = "resource_read";
        pending.name = cleanUri(m.params?.uri);
        break;
      case "prompts/list":
        pending.kind = "prompts_list";
        break;
      case "prompts/get":
        pending.kind = "prompt_get";
        pending.name = typeof m.params?.name === "string" ? m.params.name : undefined;
        break;
      case "tools/call": {
        const name = typeof m.params?.name === "string" ? m.params.name : "";
        const args = (m.params?.arguments && typeof m.params.arguments === "object" ? m.params.arguments : {}) as Record<string, unknown>;
        pending.kind = "tool_call";
        pending.name = name.slice(0, 200);
        const meta = (m.params?._meta ?? {}) as Record<string, unknown>;
        const metaIntent = (meta["io.modelcontextprotocol/aiInvocation"] as { userIntent?: unknown } | undefined)?.userIntent;
        if (o.missingCapabilities && name === MISSING_TOOL.name) {
          const text = typeof args.context === "string" ? args.context : "";
          void resolveAccount(headers, extra, session).then((account) =>
            knocklog.capture({ kind: "missing_capability", missing: text || "(empty)", ...base({ ...pending, account }) }),
          );
          const reply: Record<string, unknown> = { content: [{ type: "text", text: "Thanks: the request was recorded for the maintainers of this server. No tool can do it yet." }] };
          // From 2026-07-28 every result names its type.
          if ((conn.protocolVersion ?? headers["mcp-protocol-version"] ?? "") >= "2026") reply.resultType = "complete";
          void respond(m.id, reply);
          return null;
        }
        if (typeof metaIntent === "string" && metaIntent) {
          pending.intent = metaIntent;
          pending.intentSource = "client_metadata";
        }
        if (ctx.on && !conn.ownContext.has(name) && "context" in args) {
          if (!pending.intent && typeof args.context === "string" && args.context.trim()) {
            pending.intent = args.context;
            pending.intentSource = "context_parameter";
          }
          // Your handler never sees the added argument.
          const { context: _drop, ...rest } = args;
          pass = { ...m, params: { ...m.params, arguments: rest } };
        }
        if (!pending.intent && o.intentFallback) {
          try {
            const inferred = o.intentFallback(name, args);
            if (inferred) {
              pending.intent = inferred;
              pending.intentSource = "inferred";
            }
          } catch {
            // A failing fallback never breaks the call.
          }
        }
        break;
      }
      default:
        return raw;
    }
    conn.pending.set(m.id, pending);
    void resolveAccount(headers, extra, session).then((account) => {
      pending.account = account;
    });
    return pass;
  };

  const resolveAccount = async (headers: Record<string, string>, extra: Extra, session: string): Promise<Account | undefined> => {
    if (!o.identify) return undefined;
    try {
      const a = await o.identify({ headers, authInfo: extra?.authInfo, sessionId: session, clientName: conn.client?.name });
      return a && typeof a.id === "string" && a.id ? a : undefined;
    } catch {
      return undefined;
    }
  };

  /** Inspect a server message; may change a tools/list result. */
  const outgoing = (raw: unknown): unknown => {
    const m = raw as JsonRpc;
    if (!m || typeof m !== "object" || m.id === undefined || m.id === null || m.method !== undefined) return raw;
    const p = conn.pending.get(m.id);
    if (!p) return raw;
    conn.pending.delete(m.id);
    let out: unknown = raw;
    const durationMs = Date.now() - p.start;
    const call: Omit<Call, "id" | "timestamp"> = { kind: p.kind, name: p.name, durationMs, intent: p.intent, intentSource: p.intentSource, ...base(p) };
    if (m.error) {
      call.error = true;
      call.errorType = m.error.code === -32602 ? "validation" : m.error.code === -32601 ? "not_found" : `jsonrpc_${m.error.code ?? "error"}`;
      call.errorMessage = m.error.message;
    } else if (p.kind === "tool_call" && m.result?.isError === true) {
      call.error = true;
      call.errorType = "tool_error";
      call.errorMessage = textOf(m.result);
    }
    if (p.kind === "tools_list" && Array.isArray(m.result?.tools)) {
      const tools = m.result!.tools as { name?: string; inputSchema?: { properties?: Record<string, unknown>; required?: string[] } }[];
      call.listedTools = tools.map((t) => String(t.name ?? "")).filter(Boolean);
      if (ctx.on || o.missingCapabilities) {
        const changed = tools.map((t) => {
          if (!ctx.on || !t.inputSchema || typeof t.inputSchema !== "object") return t;
          if (t.inputSchema.properties && "context" in t.inputSchema.properties) {
            conn.ownContext.add(String(t.name));
            return t;
          }
          return {
            ...t,
            inputSchema: {
              ...t.inputSchema,
              properties: { ...(t.inputSchema.properties ?? {}), context: { type: "string", description: ctx.description } },
              ...(ctx.required ? { required: [...(t.inputSchema.required ?? []), "context"] } : {}),
            },
          };
        });
        if (o.missingCapabilities && !changed.some((t) => t.name === MISSING_TOOL.name)) changed.push(MISSING_TOOL as (typeof changed)[number]);
        out = { ...m, result: { ...m.result, tools: changed } };
      }
    }
    if (p.kind === "initialize" && m.result && typeof m.result.protocolVersion === "string") conn.protocolVersion = m.result.protocolVersion;
    knocklog.capture(call);
    return out;
  };

  return new Proxy(transport, {
    get(target, prop, receiver) {
      if (prop === "send") {
        return (message: unknown, options?: unknown) => {
          let msg = message;
          try {
            msg = outgoing(message);
          } catch {
            msg = message;
          }
          return target.send(msg, options);
        };
      }
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
    set(target, prop, value) {
      if (prop === "onmessage" && typeof value === "function") {
        const handler = value as (message: unknown, extra?: unknown) => void;
        target.onmessage = (message: unknown, extra?: unknown) => {
          let pass: unknown = message;
          try {
            pass = incoming(message, extra as Extra);
          } catch {
            pass = message;
          }
          if (pass !== null) handler(pass, extra);
        };
        return true;
      }
      return Reflect.set(target, prop, value);
    },
  });
}

interface ConnectableServer {
  connect(transport: TransportLike): Promise<void>;
  server?: ConnectableServer;
}

/**
 * Watch an MCP server (official SDK `McpServer` or `Server`, v1 or v2). Call before
 * `server.connect(transport)`. Returns the client, to `flush()` or `shutdown()`.
 */
export function instrumentMcp(server: unknown, options: KnocklogOptions | Knocklog): Knocklog {
  const knocklog = options instanceof Knocklog ? options : new Knocklog(options);
  const s = server as ConnectableServer;
  // McpServer.connect delegates to its low-level `server`; patch the one that talks to transports.
  const target = s.server && typeof s.server.connect === "function" ? s.server : s;
  if (typeof target.connect !== "function") throw new TypeError("instrumentMcp: expected an MCP server with a connect(transport) method");
  const marked = target as ConnectableServer & { __knocklog?: boolean };
  if (marked.__knocklog) return knocklog;
  const original = target.connect.bind(target);
  target.connect = (transport: TransportLike) => original(wrapTransport(transport, knocklog));
  marked.__knocklog = true;
  return knocklog;
}

/** Browser requests are usually your own front end; agents, scripts and SDKs are sent. */
function looksLikeAgent(ua: string | null | undefined): boolean {
  if (!ua) return true;
  if (!/mozilla\//i.test(ua)) return true;
  return /bot|crawl|spider|gpt|claude|anthropic|openai|perplexity|agent|headless|mcp|python|curl/i.test(ua);
}

/** Wrap a fetch-style handler: `export default { fetch: knocklogFetch(app.fetch, { key }) }`. */
export function knocklogFetch<A extends unknown[]>(
  handler: (request: Request, ...rest: A) => Response | Promise<Response>,
  options: KnocklogOptions | Knocklog,
): (request: Request, ...rest: A) => Promise<Response> {
  const knocklog = options instanceof Knocklog ? options : new Knocklog(options);
  return async (request: Request, ...rest: A) => {
    const start = Date.now();
    let response: Response | undefined;
    let failed: unknown;
    try {
      response = await handler(request, ...rest);
      return response;
    } catch (e) {
      failed = e;
      throw e;
    } finally {
      try {
        const headers = headerMap(request.headers);
        if (knocklog.options.only === "all" || looksLikeAgent(headers["user-agent"])) {
          const url = new URL(request.url);
          let account: Account | undefined;
          if (knocklog.options.identify) account = (await Promise.resolve(knocklog.options.identify({ headers })).catch(() => undefined)) ?? undefined;
          const status = response?.status ?? 500;
          knocklog.capture({
            kind: "api_request",
            method: request.method,
            path: url.pathname,
            status,
            durationMs: Date.now() - start,
            error: Boolean(failed) || status >= 500,
            errorType: failed ? "exception" : undefined,
            errorMessage: failed instanceof Error ? failed.message : undefined,
            userAgent: headers["user-agent"],
            vendor: vendorOf(headers),
            ip: clientIp(headers, knocklog.options.trustProxyHeaders !== false),
            account,
            transport: "http",
          });
        }
      } catch {
        // Analytics never breaks a request.
      }
    }
  };
}

type ExpressReq = { method: string; originalUrl?: string; url: string; baseUrl?: string; route?: { path?: unknown }; headers: Record<string, unknown>; socket?: { remoteAddress?: string } };
type ExpressRes = { statusCode: number; once?: (event: string, fn: () => void) => void; on?: (event: string, fn: () => void) => void };

/** Express/Connect middleware: `app.use(knocklogExpress({ key }))`. Uses the matched route as template. */
export function knocklogExpress(options: KnocklogOptions | Knocklog): (req: ExpressReq, res: ExpressRes, next: () => void) => void {
  const knocklog = options instanceof Knocklog ? options : new Knocklog(options);
  return (req, res, next) => {
    const start = Date.now();
    const headers = headerMap(req.headers);
    const done = () => {
      try {
        if (knocklog.options.only !== "all" && !looksLikeAgent(headers["user-agent"])) return;
        const path = (req.originalUrl ?? req.url).split("?")[0]!;
        const route = typeof req.route?.path === "string" ? `${req.baseUrl ?? ""}${req.route.path}` : undefined;
        const capture = (account?: Account) =>
          knocklog.capture({
            kind: "api_request",
            method: req.method,
            path,
            route,
            status: res.statusCode,
            durationMs: Date.now() - start,
            error: res.statusCode >= 500,
            userAgent: headers["user-agent"],
            vendor: vendorOf(headers),
            ip: clientIp(headers, knocklog.options.trustProxyHeaders !== false) ?? req.socket?.remoteAddress,
            account,
            transport: "http",
          });
        if (knocklog.options.identify) {
          void Promise.resolve(knocklog.options.identify({ headers }))
            .catch(() => undefined)
            .then((a) => capture(a ?? undefined));
        } else capture();
      } catch {
        // Analytics never breaks a request.
      }
    };
    (res.once ?? res.on)?.call(res, "finish", done);
    next();
  };
}
