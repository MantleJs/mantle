import type { IdempotencyRecord } from "@mantlejs/idempotency";
import { idempotency } from "@mantlejs/idempotency";
import { http } from "@mantlejs/http";
import type { MantleApplication, ServiceParams } from "@mantlejs/mantle";
import { RepositoryService, mantle } from "@mantlejs/mantle";
import { MemoryRepository } from "@mantlejs/memory";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import type { McpServerFactory } from "./mcp.js";
import { mcp } from "./mcp.js";
import { IDEMPOTENCY_KEY_META, IDEMPOTENCY_KEY_NOTE } from "./tools.js";
import type { McpOptions } from "./types.js";

/**
 * PRD spec 10: an agent sends an idempotency key as `_meta["com.mantlejs/idempotencyKey"]` on
 * `tools/call`; generated tools and layered `call` put it in `params.idempotencyKey`, where a real
 * `idempotency()` guard replays a retried `create` instead of running it twice.
 */

interface Payment extends Record<string, unknown> {
  id?: string;
  amount: number;
}

function buildApp(options: Partial<McpOptions> = {}, guardOptions: { required?: boolean } = {}) {
  const app = mantle();
  app.configure(http());
  app.configure(mcp({ services: { payments: ["find", "create", "patch"] }, transport: "http", ...options }));
  const payments = new MemoryRepository<Payment>();
  app.use("payments", new RepositoryService<Payment>(payments), {});
  const guard = idempotency({ store: new MemoryRepository<IdempotencyRecord>({ timestamps: false }), ...guardOptions });
  app.service("payments").hooks({
    before: { all: [guard.before] },
    after: { all: [guard.after] },
    error: { all: [guard.error] },
  });
  return { app, payments };
}

async function connect(app: MantleApplication, sessionParams?: ServiceParams): Promise<Client> {
  const server = app.get<McpServerFactory>("mcp:server")(sessionParams);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "spec-client", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  key?: unknown,
): Promise<{ isError: boolean; body: Record<string, unknown> }> {
  const result = await client.callTool({
    name,
    arguments: args,
    ...(key !== undefined ? { _meta: { [IDEMPOTENCY_KEY_META]: key } } : {}),
  });
  const [first] = result.content as Array<{ text: string }>;
  return { isError: result.isError === true, body: JSON.parse(first?.text ?? "null") as Record<string, unknown> };
}

describe("idempotency-key passthrough: tool mode", () => {
  it("an agent retrying a create with the same key gets one record and the replayed result", async () => {
    const { app, payments } = buildApp();
    const client = await connect(app);

    const first = await callTool(client, "payments_create", { data: { amount: 42 } }, "key-1");
    const retry = await callTool(client, "payments_create", { data: { amount: 42 } }, "key-1");

    expect(first.isError).toBe(false);
    expect(retry).toEqual(first);
    expect(await payments.count()).toBe(1);

    // A new key is a new request.
    await callTool(client, "payments_create", { data: { amount: 42 } }, "key-2");
    expect(await payments.count()).toBe(2);
  });

  it("without a key, each call runs (the guard is optional unless required)", async () => {
    const { app, payments } = buildApp();
    const client = await connect(app);
    await callTool(client, "payments_create", { data: { amount: 1 } });
    await callTool(client, "payments_create", { data: { amount: 1 } });
    expect(await payments.count()).toBe(2);
  });

  it("reusing a key with a different request is the guard's Unprocessable", async () => {
    const { app } = buildApp();
    const client = await connect(app);
    await callTool(client, "payments_create", { data: { amount: 1 } }, "key-1");
    expect(await callTool(client, "payments_create", { data: { amount: 2 } }, "key-1")).toMatchObject({
      isError: true,
      body: { name: "Unprocessable", code: 422 },
    });
  });

  it("rejects a non-string key as a BadRequest tool error, without dispatching", async () => {
    const { app, payments } = buildApp();
    const outcome = await callTool(await connect(app), "payments_create", { data: { amount: 1 } }, 42);
    expect(outcome).toMatchObject({
      isError: true,
      body: { name: "BadRequest", message: `_meta["${IDEMPOTENCY_KEY_META}"] must be a string` },
    });
    expect(await payments.count()).toBe(0);
  });

  it("with required, a keyless agent call is rejected with a hint naming the _meta key", async () => {
    const { app } = buildApp({}, { required: true });
    const outcome = await callTool(await connect(app, { provider: "mcp" }), "payments_create", { data: { amount: 1 } });
    expect(outcome).toMatchObject({ isError: true, body: { name: "BadRequest", code: 400 } });
    expect(outcome.body["hint"]).toContain(IDEMPOTENCY_KEY_META);
  });

  it("tells the agent to send and reuse a key, on guarded methods only", async () => {
    const { tools } = await (await connect(buildApp().app)).listTools();
    const description = (name: string) => tools.find((tool) => tool.name === name)?.description ?? "";
    expect(description("payments_create")).toContain(IDEMPOTENCY_KEY_NOTE);
    expect(description("payments_patch")).toContain(IDEMPOTENCY_KEY_NOTE);
    expect(description("payments_find")).not.toContain(IDEMPOTENCY_KEY_META);
  });

  it("does not hand the key to app-authored tools, which may make several calls", async () => {
    const seen: unknown[] = [];
    const { app } = buildApp({
      tools: [
        {
          name: "inspect",
          description: "Report the params a custom tool receives.",
          inputSchema: { type: "object" },
          handler: async (_args, ctx) => {
            seen.push(ctx.params.idempotencyKey);
            return { ok: true };
          },
        },
      ],
    });
    await callTool(await connect(app), "inspect", {}, "key-1");
    expect(seen).toEqual([undefined]);
  });

  it("works over the single-shot HTTP endpoint", async () => {
    const { app, payments } = buildApp();
    const fetchHandler = app.get<(request: Request) => Promise<Response>>("fetchHandler");
    const post = async () => {
      const response = await fetchHandler(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "payments_create",
              arguments: { data: { amount: 7 } },
              _meta: { [IDEMPOTENCY_KEY_META]: "k" },
            },
          }),
        }),
      );
      return ((await response.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]?.text;
    };
    const first = await post();
    expect(await post()).toBe(first);
    expect(await payments.count()).toBe(1);
  });
});

describe("idempotency-key passthrough: layered call", () => {
  it("applies a key sent on call to the method, replaying a retried create", async () => {
    const { app, payments } = buildApp({ mode: "layered" });
    const client = await connect(app);
    const args = { path: "payments", method: "create", args: { data: { amount: 9 } } };

    const first = await callTool(client, "call", args, "key-1");
    const retry = await callTool(client, "call", args, "key-1");
    expect(first.isError).toBe(false);
    expect(retry).toEqual(first);
    expect(await payments.count()).toBe(1);
  });

  it("describe_service carries the same send-a-key note", async () => {
    const client = await connect(buildApp({ mode: "layered" }).app);
    const { body } = await callTool(client, "describe_service", { path: "payments", methods: ["create"] });
    const [create] = body["methods"] as Array<{ description: string }>;
    expect(create?.description).toContain(IDEMPOTENCY_KEY_NOTE);
  });
});
