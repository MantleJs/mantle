# @mantlejs/mantle

The framework kernel for Mantle JS. Zero external dependencies. Defines all core interfaces, the application factory, and typed error classes used across every other package.

## Installation

```bash
npm install @mantlejs/mantle
```

## Quick start

```typescript
import { mantle } from "@mantlejs/mantle";

const app = mantle();

app.use("users", new UserService());

app.service("users").hooks({
  before: { create: [validateUser()] },
  after: { all: [sanitize()] },
});
```

## API

### `mantle(options?)`

Creates a `MantleApplication` instance.

```typescript
const app = mantle();
```

#### `app.use(path, service, options?)`

Registers a service at a path. `options.methods` restricts which of the six standard methods are exposed (defaults to all six).

```typescript
app.use("users", new UserService(), {
  methods: ["find", "get", "create", "patch", "remove"],
});
```

#### `app.service(path)`

Returns the `ServiceHandle` for a registered path. Throws `NotFound` if the path is not registered.

```typescript
const result = await app.service("users").find({ query: { role: "admin" } });
```

#### `app.configure(plugin)`

Applies a plugin (e.g. `express()`, `knex()`) to the application.

```typescript
app.configure(express()).configure(knex({ client: "pg", connection: DATABASE_URL }));
```

#### `app.batch(calls, params?, options?)`

Dispatches many service calls concurrently (`Promise.allSettled` semantics) and returns one
`BatchResult` per call, **in input order**. The HTTP transports expose this as `POST /batch`.

```typescript
const results = await app.batch([
  { service: "users", method: "get", id: 1 },
  { service: "messages", method: "find", params: { query: { $limit: 5 } } },
  { service: "messages", method: "create", data: { text: "Hello" } },
]);
// results[i] is { status: "success", result } or { status: "error", error: { name, message, code, … } }
```

- Every call runs the target service's **full hook pipeline** — batch is not a way to bypass
  authentication or validation. `params` (typically the outer HTTP request's `headers`, `user`,
  `provider`) is inherited by every call and merged with the call's own `params.query`.
- One call failing does not fail the batch, and there is no cross-call atomicity — a batch can
  span services backed by different databases. Use `withTransaction()` inside a single custom
  service method when you need same-repository atomicity.
- Batches larger than `options.maxSize` (default 25, `DEFAULT_MAX_BATCH_SIZE`) are rejected with
  `BadRequest` before any call executes. Malformed entries (missing `service`, a method outside
  the six standard ones) become per-call `BadRequest` error entries.

#### `app.set(key, value)` / `app.get(key)`

Typed key-value store used by plugins to share instances (e.g. the knex instance is stored under `"knex"`).

#### `app.teardown()`

Gracefully shuts down all registered resources. Call on process exit.

---

### `Service<T, D>`

The contract every service must satisfy. All methods are optional — only implement what you need and restrict the rest via `options.methods`.

```typescript
interface Service<T, D = Partial<T>> {
  find(params?: ServiceParams): Promise<T[] | Paginated<T>>;
  get(id: Id, params?: ServiceParams): Promise<T>;
  create(data: D, params?: ServiceParams): Promise<T>;
  update(id: Id, data: D, params?: ServiceParams): Promise<T>;
  patch(id: Id, data: D, params?: ServiceParams): Promise<T>;
  remove(id: Id, params?: ServiceParams): Promise<T>;
}
```

Custom methods beyond these six must be explicitly listed in `options.methods` when calling `app.use()`.

---

### `Repository<T, D>`

Interface for data access implementations (e.g. `KnexRepository`). Lives in the Infrastructure layer and is never imported by services directly.

```typescript
/** Optional write precondition: apply only if the record also matches `where`, atomically, else `PreconditionFailed`. */
interface WriteOptions {
  where?: Record<string, unknown>;
}

interface Repository<T, D = Partial<T>> {
  findAll(params?: QueryParams): Promise<T[]>;
  findById(id: Id): Promise<T | null>;
  save(data: D): Promise<T>;
  saveAll(data: D[]): Promise<T[]>;
  updateById(id: Id, data: D, options?: WriteOptions): Promise<T>;
  patchById(id: Id, data: D, options?: WriteOptions): Promise<T>;
  deleteById(id: Id, options?: WriteOptions): Promise<T>;
  count(params?: QueryParams): Promise<number>;
  findPage?(params?: QueryParams & { cursor?: string }): Promise<CursorPage<T>>; // optional cursor pagination
  describe?(): RepositoryCapabilities; // optional capability introspection
}

interface CursorPage<T> {
  data: T[];
  cursor?: string; // opaque adapter token — pass back as params.cursor for the next page; absent on the last page
}
```

`findPage()` is implemented by adapters whose backend is natively cursored (DynamoDB, Qdrant, Pinecone) —
`describe().pagination` reports `"cursor"` or `"both"` when it is available. It is stateless: the cursor
lives entirely in the returned page, so concurrent calls on one repository instance never interfere.

---

### Introspection — `describe()`

Machine-readable self-description at both layers, so tooling (OpenAPI generation, the transports'
opt-in `/_services` endpoint, AI agents) can discover capabilities instead of probing by trial and error.

#### `Repository.describe()` → `RepositoryCapabilities`

Every @mantlejs adapter implements the optional `describe()`; user repositories may omit it.

```typescript
interface RepositoryCapabilities {
  adapter: string; // package name, e.g. "@mantlejs/knex"
  operators: string[]; // exactly the $-operators the adapter's where translator accepts
  pagination: "offset" | "cursor" | "both";
  fullTextSearch: boolean;
  scanning?: (where: Record<string, unknown>) => boolean; // e.g. DynamoDB: true when the where clause forces a full Scan
}
```

#### `ServiceHandle.describe()` → `ServiceDescriptor`

```typescript
const descriptor = app.service("users").describe();

interface ServiceDescriptor {
  path: string;
  methods: string[];
  events: string[]; // standard created/updated/patched/removed filtered by methods, plus custom ServiceOptions.events
  schema?: unknown; // the stored ServiceOptions.schema (JSON Schema — a TypeBox schema works)
  capabilities?: RepositoryCapabilities; // present when the service exposes describe() — RepositoryService wires this through
  authRequired?: boolean; // true when a before.all hook carries an authStrategy marker, e.g. authenticate("jwt")
  idempotentMethods?: string[]; // methods a before hook's idempotentMethods marker protects, e.g. idempotency().before
}
```

The HTTP transports (`@mantlejs/express`, `@mantlejs/koa`, `@mantlejs/http`) can serve every
registered service's descriptor at `GET /_services` via their opt-in `introspection` option.

---

### `RepositoryService<T, D>`

A ready-made `Service<T>` over any `Repository<T>` — the framework-owned bridge from raw HTTP query strings to typed `QueryParams`. Use it when a service is a straight CRUD facade over a repository; add hooks for everything else.

```typescript
import { RepositoryService } from "@mantlejs/mantle";

app.use(
  "users",
  new RepositoryService(new UserRepository(app), {
    schema: userSchema, // any object with { properties: { field: { type } } } — a TypeBox schema works
    fields: ["name", "age", "active"], // optional whitelist of queryable fields
    paginate: { default: 25, max: 100 },
  }),
);
```

#### Query conventions

Reserved keys inside `query` (everything else becomes the repository `where` clause):

| Key       | Example            | Meaning                                       |
| --------- | ------------------ | --------------------------------------------- |
| `$limit`  | `?$limit=10`       | page size (capped at `paginate.max` when set) |
| `$skip`   | `?$skip=20`        | offset                                        |
| `$sort`   | `?$sort[name]=asc` | sort order — accepts `asc`/`desc`/`1`/`-1`    |
| `$select` | `?$select[]=name`  | field projection                              |

`GET /users?age[$gt]=21&$limit=10&$sort[name]=asc` becomes
`repository.findAll({ where: { age: { $gt: 21 } }, limit: 10, sort: { name: "asc" } })`.

#### Behavior guarantees

- **`find()` always returns `Paginated<T>`** — `{ total, limit, skip, data }`, with `total` from `repository.count({ where })`. No `T[] | Paginated<T>` branching for consumers.
- **Field whitelist** — with `options.fields`, a where/sort/select key outside the list throws `BadRequest` naming the field and the allowed set.
- **String coercion** — query values arrive as strings over HTTP. With `options.schema`, values are coerced to each field's declared type (`number`, `integer`, `boolean`), including inside operator objects, `$in`/`$nin` arrays, and `$or`/`$and` branches. **Without a schema, strings pass through unchanged** — `age[$gt]=21` then compares against the string `"21"`, so provide a schema for any non-string field you query.
- `update`/`patch`/`remove` propagate the repository's `NotFound` untouched; `get()` maps a `null` lookup to `NotFound`.

---

### `VectorRepositoryService<T, D>` and the `similar` convention

Services backed by a `VectorRepository<T>` expose vector search as a **custom method named `similar`**,
registered in `app.use()` so transports mount it (custom methods dispatch as `POST /<path>/similar` and run
the full hook pipeline). `VectorRepositoryService` is a `RepositoryService` with the method pre-wired to
`repository.findSimilar()`:

```typescript
import { VectorRepositoryService } from "@mantlejs/mantle";

app.use(
  "docs",
  new VectorRepositoryService(new DocRepository(app), {
    fields: ["category", "tags"], // whitelist applies to similar()'s where too
    topK: { default: 10, max: 100 }, // missing topK gets default; requests are capped at max
  }),
  {
    methods: ["find", "get", "create", "update", "patch", "remove", "similar"],
  },
);
```

```
POST /docs/similar
{ "vector": [0.12, -0.5, …], "topK": 5, "where": { "category": "tech" } }
```

Every result carries the adapter's native match metric as `_score` — whether higher or lower means "more
similar" is adapter-specific; see the adapter README. A missing/non-numeric `vector`, a non-positive
`topK`, or a `where` key outside `options.fields` throws `BadRequest` with a hint.

Writing your own service instead? Follow the same convention: register `similar(data, params)` as a custom
method and forward to `repository.findSimilar(data.vector, data.topK, { where: data.where })`.

---

### Hooks

Hooks are plain functions — no classes. They run in three phases: `before`, `after`, and `error`. The `all` key applies to every method in that phase.

```typescript
type HookFunction<T> = (context: HookContext<T>) => Promise<HookContext<T>> | HookContext<T>;
```

Register hooks via `app.service(path).hooks(config)`:

```typescript
app.service("users").hooks({
  before: {
    all: [authenticate("jwt")],
    create: [hashPassword()],
  },
  after: {
    all: [sanitizeUser()],
  },
  error: {
    all: [logError()],
  },
});
```

#### `HookContext<T>`

| Field      | Type                                    | Description                                                                                          |
| ---------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `app`      | `MantleApplication`                     | The application instance                                                                             |
| `service`  | `Partial<Service<T>>`                   | The service being called                                                                             |
| `path`     | `string`                                | Registered path, e.g. `"users"`                                                                      |
| `method`   | `string`                                | Method name, e.g. `"create"`                                                                         |
| `provider` | `string \| undefined`                   | The transport: `"rest"` (Express), `"koa"`, `"http"`, `"socket.io"`, `"mcp"`; `undefined` internally |
| `params`   | `ServiceParams`                         | Query, headers, user, etc.                                                                           |
| `data`     | `Partial<T> \| undefined`               | Request body (write methods)                                                                         |
| `id`       | `Id \| undefined`                       | Record identifier (get/update/patch/remove)                                                          |
| `result`   | `T \| T[] \| Paginated<T> \| undefined` | Set by the service or an `after` hook                                                                |
| `error`    | `Error \| undefined`                    | Set when an error occurs                                                                             |
| `http`     | `HttpResponseMeta \| undefined`         | Response `status` and `headers` for the HTTP transports — see below                                  |
| `event`    | `null \| undefined`                     | Set to `null` to suppress this call's `service:event` emission                                       |

Setting `context.result` in a `before` hook skips the service call entirely.

#### Response status and headers — `context.http`

Any hook can set `context.http = { status?, headers? }`. The HTTP transports (express, koa, http) apply it:

- `status` overrides the route's default (`200`, or `201` for `create`) on success. `204` and `304` send no body.
- `headers` are sent on success **and** on error — headers a before hook set (e.g. `RateLimit`) survive a
  later hook throwing (e.g. a `429`). An error's own `MantleError.headers` are merged over them.
- Only the outer call's `context.http` reaches the response: internal calls a hook makes don't affect it.
- socket.io and MCP ignore it.

```typescript
const cacheFor = (seconds: number): HookFunction => (context) => {
  context.http = { ...context.http, headers: { ...context.http?.headers, "Cache-Control": `max-age=${seconds}` } };
  return context;
};
```

#### Conditional requests — `conditional()`

ETags, `304 Not Modified`, and optimistic concurrency ([RFC 9110 §13](https://www.rfc-editor.org/rfc/rfc9110#section-13)):

```typescript
import { conditional } from "@mantlejs/mantle";

const etags = conditional({ versionField: "updatedAt" });
app.service("articles").hooks({
  before: { all: [etags.before] }, // If-Match on update/patch/remove
  after: { all: [etags.after] }, // register last: ETag on get/update/patch, 304 on If-None-Match
});
```

- **`get`** sends an `ETag`. A matching `If-None-Match` (weak comparison, `*`, or a list) gets `304` with no body.
- **`update`/`patch`/`remove`** with `If-Match`: the hook reads the record the way a `get` would and compares ETags
  (strong comparison, so a `W/` tag never matches). A stale one throws `PreconditionFailed` (412). A missing record is
  still `NotFound`. `requireIfMatch: true` rejects writes that don't send `If-Match`.
- **ETags are strong** (`"…"`), so `If-Match` can match them: the value of `versionField` when it's set and
  header-safe, otherwise a SHA-256 of the record's canonical JSON. `update`/`patch` responses carry the new ETag.
- **Atomicity.** With `versionField`, the hook passes `params.precondition = { where: { [versionField]: current } }`,
  and `RepositoryService` hands it to the repository as `WriteOptions`. Repositories that support it (memory, knex)
  apply the write only if the version still matches, in the same operation, so a change that lands between the check
  and the write makes it fail with 412 instead of being overwritten. Without `versionField`, or with an adapter that
  doesn't support `WriteOptions`, that window remains.
- **`versionField` must change on every write.** `updatedAt` does when the repository manages timestamps (two writes in
  the same millisecond share a value); an integer `version` needs your code to increment it.
- `find` isn't covered: a list ETag needs a cache strategy.

#### Suppressing the service event — `context.event`

A before or after hook can set `context.event = null` to stop this call from emitting `service:event` (and so
from broadcasting to realtime clients) — e.g. when a before hook short-circuits a `create` with a stored result.

#### Request ID and client IP — `params.requestId`, `params.ip`

The HTTP transports set `params.requestId` (from a valid `X-Request-Id`, else a generated UUID, echoed in the
response) and `params.ip` (the client address; `X-Forwarded-For` is honored only with the transport's
`trustProxy` option). The request ID is also bound into the request context (`getContext().requestId`). The
shared logic lives in `resolveRequestId()` and `resolveClientIp()`, exported for custom transports.

#### Trace context — `params.traceparent`, `params.tracestate`

The HTTP transports also read the [W3C Trace Context](https://www.w3.org/TR/trace-context/) headers. A valid
`traceparent` lands on `params.traceparent` (re-serialized as version `00`), with `tracestate` beside it; both are
bound into the request context, so internal calls made from hooks inherit them. Malformed values — bad hex, an
all-zero ID, version `ff`, more than 32 `tracestate` members — are dropped, never rejected: the request just starts a
new trace. `parseTraceparent()`, `parseTracestate()`, and `resolveTraceHeaders()` are exported for custom transports.

#### Health checks — `health()`

```typescript
import { health } from "@mantlejs/mantle";

app.configure(express()).configure(health({ checks: { db: () => notes.ping() } }));
```

- `GET /health/live` → `200 { "status": "pass" }` whenever the process can answer. It runs no checks, so point
  liveness probes here: a database outage then doesn't get every instance restarted.
- `GET /health/ready` → `200` when every check passes, else `503`, with each check's result:
  `{ "status": "fail", "checks": { "db": { "status": "fail", "durationMs": 1000, "error": "timeout" } } }`. Point
  readiness or startup probes here.

Checks run in parallel, each bounded by `timeoutMs` (default `1000`). A failed check reports only `"error"` or
`"timeout"`, because driver messages can carry hostnames; the full error goes to the app's logger. The `knex`,
`mongodb`, `dynamodb`, and `supabase` repositories implement the optional `Repository.ping()`, and any function that
throws on failure works as a check. Options: `checks`, `timeoutMs`, and `path` (default `"/health"`).

The endpoints are raw routes on `"http:router"`, not a service, so probes never run hooks, authentication, or rate
limits. Configure `health()` after the transport and before `app.use()`, so a service registered at `health` can't
shadow it.

#### Instrumentation — `addInstrumentation()`

`addInstrumentation(app, instrumentation)` observes every service call on the app — the seam
[`@mantlejs/otel`](../otel/README.md) uses, since per-service `hooks()` can't wrap a whole call. `start(context)` runs
before the first hook and returns an object with `run(fn)` (wraps the whole pipeline, e.g. with a span active),
an optional `hook(phase, hook, error?)` after each hook, and `end(context, error?)` once the call settles — or
`undefined` to skip the call. With nothing registered, the pipeline runs as before.

---

### Error classes

Always throw a typed error — never a plain `new Error()`.

| Class              | HTTP status | `className`          |
| ------------------ | ----------- | -------------------- |
| `BadRequest`       | 400         | `bad-request`        |
| `NotAuthenticated` | 401         | `not-authenticated`  |
| `Forbidden`        | 403         | `forbidden`          |
| `NotFound`         | 404         | `not-found`          |
| `MethodNotAllowed` | 405         | `method-not-allowed` |
| `Conflict`         | 409         | `conflict`           |
| `PreconditionFailed` | 412       | `precondition-failed` |
| `Unprocessable`    | 422         | `unprocessable`      |
| `TooManyRequests`  | 429         | `too-many-requests`  |
| `GeneralError`     | 500         | `general-error`      |
| `NotImplemented`   | 501         | `not-implemented`    |
| `Unavailable`      | 503         | `unavailable`        |

All errors accept `(message?, data?, errors?, hint?)` and serialize via `.toJSON()`.

The HTTP transports serialize errors in one of two formats, chosen with their `errors` option: `"problem+json"`
(default — [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) Problem Details, whose `type` links to the class's page
at [mantlejs.com/errors](https://mantlejs.com/errors/)) or `"mantle"` (`toJSON()`). The mapping is
`toProblemDetails()` / `errorResponse()`, exported for custom transports.

An error can also carry response headers for the HTTP transports in `headers` — never serialized into the body:

```typescript
throw Object.assign(new TooManyRequests("Slow down"), { headers: { "Retry-After": "30" } });
```

```typescript
throw new Conflict("Email already exists", { field: "email" });
```

The optional `hint` is actionable guidance for the caller — what to change so the request succeeds. It is included in `toJSON()`, so HTTP error responses carry it to clients (human or agent):

```typescript
throw new BadRequest(
  "Operator $regex is not supported by knex",
  undefined,
  undefined,
  "Rewrite the where clause using only the supported operators, or filter in application code.",
);
```

---

### `Paginated<T>`

```typescript
interface Paginated<T> {
  total: number;
  limit: number;
  skip: number;
  data: T[];
}
```

Return this from `find()` when the caller requests a page.

---

### `QueryParams`

Used by `Repository` methods to filter, sort, and paginate queries.

```typescript
interface QueryParams {
  where?: Record<string, unknown>;
  limit?: number;
  skip?: number;
  sort?: Record<string, "asc" | "desc">;
  select?: string[];
}
```

## Development

```bash
npx nx build mantle    # compile
npx nx test mantle     # run tests
npx nx lint mantle     # lint
```

## Publishing

Build before publishing:

```bash
npx nx build mantle
```

First publish (scoped packages require `--access public`):

```bash
cd packages/mantle
npm publish --access public
```

Subsequent releases — bump `version` in `packages/mantle/package.json`, then:

```bash
cd packages/mantle
npm publish
```

### Testing locally with Verdaccio

The workspace includes a local registry to smoke-test a publish before pushing to npm:

```bash
# Terminal 1 — start the local registry
npx nx run @mantle/source:local-registry

# Terminal 2 — publish to it
cd packages/mantle
npm publish --registry http://localhost:4873

# Install from it in another project
npm install @mantlejs/mantle --registry http://localhost:4873
```
