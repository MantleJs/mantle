# @mantlejs/knex

SQL database adapter for Mantle JS via [Knex.js](https://knexjs.org). Provides a `knex()` plugin that registers a shared Knex instance, and `KnexRepository` — an abstract base class that implements `Repository<T>` for any SQL table.

Supported databases: **PostgreSQL** (primary), **MySQL/MariaDB**, **SQLite**, **MSSQL**.

## Installation

```bash
npm install @mantlejs/knex knex

# Add the driver for your database:
npm install pg           # PostgreSQL
npm install mysql2       # MySQL / MariaDB
npm install better-sqlite3  # SQLite
npm install tedious      # MSSQL
```

## Quick start

```typescript
import { mantle } from "@mantlejs/mantle";
import { knex, KnexRepository } from "@mantlejs/knex";

const app = mantle().configure(
  knex({ client: "pg", connection: process.env.DATABASE_URL }),
);

class UserRepository extends KnexRepository<User> {
  readonly tableName = "users";
}

app.use("users", new UserService(new UserRepository(app)));
```

## API

### `knex(config)`

Returns a `MantlePlugin`. When applied via `app.configure(knex(...))`, it creates a Knex instance, stores it under `app.get("knex")`, and registers a teardown callback that destroys the connection pool on `app.teardown()`.

```typescript
interface KnexConfig {
  client: string;                        // 'pg' | 'mysql2' | 'sqlite3' | 'mssql' | ...
  connection: Knex.Config["connection"]; // connection string or object
  pool?: { min?: number; max?: number }; // defaults: min 2, max 10
  searchPath?: string | string[];        // PostgreSQL schema search path
}
```

Examples:

```typescript
// PostgreSQL
app.configure(knex({ client: "pg", connection: process.env.DATABASE_URL }));

// SQLite
app.configure(knex({ client: "sqlite3", connection: { filename: "./dev.db" } }));

// MySQL
app.configure(knex({ client: "mysql2", connection: { host: "localhost", user: "root", database: "myapp" } }));
```

---

### `KnexRepository<T, D>`

Abstract base class implementing `Repository<T, D>`. Extend it and set `tableName`.

```typescript
abstract class KnexRepository<T, D = Partial<T>> implements Repository<T, D> {
  abstract readonly tableName: string;
  readonly idField: string = "id";       // override to use a different PK column
  readonly timestamps: boolean = true;   // auto-manages createdAt / updatedAt
}
```

`createdAt`/`updatedAt` come back as `Date` objects on every client, so they serialize as RFC 3339. (SQLite has no
datetime type and stores them as epoch milliseconds; the repository converts them back to `Date` on read.)

#### Methods

| Method                             | Description                                      |
| ---------------------------------- | ------------------------------------------------ |
| `findAll(params?)`                 | Returns all rows matching `QueryParams`          |
| `findById(id)`                     | Returns one row or `null`                        |
| `save(data)`                       | Inserts a row, returns the inserted record; `Conflict` on a duplicate primary/unique key (every client) |
| `saveAll(data[])`                  | Bulk-inserts rows, returns all inserted records  |
| `updateById(id, data, options?)`   | Replaces a row, throws `NotFound` if missing     |
| `patchById(id, data, options?)`    | Merges into a row, throws `NotFound` if missing  |
| `deleteById(id, options?)`         | Deletes a row, throws `NotFound` if missing      |
| `count(params?)`                   | Returns the count matching `QueryParams`         |

`options.where` (`WriteOptions`) makes a single-row write conditional: the conditions join the id in the same
`UPDATE`/`DELETE` statement, so the write applies only if the row still matches, else `PreconditionFailed`.
`conditional()` uses it for atomic `If-Match` writes. (Without RETURNING — MySQL, and SQLite for deletes — the row is
read first to return it, but the delete itself still carries the conditions.)

`save`, `saveAll`, `updateById`, and `patchById` use `RETURNING *` on PostgreSQL, SQLite, and MSSQL. On MySQL/MariaDB they fall back to a follow-up `SELECT`.

#### Custom queries

Use the `db` getter for ad-hoc queries against the table:

```typescript
class UserRepository extends KnexRepository<User> {
  readonly tableName = "users";

  async findByEmail(email: string): Promise<User | null> {
    return (await this.db.where({ email }).first()) ?? null;
  }
}
```

#### Transactions

```typescript
const repo = new UserRepository(app);

await repo.withTransaction(async (txRepo) => {
  const user = await txRepo.save({ name: "Alice", email: "alice@example.com" });
  await txRepo.save({ userId: user.id, role: "admin" });
});
```

`withTransaction` creates a transaction-scoped copy of the repository. All calls inside the callback share the same transaction and roll back automatically on error.

---

### `KnexVectorRepository<T, D>` (pgvector)

Extends `KnexRepository` with `VectorRepository<T>` support on PostgreSQL via [pgvector](https://github.com/pgvector/pgvector). Set `vectorColumn` (default `"embedding"`) and optionally `distanceOperator` (`"<=>"` cosine, `"<->"` L2, `"<#>"` inner product).

Every `findSimilar` result carries the computed pgvector distance as `_score` — **lower is more
similar** (it is a distance, not a similarity, unlike the Pinecone/Qdrant adapters where higher
wins). The same value is mirrored to the deprecated `_distance` field for one release.

#### Vector methods

| Method                                | Description                                                                                                                                             |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `findSimilar(vector, topK, params?)`   | Top-K nearest records ordered by `distanceOperator`; see `_score` note above.                                                                            |
| `upsertVector(id, vector, data)`       | Inserts or updates a record and its embedding via `ON CONFLICT (idField) MERGE` — a real upsert, unlike the base `KnexRepository.save()`, which is create-only and throws `Conflict` on a duplicate id. |
| `deleteVector(id)`                     | Deletes the record and its embedding by id. Delegates to `deleteById`.                                                                                   |

All three methods throw `GeneralError` if the repository isn't connected to a PostgreSQL (`pg`) client.

---

### `QueryParams` — supported `where` operators

```typescript
// Equality
{ email: "alice@example.com" }

// Null check
{ deletedAt: null }             // IS NULL
{ deletedAt: { $ne: null } }   // IS NOT NULL

// Comparison
{ age: { $gt: 18 } }           // $lt | $lte | $gt | $gte

// Inequality
{ status: { $ne: "banned" } }

// Inclusion
{ role: { $in: ["admin", "editor"] } }
{ role: { $nin: ["guest"] } }

// Pattern matching (all clients — Knex compiles LIKE/ILIKE per dialect)
{ name: { $like: "Alice%" } }
{ name: { $ilike: "alice%" } }   // case-insensitive
{ name: { $notlike: "Bob%" } }

// JSON containment (PostgreSQL: jsonb @>; MySQL: JSON_CONTAINS — both via whereJsonSupersetOf)
{ tags: { $contains: "blue" } }             // contains element
{ tags: { $contains: ["red", "blue"] } }    // contains every element
{ metadata: { $contains: { plan: "pro" } } } // object superset
// On SQLite/MSSQL — no native JSON-superset function — $contains throws BadRequest naming the
// operator and the connected client.

// Nested (dot-path) fields — PostgreSQL, MySQL, SQLite, and MSSQL, via Knex's own
// cross-dialect whereJsonPath (jsonb_path_query_first / JSON_EXTRACT / json_extract / JSON_VALUE)
{ "metadata.owner.name": "alice" }              // equality
{ "metadata.level": { $gt: 4 } }                // $lt | $lte | $gt | $gte
{ "metadata.owner.name": { $ne: "alice" } }     // $ne
{ "metadata.owner.name": { $like: "al%" } }     // $like | $notlike (all four clients)
{ "metadata.owner.name": { $ilike: "AL%" } }    // PostgreSQL only — not standard SQL
{ "metadata.tags": { $contains: "a" } }         // PostgreSQL + MySQL only, same restriction as above
// $in/$nin and null-checks on a dot-path field have no clean SQL translation and throw
// BadRequest — restructure the schema, or filter in application code after fetching.

// Logical
{ $or: [{ role: "admin" }, { role: "editor" }] }
{ $and: [{ active: true }, { age: { $gte: 18 } }] }
```

`describe().capabilities` reports exactly which of the above the *connected* client supports —
check it rather than assuming, since `$contains` and `$ilike`-on-a-dot-path in particular vary by
client (see `CLAUDE.md`'s operator table for the full per-client breakdown).

---

### Health checks — `ping()`

`ping()` runs `select 1` (`select 1 from dual` on Oracle) on the connection pool, for `health()` from
`@mantlejs/mantle`. It writes nothing and touches no table, so any repository on the connection will do.

```typescript
app.configure(health({ checks: { db: () => notes.ping() } }));
```

---

### Error mapping

Database-level errors are translated to typed `MantleError` subclasses:

| PostgreSQL code prefix | Error thrown   |
| ---------------------- | -------------- |
| `08`, `57`             | `Unavailable`  |
| `22`                   | `BadRequest`   |
| `23505` (unique)       | `Conflict`     |
| other `23`             | `BadRequest`   |
| `28`                   | `Forbidden`    |
| `42501` (insufficient privilege, incl. a row-level security violation) | `Forbidden` |
| `3D`, `3F`, other `42` | `Unprocessable`|
| other                  | `GeneralError` |

Other clients report a duplicate key with their own codes rather than SQLSTATE — SQLite
`SQLITE_CONSTRAINT_PRIMARYKEY`/`_UNIQUE`, MySQL `ER_DUP_ENTRY` (1062), MSSQL error 2627/2601 — and those map to
`Conflict` too, so `save()` with an existing id is a `Conflict` on every client. Other SQLite constraint failures
map to `BadRequest`.

## Development

```bash
npx nx build knex    # compile
npx nx test knex     # run tests
npx nx lint knex     # lint
```

## Publishing

Build before publishing:

```bash
npx nx build knex
```

First publish (scoped packages require `--access public`):

```bash
cd packages/knex
npm publish --access public
```

Subsequent releases — bump `version` in `packages/knex/package.json`, then:

```bash
cd packages/knex
npm publish
```

### Testing locally with Verdaccio

```bash
# Terminal 1 — start the local registry
npx nx run @mantle/source:local-registry

# Terminal 2 — publish to it
cd packages/knex
npm publish --registry http://localhost:4873

# Install from it in another project
npm install @mantlejs/knex --registry http://localhost:4873
```
