# CLAUDE.md — Mantle JS

This file provides context for Claude Code to assist development on Mantle JS.
Read it fully before generating any code, adding packages, or modifying architecture.

---

## What is Mantle JS?

Mantle JS is a full-stack, tech-agnostic JavaScript/TypeScript framework for building
real-time applications and scalable web APIs. It follows Clean Architecture / Onion
Architecture principles, separating the service layer from data access logic.

The key differentiator from FeathersJS: in FeathersJS, a service couples business
logic directly with data access. In Mantle, `Service<T>` is a contract only —
data access lives in `Repository<T>` implementations in the Infrastructure layer.

**Name origin:** The Domain is the core and the Application Layer around it is the
geological "mantle", beneath the UI crust. The database is not the core: the core
defines `Repository<T>` interfaces, and Infrastructure (the outer layer) implements them.

---

## Architecture

### Layer Model

```
CRUST (UI)            React, Vue, Angular, iOS, Android
Transport Layer       Express adapter — routes HTTP to services
Application Layer     Service<T> contracts, hook pipeline   <- THE MANTLE
Domain Layer (Core)   Entities, Repository<T> interfaces
Infrastructure        KnexRepository — implements Domain interfaces (outer layer)
```

### Dependency Rule (non-negotiable)

- Dependencies always point inward
- Infrastructure implements interfaces defined by Domain — never the reverse
- Nothing in Domain or Application layers knows about HTTP or databases
- Phase 1: Application and Domain layers are co-located — full separation is opt-in

---

## Monorepo Structure

```
mantle/
├── packages/
│   ├── mantle/          @mantlejs/mantle       Framework kernel, zero external deps
│   ├── express/         @mantlejs/express      Express HTTP transport adapter
│   ├── koa/             @mantlejs/koa          Koa HTTP transport adapter
│   ├── http/            @mantlejs/http         Zero-dependency HTTP transport adapter (Node + Fetch API)
│   ├── knex/            @mantlejs/knex         SQL adapter via Knex.js (pg, mysql2, sqlite3…)
│   ├── dynamodb/        @mantlejs/dynamodb     Amazon DynamoDB adapter
│   ├── supabase/        @mantlejs/supabase     Supabase adapter (Postgres + Realtime)
│   ├── pinecone/        @mantlejs/pinecone     Pinecone vector database adapter
│   ├── qdrant/          @mantlejs/qdrant       Qdrant vector database adapter
│   ├── neo4j/           @mantlejs/neo4j        Neo4j graph database adapter
│   ├── mongodb/         @mantlejs/mongodb      MongoDB adapter (official driver) + Atlas Vector Search
│   ├── auth/            @mantlejs/auth         JWT engine + strategy runner
│   ├── auth-local/      @mantlejs/auth-local   Local email+password strategy (Argon2id)
│   ├── auth-oauth/      @mantlejs/auth-oauth   Shared OAuth 2.0 base (state, PKCE, find-or-create)
│   ├── auth-google/     @mantlejs/auth-google  Google Sign-In strategy (PKCE, no Passport.js)
│   ├── auth-github/     @mantlejs/auth-github  GitHub Sign-In strategy (no Passport.js)
│   ├── auth-facebook/   @mantlejs/auth-facebook Facebook Sign-In strategy (no Passport.js)
│   ├── auth-apple/      @mantlejs/auth-apple   Sign in with Apple strategy (form_post, no Passport.js)
│   ├── auth-microsoft/  @mantlejs/auth-microsoft Microsoft Sign-In strategy (Entra ID, PKCE, no Passport.js)
│   ├── auth-linkedin/   @mantlejs/auth-linkedin Sign In with LinkedIn strategy (OpenID Connect, no Passport.js)
│   ├── auth-twitter/    @mantlejs/auth-twitter Sign in with X (Twitter) strategy (PKCE, no Passport.js)
│   ├── auth-redis/      @mantlejs/auth-redis   Redis-backed refresh-token + OAuth-state stores
│   ├── storage/         @mantlejs/storage      File upload/download via busboy, local disk storage
│   ├── storage-s3/      @mantlejs/storage-s3   AWS S3 storage adapter for @mantlejs/storage
│   ├── storage-gcs/     @mantlejs/storage-gcs  Google Cloud Storage adapter for @mantlejs/storage
│   ├── logger/          @mantlejs/logger       Structured logging (pino)
│   ├── audit/           @mantlejs/audit        Audit-trail hook — who did what, as which identity, to a Repository<T> sink
│   ├── embeddings/      @mantlejs/embeddings   Auto-embed-on-write hook — pluggable provider, upserts into a VectorRepository<T>
│   ├── ratelimit/       @mantlejs/ratelimit    Rate limiting — rateLimit() hook, memory + Redis stores, IETF RateLimit headers
│   ├── idempotency/     @mantlejs/idempotency  Idempotency-Key support — idempotency() hooks over any Repository<T>
│   ├── otel/            @mantlejs/otel         OpenTelemetry spans around every service call, parented on the incoming traceparent
│   ├── schema/          @mantlejs/schema       TypeBox schema validation + field resolution
│   ├── memory/          @mantlejs/memory       In-memory Repository<T> for testing/prototyping
│   ├── config/          @mantlejs/config       Environment-aware configuration loading
│   ├── socketio/        @mantlejs/socketio     Socket.IO transport adapter
│   ├── openapi/         @mantlejs/openapi      OpenAPI 3.1 document generation + Swagger UI
│   ├── mcp/             @mantlejs/mcp          MCP server — expose services as MCP tools (stdio + HTTP)
│   ├── mcp-code/        @mantlejs/mcp-code     MCP code mode — typed API + QuickJS sandbox for agent-written scripts
│   ├── sync/            @mantlejs/sync         Cross-instance event sync (Redis/Supabase Realtime)
│   ├── client/          @mantlejs/client       Browser/Node.js/React Native client SDK (REST + Socket.IO)
│   ├── react/           @mantlejs/react        React hooks over the client SDK (TanStack Query v5)
│   ├── cli/             @mantlejs/cli          Command-line interface — scaffold projects/services/hooks
│   └── create-mantlejs/ create-mantlejs        `npm create mantlejs` project initializer
├── registry/           Mantle UI — React Aria blocks as a shadcn registry (`shadcn add @mantle/…`), unpublished
├── website/            mantlejs.com — Astro Starlight docs site; serves the registry at /r/ (deployed, unpublished)
├── examples/           Runnable apps, unpublished, npm-workspace-linked (not part of the release)
│   ├── todo-minimal/    @mantlejs/http + @mantlejs/memory, single file, README quick-start source
│   ├── realtime-chat/   Express + socketio + knex/sqlite + auth-local, static HTML client
│   └── knowledge-base/  Canonical example — knowledge-base-api + knowledge-base-web
├── docs/               scaffold.sh, PRD, TDD
└── CLAUDE.md           This file
```

### Package Dependency Rules (enforced by @nx/enforce-module-boundaries)

| Package                  | May depend on                                                                                                                                                                                         |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| @mantlejs/mantle         | nothing                                                                                                                                                                                               |
| @mantlejs/express        | @mantlejs/mantle                                                                                                                                                                                      |
| @mantlejs/koa            | @mantlejs/mantle                                                                                                                                                                                      |
| @mantlejs/http           | @mantlejs/mantle                                                                                                                                                                                      |
| @mantlejs/knex           | @mantlejs/mantle                                                                                                                                                                                      |
| @mantlejs/dynamodb       | @mantlejs/mantle                                                                                                                                                                                      |
| @mantlejs/supabase       | @mantlejs/mantle                                                                                                                                                                                      |
| @mantlejs/pinecone       | @mantlejs/mantle                                                                                                                                                                                      |
| @mantlejs/qdrant         | @mantlejs/mantle                                                                                                                                                                                      |
| @mantlejs/neo4j          | @mantlejs/mantle                                                                                                                                                                                      |
| @mantlejs/mongodb        | @mantlejs/mantle                                                                                                                                                                                      |
| @mantlejs/auth           | @mantlejs/mantle                                                                                                                                                                                      |
| @mantlejs/auth-local     | @mantlejs/mantle, @mantlejs/auth                                                                                                                                                                      |
| @mantlejs/auth-oauth     | @mantlejs/mantle, @mantlejs/auth                                                                                                                                                                      |
| @mantlejs/auth-google    | @mantlejs/mantle, @mantlejs/auth-oauth                                                                                                                                                                |
| @mantlejs/auth-github    | @mantlejs/mantle, @mantlejs/auth-oauth                                                                                                                                                                |
| @mantlejs/auth-facebook  | @mantlejs/mantle, @mantlejs/auth-oauth                                                                                                                                                                |
| @mantlejs/auth-apple     | @mantlejs/mantle, @mantlejs/auth-oauth                                                                                                                                                                |
| @mantlejs/auth-microsoft | @mantlejs/mantle, @mantlejs/auth-oauth                                                                                                                                                                |
| @mantlejs/auth-linkedin  | @mantlejs/mantle, @mantlejs/auth-oauth                                                                                                                                                                |
| @mantlejs/auth-twitter   | @mantlejs/mantle, @mantlejs/auth-oauth                                                                                                                                                                |
| @mantlejs/auth-redis     | @mantlejs/mantle, @mantlejs/auth, @mantlejs/auth-oauth                                                                                                                                                |
| @mantlejs/storage        | @mantlejs/mantle                                                                                                                                                                                      |
| @mantlejs/storage-s3     | @mantlejs/mantle, @mantlejs/storage                                                                                                                                                                   |
| @mantlejs/storage-gcs    | @mantlejs/mantle, @mantlejs/storage                                                                                                                                                                   |
| @mantlejs/logger         | @mantlejs/mantle                                                                                                                                                                                      |
| @mantlejs/audit          | @mantlejs/mantle (test-only: @mantlejs/memory, @mantlejs/knex)                                                                                                                                        |
| @mantlejs/embeddings     | @mantlejs/mantle (test-only: @mantlejs/memory)                                                                                                                                                        |
| @mantlejs/ratelimit      | @mantlejs/mantle (test-only: @mantlejs/http, @mantlejs/mcp)                                                                                                                                           |
| @mantlejs/idempotency    | @mantlejs/mantle (test-only: @mantlejs/http, @mantlejs/memory, @mantlejs/knex)                                                                                                                        |
| @mantlejs/otel           | @mantlejs/mantle (+ peer @opentelemetry/api; test-only: @mantlejs/http)                                                                                                                               |
| @mantlejs/schema         | @mantlejs/mantle                                                                                                                                                                                      |
| @mantlejs/memory         | @mantlejs/mantle                                                                                                                                                                                      |
| @mantlejs/config         | @mantlejs/mantle                                                                                                                                                                                      |
| @mantlejs/socketio       | @mantlejs/mantle                                                                                                                                                                                      |
| @mantlejs/openapi        | @mantlejs/mantle                                                                                                                                                                                      |
| @mantlejs/mcp            | @mantlejs/mantle (+ @modelcontextprotocol/sdk; test-only: @mantlejs/http, @mantlejs/memory, @mantlejs/auth, @mantlejs/idempotency)                                                                    |
| @mantlejs/mcp-code       | @mantlejs/mantle, @mantlejs/mcp (+ quickjs-emscripten-core, @jitl/quickjs-wasmfile-release-sync; test-only: @mantlejs/http, @mantlejs/memory, @mantlejs/auth, @mantlejs/audit, @mantlejs/idempotency) |
| @mantlejs/sync           | @mantlejs/mantle                                                                                                                                                                                      |
| @mantlejs/client         | nothing (optional peer: socket.io-client; test-only: @mantlejs/mantle for conformance specs)                                                                                                          |
| @mantlejs/react          | @mantlejs/client (peers: react, @tanstack/react-query)                                                                                                                                                |
| @mantlejs/cli            | nothing (standalone code generator)                                                                                                                                                                   |
| create-mantlejs          | @mantlejs/cli                                                                                                                                                                                         |
| ui-registry              | @mantlejs/client, @mantlejs/react (`registry/`, unpublished; peers: react, react-aria-components, @tanstack/react-query)                                                                              |
| examples/\*              | anything (apps, not libraries — exempt from the boundary rules above, never depended on)                                                                                                              |
| website                  | anything (the mantlejs.com docs site — an app like examples/\*, never depended on)                                                                                                                    |

Enforced for real: every `packages/*` project is tagged `pkg:<name>` + `type:lib`, the `registry/` project
`pkg:ui-registry` + `type:registry`, and every app (`examples/*`, `website/`) `type:app` (in its `package.json` `nx.tags`).
The root `eslint.config.mjs` builds one `depConstraints` entry per row above from its `dependencyMatrix` export. "test-only" packages may be imported only from `*.spec.ts(x)` files (the
`testOnlyDependencies` export, applied by a spec-file override), never from production sources. Parenthesized npm
packages (`+ @modelcontextprotocol/sdk`, peers) are informational and not checked. `npm run check-dependency-matrix`
(`tools/check-dependency-matrix.mjs`, run in CI) fails if this table, the eslint config, the project tags, or any
package's `@mantlejs/*` dependencies drift apart, so **edit this table and `dependencyMatrix` together** when adding
a package or changing what it may depend on.

---

## Key Interfaces (all in @mantlejs/mantle)

### Service<T>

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

Custom methods beyond these six must be explicitly registered in app.use() options.

### Repository<T>

```typescript
interface Repository<T, D = Partial<T>> {
  findAll(params?: QueryParams): Promise<T[]>;
  findById(id: Id): Promise<T | null>;
  save(data: D): Promise<T>;
  saveAll(data: D[]): Promise<T[]>;
  updateById(id: Id, data: D, options?: WriteOptions): Promise<T>;
  patchById(id: Id, data: D, options?: WriteOptions): Promise<T>;
  deleteById(id: Id, options?: WriteOptions): Promise<T>;
  count(params?: QueryParams): Promise<number>;
  ping?(): Promise<void>; // readiness probe for health(); knex, mongodb, dynamodb, supabase
}

// Optional write precondition: apply only if the record also matches `where`, atomically, else PreconditionFailed.
// Implemented by memory and knex; other adapters ignore it. Set by conditional() via params.precondition.
interface WriteOptions {
  where?: Record<string, unknown>;
}
```

### QueryParams — supported where operators

```typescript
interface QueryParams {
  where?: Record<string, unknown>; // see operators below
  limit?: number;
  skip?: number;
  sort?: Record<string, "asc" | "desc">;
  select?: string[];
}
```

Operators supported in `where`:

- Equality: `{ field: value }` → `field = value`
- Null: `{ field: null }` → `IS NULL`
- Comparison: `$lt`, `$lte`, `$gt`, `$gte`
- Not-equal: `{ field: { $ne: value } }` (value `null` → `IS NOT NULL`)
- Inclusion: `$in`, `$nin`
- Logical: `$or`, `$and` (accept arrays of where clauses)
- Pattern: `$like`, `$notlike`, `$ilike`
- Containment: `$contains` — "field is a superset of this value" (scalar → contains-element,
  array → contains-every-element, object → recursive key/value superset)
- Nested paths: dot-path keys like `"metadata.owner.name"` address nested fields

Every adapter's `describe().capabilities` reports exactly which operators it accepts (matching
what its `assertOperators` call enforces — no adapter advertises a capability it doesn't actually
support) and a `nestedPaths: boolean` flag. Support is uneven by design, not oversight — some gaps
are architectural (a backend that genuinely cannot represent nested data), not a missing
translator feature:

| Adapter             | `$contains`                                                              | Nested paths (`"a.b.c"`)                          |
| ------------------- | ------------------------------------------------------------------------ | ------------------------------------------------- |
| `memory`            | ✅ full (reference implementation)                                       | ✅ full                                           |
| `supabase`          | ✅ jsonb `@>` (Postgres)                                                 | ✅ PostgREST `->`/`->>`                           |
| `mongodb`           | ✅ native                                                                | ✅ native                                         |
| `knex` — PostgreSQL | ✅ jsonb `@>`                                                            | ✅ `jsonb_path_query_first` (via `whereJsonPath`) |
| `knex` — MySQL      | ✅ `JSON_CONTAINS`                                                       | ✅ `JSON_EXTRACT` (via `whereJsonPath`)           |
| `knex` — SQLite     | ❌ no native JSON-superset function                                      | ✅ `json_extract` (via `whereJsonPath`)           |
| `knex` — MSSQL      | ❌ no native JSON-superset function                                      | ✅ `JSON_VALUE` (via `whereJsonPath`)             |
| `dynamodb`          | ✅ `contains()`, ANDed per element/leaf for array/object operands        | ✅ multi-segment `#name0.#name1` attribute paths  |
| `qdrant`            | ✅ `match.value`, ANDed per element/leaf (arrays auto-match-any-element) | ✅ native (dot-path payload keys)                 |
| `neo4j`             | ❌ node properties can't hold nested objects at all                      | ❌ same — architectural, not a gap                |
| `pinecone`          | ❌ metadata values are flat scalars/scalar-arrays only                   | ❌ same — architectural, not a gap                |

On `knex`, capability depends on the **connected client** (`describe()` is computed from it, not
a static per-package constant) — check `describe().capabilities` rather than assuming every knex
deployment behaves the same. `$ilike` on a dot-path field is PostgreSQL-only (not standard SQL,
unlike `like`/`not like`/`!=`, which work identically across all four supported clients);
`$in`/`$nin`/null-checks on a dot-path field are unsupported on every client (no clean SQL
translation) and throw a clear `BadRequest` rather than silently misbehaving.

Adapters reject unsupported operators via `assertOperators` (BadRequest naming the operator).
The shared conformance fixture for nested-path + `$contains` semantics is exported from
`@mantlejs/mantle` (`NESTED_QUERY_RECORDS` / `NESTED_QUERY_CASES`); `@mantlejs/memory` is the
executable reference, and `knex`/`dynamodb`/`qdrant`/`supabase`/`mongodb` all run the same cases
as translator-assertion specs.

### HookContext<T>

```typescript
interface HookContext<T = any> {
  app: MantleApplication;
  service: Service<T>;
  path: string; // e.g. "users"
  method: string; // e.g. "create"
  provider?: string; // transport: "rest" (express) | "koa" | "http" | "socket.io" | "mcp"; undefined = internal call
  params: ServiceParams;
  data?: Partial<T>;
  id?: Id;
  result?: T | T[] | Paginated<T>;
  error?: Error;
  agent?: { id: string; scope: CapabilityScope; delegatingUserId: string }; // set by @mantlejs/auth's authorizeAgent()
  http?: { status?: number; headers?: Record<string, string> }; // applied by express/koa/http; ignored by socket.io/MCP
  event?: null; // set to null to suppress this call's service:event emission
}
```

### HookFunction<T>

All hooks are pure functions — no class-based hooks.

```typescript
type HookFunction<T = any> = (context: HookContext<T>) => Promise<HookContext<T>> | HookContext<T>;
```

### ServiceInstrumentation

`addInstrumentation(app, { start(context) })` observes every service call on an app — the seam `@mantlejs/otel`
uses, since per-service `hooks()` can't wrap a whole call. `start()` returns `{ run(fn), hook?(phase, hook, error?),
end(context, error?) }` or `undefined` to skip. The HTTP transports also set `params.traceparent`/`params.tracestate`
(validated W3C Trace Context, malformed values dropped) and bind them into `withContext()`.

### CapabilityScope

```typescript
type CapabilityScope = Record<string, string[] | true>; // path -> allowed methods, or `true` for all
```

Deny-by-default grant shape defined once in `@mantlejs/mantle` and shared by every consumer that
needs "is this path+method allowed" semantics, rather than each one inventing its own: `@mantlejs/mcp`'s
`services` expose map and `@mantlejs/auth`'s agent-token scopes (`authorizeAgent()`, `HookContext.agent`)
both use it. Matched via the exported `matchesCapabilityScope(scope, path, method)`.

### Error Classes

Always throw a typed error — never a plain new Error().

```typescript
throw new BadRequest("Invalid input"); // 400
throw new NotAuthenticated("Login required"); // 401
throw new Forbidden("Access denied"); // 403
throw new NotFound("User not found"); // 404
throw new Conflict("Email already exists"); // 409
throw new PreconditionFailed("Version mismatch"); // 412
throw new Unprocessable("Validation failed"); // 422
throw new GeneralError("Something broke"); // 500
```

---

## Typical Usage Pattern

```typescript
import { mantle } from "@mantlejs/mantle";
import { express } from "@mantlejs/express";
import { knex } from "@mantlejs/knex";
import { auth, authenticate, sanitizeUser } from "@mantlejs/auth";
import { localStrategy, hashPassword } from "@mantlejs/auth-local";

const app = mantle()
  .configure(express())
  .configure(knex({ client: "pg", connection: process.env.DATABASE_URL }))
  .configure(auth({ secret: process.env.JWT_SECRET! }))
  .configure(localStrategy());

app.use("/users", new UserService(new UserRepository(app)), {
  methods: ["find", "get", "create", "update", "patch", "remove"],
});

app.service("users").hooks({
  before: {
    create: [hashPassword()],
    all: [authenticate("jwt")],
  },
  after: { all: [sanitizeUser()] },
  error: { all: [logError()] },
});

app.listen(3030);
```

### KnexRepository usage

```typescript
import { KnexRepository } from "@mantlejs/knex";

class UserRepository extends KnexRepository<User> {
  readonly tableName = "users";

  // Custom query using the raw query builder
  async findByEmail(email: string): Promise<User | null> {
    return this.db.where({ email }).first() ?? null;
  }
}

// Transaction example
const repo = new UserRepository(app);
await repo.withTransaction(async (txRepo) => {
  const user = await txRepo.save({ name: "Alice", email: "alice@example.com" });
  await txRepo.save({ userId: user.id, role: "admin" }); // hypothetical
});
```

### Services with multiple repositories

See the root [README's "Services with multiple repositories"](./README.md#services-with-multiple-repositories)
section for the full pattern (compose repositories behind a hand-written `Service<T>` rather than
forcing a second repository through `RepositoryService`) and the formalized cross-adapter
write-consistency rule: **a secondary write is an idempotent upsert keyed on the source record's
id, safe to retry, and non-fatal on failure** — never rethrown into the primary caller.
[`@mantlejs/embeddings`'s `embed()` hook](./packages/embeddings/README.md) is the reference
implementation of this pattern.

---

## Nx Commands

```bash
npx nx build mantle                 # build one package
npx nx run-many -t build            # build all packages
npx nx test mantle                  # test one package
npx nx run-many -t test             # test all packages
npx nx run-many -t lint             # lint all packages
npx nx graph                        # visualise dependency graph

# Generate a new package (always use NX_DAEMON=false in scripts)
NX_DAEMON=false npx nx g @nx/js:library   --name=<name> --directory=packages/<name>   --bundler=tsc --unitTestRunner=vitest   --linter=eslint --publishable --importPath=@mantlejs/<name>
```

---

## Coding Conventions

| Convention      | Rule                                        |
| --------------- | ------------------------------------------- |
| Quotes          | Double quotes — enforced by Prettier        |
| Semicolons      | Required                                    |
| Trailing commas | All                                         |
| Print width     | 120 characters                              |
| Hooks           | Function-based only — no classes            |
| Exports         | Each package exports only from src/index.ts |
| Error handling  | Always throw a typed MantleError subclass   |
| any             | Banned — use unknown and narrow             |
| Test files      | Co-located with source, \*.spec.ts suffix   |
| Dates           | Serialized as RFC 3339 (`toISOString()`)    |

Dates in API output are RFC 3339 (the ISO 8601 profile: `2026-10-21T14:03:00.000Z`). Repositories either write
`toISOString()` strings or return `Date` objects, which JSON serializes the same way; never locale formats or epoch
numbers. The one deliberate exception is a value taken from a JWT (`exp`/`iat`, e.g. `IssuedAgentToken.expiresAt`),
which stays an RFC 7519 NumericDate (epoch seconds). Internal-only epochs (OAuth state, token-store expiry) are fine.

---

## What Not to Do

- Do not add SSR, file-based routing, or frontend rendering — Mantle is API-only
- Do not couple a service to a concrete repository — depend on the interface
- Do not put HTTP-specific logic inside a service or hook
- Do not overwrite Nx-generated eslint.config.mjs — add rules additively
- Do not overwrite Nx-generated package.json fields (exports, files, nx, name)
- Do not use class-based hooks
- Do not throw plain Error — always use a typed MantleError subclass
- Do not import across packages in violation of the dependency matrix above

---

## Key Technology Decisions

| Decision                | Choice                                             | Reason                                                       |
| ----------------------- | -------------------------------------------------- | ------------------------------------------------------------ |
| Monorepo                | Nx (TS preset, npm)                                | Task pipeline, module boundary enforcement                   |
| DB adapter              | @mantlejs/knex via Knex.js                         | Single package for all SQL databases; query builder not ORM  |
| Supported SQL databases | PostgreSQL (primary), MySQL/MariaDB, SQLite, MSSQL | Knex abstracts differences; `RETURNING *` fallback for MySQL |
| Password hashing        | @node-rs/argon2 (Argon2id)                         | OWASP recommended; no 72-char bcrypt limit                   |
| Testing                 | Vitest                                             | Faster than Jest, native ESM, Jest-compatible API            |
| Transport (P1)          | Express                                            | Most familiar; AI-legible                                    |
| Auth                    | auth + auth-local (two packages)                   | Engine separate from strategy                                |
| Bundler                 | tsc                                                | Emits .d.ts natively — critical for TS-first libraries       |
| Deployment              | Google Cloud Run                                   | Scales to zero; pairs with Cloud SQL                         |

<!-- nx configuration start-->
<!-- Leave the start & end comments to automatically receive updates. -->

## General Guidelines for working with Nx

- For navigating/exploring the workspace, invoke the `nx-workspace` skill first - it has patterns for querying projects, targets, and dependencies
- When running tasks (for example build, lint, test, e2e, etc.), always prefer running the task through `nx` (i.e. `nx run`, `nx run-many`, `nx affected`) instead of using the underlying tooling directly
- Prefix nx commands with the workspace's package manager (e.g., `pnpm nx build`, `npm exec nx test`) - avoids using globally installed CLI
- You have access to the Nx MCP server and its tools, use them to help the user
- For Nx plugin best practices, check `node_modules/@nx/<plugin>/PLUGIN.md`. Not all plugins have this file - proceed without it if unavailable.
- NEVER guess CLI flags - always check nx_docs or `--help` first when unsure

## Scaffolding & Generators

- For scaffolding tasks (creating apps, libs, project structure, setup), ALWAYS invoke the `nx-generate` skill FIRST before exploring or calling MCP tools

## When to use nx_docs

- USE for: advanced config options, unfamiliar flags, migration guides, plugin configuration, edge cases
- DON'T USE for: basic generator syntax (`nx g @nx/react:app`), standard commands, things you already know
- The `nx-generate` skill handles generator discovery internally - don't call nx_docs just to look up generator syntax

<!-- nx configuration end-->
