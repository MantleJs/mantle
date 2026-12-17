import type { AuthEngine } from "@mantlejs/auth";
import { auth, authorizeAgent } from "@mantlejs/auth";
import type { HookContext, MantleApplication, Paginated, ServiceParams } from "@mantlejs/mantle";
import { BadRequest, RepositoryService, mantle } from "@mantlejs/mantle";
import { MemoryRepository } from "@mantlejs/memory";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import type { LayeredMethodDescription, LayeredServiceSummary } from "./layered.js";
import type { McpServerFactory } from "./mcp.js";
import { mcp } from "./mcp.js";
import type { McpOptions } from "./types.js";

interface User extends Record<string, unknown> {
  id?: string;
  name: string;
  age: number;
}

const USER_SCHEMA = {
  type: "object",
  description: "People who can sign in.",
  properties: { id: { type: "string" }, name: { type: "string" }, age: { type: "number" } },
  required: ["name", "age"],
};

const NOTES_SERVICE = {
  find: async () => [{ id: "n1", text: "hello" }],
  summarize: async (data: Record<string, unknown>) => ({ summary: `${String(data["text"] ?? "")}!` }),
};

const SEED: User[] = Array.from({ length: 5 }, (_, i) => ({ id: `u${i}`, name: `user-${i}`, age: 20 + i }));

function buildApp(options: Partial<McpOptions> = {}): MantleApplication {
  const app = mantle();
  app.configure(mcp({ services: { users: true, notes: true }, transport: "stdio", mode: "layered", ...options }));
  app.use("users", new RepositoryService<User>(new MemoryRepository<User>().seed(SEED)), { schema: USER_SCHEMA });
  app.use("notes", NOTES_SERVICE, { methods: ["find", "summarize"] });
  return app;
}

async function connect(app: MantleApplication, sessionParams?: ServiceParams): Promise<Client> {
  const server = app.get<McpServerFactory>("mcp:server")(sessionParams);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "spec-client", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

interface ToolOutcome<T = unknown> {
  isError: boolean;
  body: T;
  note?: string;
}

async function callTool<T = unknown>(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolOutcome<T>> {
  const result = await client.callTool({ name, arguments: args });
  const [first, second] = result.content as Array<{ type: string; text: string }>;
  return {
    isError: result.isError === true,
    body: JSON.parse(first?.text ?? "null") as T,
    ...(second !== undefined ? { note: second.text } : {}),
  };
}

describe("layered mode: tools/list", () => {
  it("lists exactly list_services, describe_service, and call — no per-method tools", async () => {
    const client = await connect(buildApp());
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(["list_services", "describe_service", "call"]);
  });

  it("keeps app-authored tools alongside, and rejects one that reuses a layered tool name", async () => {
    const extra = { name: "ping", description: "Ping.", inputSchema: { type: "object" }, handler: async () => "pong" };
    const client = await connect(buildApp({ tools: [extra] }));
    expect((await client.listTools()).tools.map((tool) => tool.name)).toContain("ping");

    const clash = buildApp({ tools: [{ ...extra, name: "call" }] });
    expect(() => clash.get<McpServerFactory>("mcp:server")()).toThrow(BadRequest);
  });

  it("accepts the mode in option validation and ignores a codeMode provider", async () => {
    const provider = {
      build: () => ({ tools: [{ name: "execute", description: "x", inputSchema: {}, handler: async () => 1 }] }),
    };
    const client = await connect(buildApp({ codeMode: provider }));
    expect((await client.listTools()).tools.map((tool) => tool.name)).not.toContain("execute");
    expect(() => mcp({ services: { users: true }, transport: "stdio", mode: "nope" as "tools" })).toThrow(/layered/);
  });
});

describe("list_services", () => {
  it("lists every exposed path with a one-line description and its exposed methods", async () => {
    const app = buildApp({ services: { users: ["find", "get"], notes: true } });
    const { body } = await callTool<{ services: LayeredServiceSummary[] }>(await connect(app), "list_services", {});
    expect(body.services).toEqual([
      { path: "users", description: "People who can sign in.", methods: ["find", "get"] },
      { path: "notes", description: "The notes service.", methods: ["find", "summarize"] },
    ]);
  });

  it("filters by query keywords across path, description, and method names", async () => {
    const client = await connect(buildApp());
    const byMethod = await callTool<{ services: LayeredServiceSummary[] }>(client, "list_services", {
      query: "summarize",
    });
    expect(byMethod.body.services.map((service) => service.path)).toEqual(["notes"]);

    const byDescription = await callTool<{ services: LayeredServiceSummary[] }>(client, "list_services", {
      query: "SIGN people",
    });
    expect(byDescription.body.services.map((service) => service.path)).toEqual(["users"]);

    const none = await callTool<{ services: LayeredServiceSummary[] }>(client, "list_services", { query: "invoices" });
    expect(none.body.services).toEqual([]);
    expect(none.note).toContain("without query");
  });

  it("rejects unknown arguments", async () => {
    const outcome = await callTool(await connect(buildApp()), "list_services", { path: "users" });
    expect(outcome).toMatchObject({ isError: true, body: { name: "BadRequest", code: 400 } });
  });
});

describe("describe_service", () => {
  it("returns exactly the descriptions and schemas tool mode lists for the same methods", async () => {
    const layered = await connect(buildApp());
    const eager = await connect(buildApp({ mode: "tools" }));
    const { tools } = await eager.listTools();

    for (const path of ["users", "notes"]) {
      const { body } = await callTool<{ path: string; methods: LayeredMethodDescription[] }>(
        layered,
        "describe_service",
        { path },
      );
      expect(body.path).toBe(path);
      for (const described of body.methods) {
        const tool = tools.find((entry) => entry.name === `${path}_${described.method}`);
        expect(tool).toBeDefined();
        // Same text, except sibling-tool names become method names (no articles_patch tool here).
        expect(described.description).toBe(tool?.description?.replace(`${path}_patch`, "the patch method"));
        expect(described.inputSchema).toEqual(tool?.inputSchema);
        expect(described.outputSchema).toEqual(tool?.outputSchema);
      }
      expect(body.methods).toHaveLength(tools.filter((tool) => tool.name.startsWith(`${path}_`)).length);
    }
  });

  it("narrows to the requested methods, in the order asked", async () => {
    const { body } = await callTool<{ methods: LayeredMethodDescription[] }>(
      await connect(buildApp()),
      "describe_service",
      { path: "users", methods: ["patch", "find"] },
    );
    expect(body.methods.map((method) => method.method)).toEqual(["patch", "find"]);
  });

  it("answers NotFound for an unknown or unexposed path, and for an unexposed method", async () => {
    const client = await connect(buildApp({ services: { users: ["find"] } }));
    expect(await callTool(client, "describe_service", { path: "ghosts" })).toMatchObject({
      isError: true,
      body: { name: "NotFound", code: 404, message: "Unknown service 'ghosts'" },
    });
    expect(await callTool(client, "describe_service", { path: "notes" })).toMatchObject({
      isError: true,
      body: { name: "NotFound" },
    });
    expect(await callTool(client, "describe_service", { path: "users", methods: ["remove"] })).toMatchObject({
      isError: true,
      body: { name: "NotFound", message: "Service 'users' has no method 'remove'", hint: "Methods: find." },
    });
  });

  it("requires path", async () => {
    expect(await callTool(await connect(buildApp()), "describe_service", {})).toMatchObject({
      isError: true,
      body: { name: "BadRequest", message: "Invalid arguments for describe_service: missing required 'path'" },
    });
  });
});

describe("call", () => {
  it("returns the same result as the method's own tool, through the same runner (find clamp included)", async () => {
    const query = { query: { where: { age: { $gt: 21 } }, sort: { age: "desc" }, limit: 50 } };
    const layered = await callTool<Paginated<User>>(
      await connect(buildApp({ query: { defaultLimit: 2, maxLimit: 2 } })),
      "call",
      { path: "users", method: "find", args: query },
    );
    const eager = await callTool<Paginated<User>>(
      await connect(buildApp({ mode: "tools", query: { defaultLimit: 2, maxLimit: 2 } })),
      "users_find",
      query,
    );
    expect(layered).toEqual(eager);
    expect(layered.body.data.map((user) => user.age)).toEqual([24, 23]);
    expect(layered.note).toContain("Returned 2 of 3");
  });

  it("runs writes and custom methods through the hook pipeline with provider 'mcp' and params.mcp.mode", async () => {
    const app = buildApp();
    const seen: Array<{ provider: unknown; mode: unknown }> = [];
    app.service("users").hooks({
      before: {
        all: [
          (ctx: HookContext): HookContext => {
            seen.push({ provider: ctx.provider, mode: (ctx.params["mcp"] as { mode?: unknown } | undefined)?.mode });
            return ctx;
          },
        ],
      },
    });
    const client = await connect(app);

    const created = await callTool<User>(client, "call", {
      path: "users",
      method: "create",
      args: { data: { name: "Ada", age: 36 } },
    });
    expect(created).toMatchObject({ isError: false, body: { name: "Ada", age: 36 } });
    const patched = await callTool<User>(client, "call", {
      path: "/users",
      method: "patch",
      args: { id: created.body.id, data: { age: 37 } },
    });
    expect(patched.body).toMatchObject({ name: "Ada", age: 37 });
    expect(seen).toEqual([
      { provider: "mcp", mode: "layered" },
      { provider: "mcp", mode: "layered" },
    ]);

    const summary = await callTool(client, "call", {
      path: "notes",
      method: "summarize",
      args: { data: { text: "hi" } },
    });
    expect(summary.body).toEqual({ summary: "hi!" });
  });

  it("rejects bad args with exactly the error the method's own tool gives", async () => {
    const layered = await connect(buildApp());
    const eager = await connect(buildApp({ mode: "tools" }));
    const cases: Array<[string, Record<string, unknown>]> = [
      ["get", {}],
      ["get", { id: { nested: true } }],
      ["create", { data: "not-an-object" }],
      ["find", { query: {}, extra: 1 }],
    ];
    for (const [method, args] of cases) {
      const viaCall = await callTool(layered, "call", { path: "users", method, args });
      const viaTool = await callTool(eager, `users_${method}`, args);
      expect(viaCall.isError).toBe(true);
      expect(viaCall).toEqual(viaTool);
      expect(viaCall.body).toMatchObject({ name: "BadRequest", code: 400 });
    }
    expect((await callTool(layered, "call", { path: "users", method: "get", args: {} })).body).toMatchObject({
      message: "Invalid arguments for users.get: missing required 'id'",
    });
  });

  it("answers NotFound for a path or method outside the expose map — nothing dispatches", async () => {
    const client = await connect(buildApp({ services: { users: ["find"] } }));
    expect(await callTool(client, "call", { path: "users", method: "remove", args: { id: "u1" } })).toMatchObject({
      isError: true,
      body: { name: "NotFound", message: "No exposed method 'remove' on service 'users'" },
    });
    expect(await callTool(client, "call", { path: "notes", method: "find" })).toMatchObject({
      isError: true,
      body: { name: "NotFound" },
    });
  });

  it("requires path and method, and an object for args", async () => {
    const client = await connect(buildApp());
    expect((await callTool(client, "call", { path: "users" })).body).toMatchObject({
      message: "Invalid arguments for call: missing required 'method'",
    });
    expect((await callTool(client, "call", { path: "users", method: "find", args: [] })).body).toMatchObject({
      message: "Invalid arguments for call: 'args' must be object",
    });
  });
});

describe("agent capability scopes", () => {
  function buildScopedApp(): { app: MantleApplication; engine: AuthEngine } {
    const app = mantle();
    app.configure(auth({ secret: "test-secret" }));
    app.configure(mcp({ services: { users: true, notes: true }, transport: "stdio", mode: "layered" }));
    app.use("users", new RepositoryService<User>(new MemoryRepository<User>().seed(SEED)), { schema: USER_SCHEMA });
    app.use("notes", NOTES_SERVICE, { methods: ["find", "summarize"] });
    app.service("users").hooks({ before: { all: [authorizeAgent()] } });
    app.service("notes").hooks({ before: { all: [authorizeAgent()] } });
    return { app, engine: app.get<AuthEngine>("auth") };
  }

  async function agentSession(app: MantleApplication, accessToken: string): Promise<Client> {
    return connect(app, { headers: { authorization: `Bearer ${accessToken}` } });
  }

  it("never shows an agent a path or method outside its scope", async () => {
    const { app, engine } = buildScopedApp();
    const token = await engine.issueAgentToken({ users: ["find", "get"] }, "user-1");
    const client = await agentSession(app, token.accessToken);

    const listed = await callTool<{ services: LayeredServiceSummary[] }>(client, "list_services", {});
    expect(listed.body.services).toEqual([
      { path: "users", description: "People who can sign in.", methods: ["find", "get"] },
    ]);

    const described = await callTool<{ methods: LayeredMethodDescription[] }>(client, "describe_service", {
      path: "users",
    });
    expect(described.body.methods.map((method) => method.method)).toEqual(["find", "get"]);

    // An out-of-scope path is indistinguishable from an unknown one.
    expect(await callTool(client, "describe_service", { path: "notes" })).toMatchObject({
      isError: true,
      body: { name: "NotFound", message: "Unknown service 'notes'" },
    });
    expect(await callTool(client, "describe_service", { path: "users", methods: ["remove"] })).toMatchObject({
      isError: true,
      body: { name: "NotFound" },
    });
  });

  it("enforces through the hooks: an out-of-scope call gets authorizeAgent()'s Forbidden, as in tool mode", async () => {
    const { app, engine } = buildScopedApp();
    const token = await engine.issueAgentToken({ users: ["find"] }, "user-1");
    const client = await agentSession(app, token.accessToken);

    expect(await callTool(client, "call", { path: "users", method: "find" })).toMatchObject({ isError: false });
    expect(await callTool(client, "call", { path: "users", method: "remove", args: { id: "u1" } })).toMatchObject({
      isError: true,
      body: {
        name: "Forbidden",
        code: 403,
        message: `Agent '${token.id}' is not authorized to call 'remove' on 'users'`,
      },
    });
    expect(await app.service("users").get("u1")).toMatchObject({ id: "u1" });
  });

  it("shows the whole exposed surface to a non-agent session", async () => {
    const { app } = buildScopedApp();
    const listed = await callTool<{ services: LayeredServiceSummary[] }>(await connect(app), "list_services", {});
    expect(listed.body.services.map((service) => service.path)).toEqual(["users", "notes"]);
  });
});
