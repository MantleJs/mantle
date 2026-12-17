# @mantlejs/mcp

Expose Mantle services as [Model Context Protocol](https://modelcontextprotocol.io) tools — an AI agent gets one tool per exposed service method, with input schemas derived from your TypeBox schemas and query capabilities, and every call runs the service's **full hook pipeline**. There is no bypass: authentication, validation, and events apply to agents exactly as they do to REST callers.

## Installation

```bash
npm install @mantlejs/mcp
```

`@mantlejs/mantle` is a peer dependency. For `transport: "http"`, an HTTP transport (`@mantlejs/express`, `@mantlejs/koa`, or `@mantlejs/http`) must be configured first.

---

## Concepts

### Deny-by-default expose map

Nothing is exposed unless you say so. `services` is required and maps a service path to the methods that become tools:

```typescript
mcp({
  transport: "http",
  services: {
    articles: true, // every method registered in app.use()
    users: ["find", "get"], // read-only over MCP
  },
});
```

- `true` exposes all of the service's registered methods — never more than `app.use()` registered.
- An unknown path or method fails the boot (`listen()` / `startMcp()`) with a `BadRequest` naming it.
- `services: "*"` exposes every service registered **after** `mcp()` — a deliberate, greppable escape hatch for prototyping.
- With `events: true`, only expose-map services get an event resource; hidden services never leak.

### One tool per method

Tools are generated from `ServiceHandle.describe()` and named `{path}_{method}` (`users_find`, `blog_posts_create`, custom methods included):

- **`find`** takes a structured `query` (`where` / `limit` / `skip` / `sort` / `select`). The `where` operator set is constrained to the adapter's `describe().capabilities.operators` — an agent is never offered `$ilike` against an adapter that rejects it.
- **`create`/`update`/`patch`** take `data` typed by the schema attached in `app.use()` (`patch` gets the all-optional variant); services without a schema still get tools with a generic object schema.
- **`get`/`remove`** take `id`; `update`/`remove` descriptions carry destructive-operation notes.
- **Arguments are checked before dispatch** against the tool's input schema at the top level: required keys present, no unknown keys, each key's JSON type. A malformed call gets a `BadRequest` such as `Invalid arguments for users.get: missing required 'id'`, with the accepted keys in `hint`. The record's own fields are the service's job: its schema-validation hooks run for every caller.

### Tool annotations

Every generated tool carries MCP [tool annotations](https://modelcontextprotocol.io/specification/2025-11-25/server/tools#tool-annotations), hints a client uses to decide, e.g., whether to ask the user before a call:

| Method        | `readOnlyHint` | `destructiveHint` | `idempotentHint`                                    |
| ------------- | -------------- | ----------------- | --------------------------------------------------- |
| `find`, `get` | true           | false             | true                                                |
| `create`      | false          | false             | false (true under an idempotency guard)             |
| `update`      | false          | true              | true                                                |
| `patch`       | false          | true              | false (true under an idempotency guard)             |
| `remove`      | false          | true              | true                                                |
| custom        | false          | true              | false (conservative: may write, not safe to repeat) |

Plus a `title` (`Find articles`, `blog-posts: publish` for custom methods) and `openWorldHint: false`, since a Mantle service is a closed domain. A method is under an idempotency guard when `describe().idempotentMethods` lists it, which [`@mantlejs/idempotency`](../idempotency/README.md)'s `idempotency().before` arranges: a retry with the same key replays the first result. Override per method, by path then method:

```typescript
mcp({
  transport: "http",
  services: { articles: true },
  annotations: { articles: { remove: { destructiveHint: false, title: "Archive an article" } } }, // soft delete
});
```

Overrides merge over the defaults; naming a path or method the expose map doesn't expose fails the boot. Layered mode's `describe_service` returns the same annotations per method, and code mode renders them as JSDoc tags. Tools that reach several methods (layered `call`, code mode's `execute`) take the riskiest method's hints (`combineAnnotations()`): read-only only if every exposed method is. App-authored tools list `annotations` as given. Annotations are hints only: the hook pipeline still decides every call.

### Idempotency keys

An agent retrying a call after a timeout shouldn't create a second record. Register [`@mantlejs/idempotency`](../idempotency/README.md)'s `idempotency()` hooks on the service, and the agent sends a key in the `tools/call` request's `_meta`:

```json
{
  "method": "tools/call",
  "params": {
    "name": "payments_create",
    "arguments": { "data": { "amount": 42 } },
    "_meta": { "com.mantlejs/idempotencyKey": "6f1c…" }
  }
}
```

- Generated tools and layered `call` copy the key into `params.idempotencyKey`, where the guard reserves it: a retry with the same key replays the first result instead of running twice, and the same key with a different request is `Unprocessable` (422). The prefix is reverse-DNS, as the MCP spec asks of `_meta` keys (`IDEMPOTENCY_KEY_META`).
- Guarded methods' descriptions (tool mode and `describe_service`) tell the agent to send a key and reuse it on retry (`IDEMPOTENCY_KEY_NOTE`), and their `idempotentHint` is true (see [Tool annotations](#tool-annotations)). With `idempotency({ required: true })`, a keyless MCP call gets a `BadRequest` whose hint names the `_meta` key.
- A non-string key is a `BadRequest` tool error; nothing dispatches.
- App-authored tools don't get the key: they can make several service calls, and one key across different requests would be rejected. Code mode takes a key per call instead: `mantle.payments.create(data, { idempotencyKey })` (see [`@mantlejs/mcp-code`](../mcp-code/README.md)).

### Hook-pipeline dispatch

Every tool call goes through `service.dispatch()` — the same entry point the HTTP transports use — with `params.provider = "mcp"`. Hooks can therefore apply agent-specific policy:

```typescript
app.service("articles").hooks({
  before: {
    remove: [
      (ctx) => {
        if (ctx.params.provider === "mcp") throw new Forbidden("Agents may not delete articles");
        return ctx;
      },
    ],
  },
});
```

Errors come back as MCP **tool errors** carrying `MantleError.toJSON()` — name, message, code, `data`, and `hint` — so an agent can read what went wrong and adjust.

### Result limits

`find` results are clamped: `limit = min(requested ?? defaultLimit, maxLimit)` (defaults 25 / 100, configurable via `query`). The clamp is advertised in the generated schema (`maximum`, default in the description), and a truncated page carries a note telling the agent to page with `skip`/`limit` and trim fields with `select`.

### Authentication

- **HTTP:** a `Bearer` token on the request is verified with the configured auth engine (`@mantlejs/auth`); the resolved user lands on `params.user` for every call in the session, and the `authorization` header is passed through so `authenticate("jwt")` hooks work unchanged. No/invalid token → the session is anonymous and each service's own auth hooks reject. The MCP layer makes no auth decisions of its own.
- **stdio:** carries no HTTP request — pass `startMcp(app, { params: { headers: { authorization: "Bearer …" } } })` to authenticate the session, otherwise it is anonymous.

---

## Quick start

### HTTP

```typescript
import { mantle, RepositoryService } from "@mantlejs/mantle";
import { express } from "@mantlejs/express";
import { mcp } from "@mantlejs/mcp";

const app = mantle()
  .configure(express())
  .configure(
    mcp({
      transport: "http", // mounts POST /mcp (path configurable)
      services: { users: ["find", "get"], articles: true },
      events: true, // mantle://events/{path} resources
    }),
  );

app.use("users", new RepositoryService(new UserRepository(app)), { schema: userSchema });
app.listen(3030);
```

Point an MCP client at `http://localhost:3030/mcp` (streamable HTTP, JSON responses; SSE streaming is not supported — poll event resources instead).

### stdio

```typescript
// mcp.ts — separate entry point: build the app, don't listen()
import { startMcp } from "@mantlejs/mcp";
import { buildApp } from "./app.js";

const app = buildApp(); // configure(mcp({ transport: "stdio", services: { … } }))
await startMcp(app);
```

### Custom (composite) tools

Task-level tools beyond CRUD — chain service calls with the session's identity; every inner `dispatch` runs the target's hook pipeline:

```typescript
mcp({
  transport: "http",
  services: { articles: ["find", "get"] },
  tools: [
    {
      name: "publish_article",
      description: "Publish an article and record the activity.",
      inputSchema: { type: "object", required: ["articleId"], properties: { articleId: { type: "string" } } },
      handler: async (args, { app, params }) => {
        const { articleId } = args as { articleId: string };
        const article = await app.service("articles").dispatch("patch", { status: "published" }, articleId, params);
        await app.service("activity").dispatch("create", { type: "published", articleId }, undefined, params);
        return article;
      },
    },
  ],
});
```

A custom tool name colliding with a generated tool fails the boot. Pass `annotations` (e.g. `{ readOnlyHint: true }`) to list [tool annotations](#tool-annotations) for it; none are listed otherwise.

### Custom resources

Read-only reference content an agent should load as context rather than query as a tool — schema docs, enum values, usage guides. `read` receives the same session context as tools, so inner `dispatch()` calls run the full hook pipeline:

```typescript
mcp({
  transport: "http",
  services: { users: ["find"] },
  resources: [
    {
      uri: "mantle://docs/usage",
      name: "API usage guide",
      mimeType: "text/markdown",
      read: async () => readFile("docs/agent-guide.md", "utf8"),
    },
  ],
});
```

The `mantle://events/` namespace is reserved for event resources; duplicate or reserved URIs fail at configure time. Custom resources have no update signal — subscribing is an accepted no-op (event resources keep live notifications on stdio).

### Prompts

Prompt templates that MCP clients surface as user-invokable commands (e.g. slash commands). `get` may return a plain string (shorthand for a single user message) or the full `{ description?, messages }` shape, and receives the session context:

```typescript
mcp({
  transport: "http",
  services: { articles: ["find"] },
  prompts: [
    {
      name: "triage_articles",
      description: "Review articles awaiting moderation.",
      arguments: [{ name: "focus", required: false }],
      get: async (args, { app, params }) => {
        const page = await app.service("articles").dispatch("find", undefined, undefined, {
          ...params,
          query: { status: "pending", $limit: 10 },
        });
        return `Review these pending articles${args["focus"] ? ` (focus: ${args["focus"]})` : ""}: ${JSON.stringify(page)}`;
      },
    },
  ],
});
```

The `prompts` capability is only declared when at least one prompt is defined; duplicate names fail at configure time.

### Layered mode

With many services, one tool per method makes `tools/list` big, and an agent pays for every schema before its first call. `mode: "layered"` lists three tools instead, and the agent loads a service's schemas only when it needs them:

| Tool               | Input                       | Returns                                                                                                                                                                 |
| ------------------ | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_services`    | `{ query?: string }`        | `{ services: [{ path, description, methods }] }`. `query` keeps services whose path, description, or methods match every keyword.                                       |
| `describe_service` | `{ path, methods?: [...] }` | `{ path, methods: [{ method, description, inputSchema, outputSchema? }] }`: the schemas tool mode lists for those tools (descriptions name sibling methods, not tools). |
| `call`             | `{ path, method, args? }`   | The method's result. `args` is what the method's own tool takes (`{ query }`, `{ id }`, `{ data }`, `{ id, data }`).                                                    |

```typescript
mcp({
  transport: "http",
  mode: "layered",
  services: { articles: ["find", "get", "create", "update"], comments: ["find", "get"] },
});
```

- **Same metadata, runner, and hooks as tool mode.** `describe_service` is built from `describeServiceMethod()`, and `call` runs `createServiceMethodRunner()` after the same argument check, so a call is accepted or rejected exactly as the method's own tool would be, with the same error. Calls carry `params.mcp = { mode: "layered" }`. Specs assert identical decisions across REST, tool mode, layered mode, and code mode.
- **An agent is never shown what it can't call.** With an agent token (`@mantlejs/auth`'s `issueAgentToken()`), `list_services` and `describe_service` hide the methods outside its scope, and services left with none. An out-of-scope path answers `NotFound`, like an unknown one. This is display only: `call` on an exposed but out-of-scope method still dispatches, and `authorizeAgent()` denies it with the `Forbidden` tool mode returns. A path or method outside the expose map answers `NotFound` and never dispatches.
- **Stateless.** Every answer comes from the request's own params, so it works over the single-shot HTTP endpoint with no session.
- A service's one-line description is its schema's `description` (or `title`), falling back to `The {path} service.`
- App-authored tools may not be named `list_services`, `describe_service`, or `call` in this mode. `codeMode` is ignored.

**Context size.** For the [knowledge-base example](../../examples/knowledge-base/README.md)'s expose map (4 services, 9 methods), `tools/list` is **8,771 bytes** in tool mode and **1,661 bytes** in layered mode, about 81% smaller (`examples/knowledge-base/api/src/app.spec.ts` checks it stays under half). Layered `tools/list` stays the same size however many services you expose; each `describe_service` answer costs about what those methods' tools would have.

### Code mode

Instead of one tool per method, a server can give the agent a typed API it writes a short script against. Many service calls then run in one round trip, and intermediate results stay out of the model's context. The sandbox lives in a separate package, **[`@mantlejs/mcp-code`](../mcp-code/README.md)** (experimental), which plugs in through the `codeMode` option — `mcp({ …, codeMode: codeMode() })`. `@mantlejs/mcp` itself has no sandbox dependency.

| `mode`      | Tools listed                                                                                                  |
| ----------- | ------------------------------------------------------------------------------------------------------------- |
| `"tools"`   | One generated tool per exposed method. The default when no `codeMode` provider is set, and today's behavior.  |
| `"layered"` | `list_services`, `describe_service`, `call` — see [Layered mode](#layered-mode). Ignores `codeMode`.          |
| `"code"`    | The provider's tools only; the generated per-method tools are suppressed. The default when `codeMode` is set. |
| `"both"`    | Generated tools plus the provider's tools.                                                                    |

App-authored `tools`, `resources`, `prompts`, and event resources are registered in every mode. `mode: "code"` or `"both"` without a provider fails at configure time with a `BadRequest`.

A provider implements `McpCodeModeProvider`. Its `build()` runs once, when the expose map is resolved (at `listen()` for HTTP, at `startMcp()` for stdio):

```typescript
interface McpCodeModeProvider {
  build(input: McpCodeModeInput): McpCodeModeSurface;
}

interface McpCodeModeInput {
  app: MantleApplication;
  services: McpExposedService[]; // resolved expose map: { path, methods, descriptor }, never "*"
  query: { defaultLimit: number; maxLimit: number }; // effective find() guardrails
}

interface McpCodeModeSurface {
  tools: McpToolDefinition[];
  resources?: McpResourceDefinition[];
}
```

- **Same rules as app-authored tools and resources.** A provider tool whose name collides with any registered tool fails the boot, and so does a provider resource URI that duplicates another or uses `mantle://events/`. In `"code"` mode the generated tools aren't registered, so their names are free.
- **Same metadata and dispatch as tool mode.** `describeServiceMethod(descriptor, method, query)` and `buildQuerySchema(operators, limits)` are exported — the exact helpers the generated tools are built from, so a provider's typed API cannot drift from the tool schemas. `createServiceMethodRunner(app, descriptor, method, query)` is the runner every generated tool executes (find-limit clamp, structured-query translation, id checks); a provider dispatching through it behaves exactly like tool mode. `validateToolArgs(inputSchema, args, label)` is the argument check tool mode and layered `call` run first. `describeServiceMethod()` also returns the method's `annotations` (pass `McpExposedService.annotations?.[method]` as its fourth argument so overrides apply), and `combineAnnotations()` gives a multi-method tool its hints.
- **Per-session behavior lives in the handlers.** The surface is built once and shared by every session. Tool handlers and resource `read` functions receive the session's `McpToolContext.params` on every call, which is where a provider narrows what a given agent sees. `resolveAgentScope(app, params)` returns the session's agent-token scope (or `undefined`), the same rule layered mode narrows by. Enforcement still happens in the hook pipeline, because every inner `dispatch()` runs the target service's hooks.

---

## API

### `mcp(options: McpOptions): MantlePlugin`

| Option        | Type                                                 | Default                                  | Description                                                                      |
| ------------- | ---------------------------------------------------- | ---------------------------------------- | -------------------------------------------------------------------------------- |
| `services`    | `Record<string, string[] \| true> \| "*"`            | — (required)                             | Deny-by-default expose map.                                                      |
| `transport`   | `"stdio" \| "http"`                                  | — (required)                             | `"http"` mounts on the app's transport; `"stdio"` pairs with `startMcp()`.       |
| `path`        | `string`                                             | `"/mcp"`                                 | HTTP mount path.                                                                 |
| `serverInfo`  | `{ name?, version? }`                                | `{ name: "mantle", version: "0.0.0" }`   | Identity reported during MCP initialization.                                     |
| `events`      | `boolean`                                            | `false`                                  | Event resources (`mantle://events/{path}`, last 50 events) for exposed services. |
| `tools`       | `McpToolDefinition[]`                                | `[]`                                     | App-authored composite tools.                                                    |
| `resources`   | `McpResourceDefinition[]`                            | `[]`                                     | App-authored read-only resources.                                                |
| `prompts`     | `McpPromptDefinition[]`                              | `[]`                                     | App-authored prompt templates.                                                   |
| `annotations` | `Record<string, Record<string, McpToolAnnotations>>` | `{}`                                     | Per-method [tool annotation](#tool-annotations) overrides, by path then method.  |
| `query`       | `{ defaultLimit?, maxLimit? }`                       | `{ defaultLimit: 25, maxLimit: 100 }`    | `find` result guardrails.                                                        |
| `mode`        | `"tools" \| "layered" \| "code" \| "both"`           | `"code"` with `codeMode`, else `"tools"` | Tool surface — see [Layered mode](#layered-mode) and [Code mode](#code-mode).    |
| `codeMode`    | `McpCodeModeProvider`                                | —                                        | Code-mode provider (e.g. from `@mantlejs/mcp-code`).                             |

### `startMcp(app, options?): Promise<Server>`

Connects the configured server to stdio. `options.params` merges extra `ServiceParams` (e.g. an `authorization` header) into every call of the session.

There is deliberately **no batch tool** — agents issue parallel tool calls natively, and composite needs are served by `tools`.

## Configure order

`mcp()` reads the `"http:router"` contract and (for `"*"`) tracks registrations, so configure it **after** the HTTP transport and **before** registering services.
