import type { HookContext, MantleApplication } from "@mantlejs/mantle";
import { BadRequest, RepositoryService, mantle } from "@mantlejs/mantle";
import { MemoryRepository } from "@mantlejs/memory";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import type { LayeredMethodDescription } from "./layered.js";
import type { McpServerFactory } from "./mcp.js";
import { mcp } from "./mcp.js";
import { combineAnnotations } from "./tools.js";
import type { McpOptions, McpToolAnnotations } from "./types.js";

/** PRD spec 9: MCP tool annotations on every generated tool (tool mode, layered describe_service). */

const NOTES_SERVICE = {
  find: async () => [],
  summarize: async () => ({}),
};

function buildApp(options: Partial<McpOptions> = {}, configure?: (app: MantleApplication) => void): MantleApplication {
  const app = mantle();
  app.configure(mcp({ services: { users: true, notes: true }, transport: "stdio", ...options }));
  app.use("users", new RepositoryService(new MemoryRepository()), {});
  app.use("notes", NOTES_SERVICE, { methods: ["find", "summarize"] });
  configure?.(app);
  return app;
}

async function connect(app: MantleApplication): Promise<Client> {
  const server = app.get<McpServerFactory>("mcp:server")();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "spec-client", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

/** `tools/list` annotations by tool name. */
async function listAnnotations(app: MantleApplication): Promise<Record<string, McpToolAnnotations | undefined>> {
  const { tools } = await (await connect(app)).listTools();
  return Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations as McpToolAnnotations | undefined]));
}

/** A before hook marked the way `@mantlejs/idempotency`'s `idempotency().before` marks itself. */
const idempotencyGuard = Object.assign(async (ctx: HookContext) => ctx, { idempotentMethods: ["create", "patch"] });

describe("default annotations (table-driven)", () => {
  it.each([
    ["users_find", "Find users", true, false, true],
    ["users_get", "Get users", true, false, true],
    ["users_create", "Create users", false, false, false],
    ["users_update", "Update users", false, true, true],
    ["users_patch", "Patch users", false, true, false],
    ["users_remove", "Remove users", false, true, true],
    ["notes_summarize", "notes: summarize", false, true, false],
  ])("%s → title %j, readOnly %s, destructive %s, idempotent %s", async (tool, title, readOnly, destructive, idem) => {
    const annotations = await listAnnotations(buildApp());
    expect(annotations[tool]).toEqual({
      title,
      readOnlyHint: readOnly,
      destructiveHint: destructive,
      idempotentHint: idem,
      openWorldHint: false,
    });
  });

  it("marks create (and patch) idempotent when an idempotency guard protects them", async () => {
    const annotations = await listAnnotations(
      buildApp({}, (app) => app.service("users").hooks({ before: { all: [idempotencyGuard] } })),
    );
    expect(annotations["users_create"]?.idempotentHint).toBe(true);
    expect(annotations["users_patch"]?.idempotentHint).toBe(true);
    expect(annotations["notes_find"]?.idempotentHint).toBe(true);
    expect(annotations["notes_summarize"]?.idempotentHint).toBe(false);
  });
});

describe("annotation overrides", () => {
  it("merges per-method overrides over the defaults, by service path then method", async () => {
    const annotations = await listAnnotations(
      buildApp({
        annotations: {
          "/users": { remove: { destructiveHint: false, title: "Archive a user" } },
          notes: { summarize: { readOnlyHint: true, idempotentHint: true } },
        },
      }),
    );
    expect(annotations["users_remove"]).toEqual({
      title: "Archive a user",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(annotations["notes_summarize"]).toMatchObject({ readOnlyHint: true, idempotentHint: true });
    expect(annotations["users_find"]).toMatchObject({ title: "Find users" }); // untouched
  });

  it("rejects an override for a path or method outside the expose map when the server is built", () => {
    const unknownPath = buildApp({ annotations: { ghosts: { find: { readOnlyHint: true } } } });
    expect(() => unknownPath.get<McpServerFactory>("mcp:server")()).toThrow(BadRequest);
    expect(() => unknownPath.get<McpServerFactory>("mcp:server")()).toThrow(/ghosts/);

    const unexposed = buildApp({
      services: { users: ["find"], notes: true },
      annotations: { users: { remove: { destructiveHint: false } } },
    });
    expect(() => unexposed.get<McpServerFactory>("mcp:server")()).toThrow(/'remove' on service 'users'/);
  });

  it("rejects a malformed annotations option at configure time", () => {
    expect(() =>
      mcp({ services: { users: true }, transport: "stdio", annotations: [] as unknown as McpOptions["annotations"] }),
    ).toThrow(BadRequest);
    expect(() =>
      mcp({
        services: { users: true },
        transport: "stdio",
        annotations: { users: true } as unknown as McpOptions["annotations"],
      }),
    ).toThrow(BadRequest);
  });

  it("lists an app-authored tool's annotations as given, and none when omitted", async () => {
    const handler = async () => "ok";
    const annotations = await listAnnotations(
      buildApp({
        tools: [
          {
            name: "audit_report",
            description: "r",
            inputSchema: { type: "object" },
            handler,
            annotations: { readOnlyHint: true },
          },
          { name: "plain", description: "p", inputSchema: { type: "object" }, handler },
        ],
      }),
    );
    expect(annotations["audit_report"]).toEqual({ readOnlyHint: true });
    expect(annotations["plain"]).toBeUndefined();
  });
});

describe("layered mode", () => {
  it("describe_service returns the same annotations tool mode lists, overrides included", async () => {
    const options = { annotations: { users: { remove: { destructiveHint: false } } } };
    const eager = await listAnnotations(buildApp(options));
    const client = await connect(buildApp({ ...options, mode: "layered" }));

    const result = await client.callTool({ name: "describe_service", arguments: { path: "users" } });
    const [first] = result.content as Array<{ text: string }>;
    const { methods } = JSON.parse(first?.text ?? "{}") as { methods: LayeredMethodDescription[] };
    expect(methods).toHaveLength(6);
    for (const method of methods) {
      expect(method.annotations).toEqual(eager[`users_${method.method}`]);
    }
  });

  it("annotates list_services/describe_service as read-only, and call with the riskiest exposed method's hints", async () => {
    const readOnly = await listAnnotations(buildApp({ mode: "layered", services: { users: ["find", "get"] } }));
    expect(readOnly["list_services"]).toMatchObject({ readOnlyHint: true, idempotentHint: true });
    expect(readOnly["describe_service"]).toMatchObject({ readOnlyHint: true, idempotentHint: true });
    expect(readOnly["call"]).toEqual({
      title: "Call a service method",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });

    const writable = await listAnnotations(buildApp({ mode: "layered" }));
    expect(writable["call"]).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false });
  });
});

describe("combineAnnotations()", () => {
  it("is read-only/idempotent only when every input is, destructive/open-world when any is", () => {
    const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
    const create = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
    expect(combineAnnotations([read, read])).toEqual(read);
    expect(combineAnnotations([read, create])).toEqual(create);
    expect(combineAnnotations([read, { ...create, destructiveHint: true }])).toMatchObject({ destructiveHint: true });
    // Missing hints take the MCP spec's defaults: not read-only, destructive, not idempotent, open-world.
    expect(combineAnnotations([read, {}])).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
  });
});
