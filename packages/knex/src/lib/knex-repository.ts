import type { Knex } from "knex";
import type { Id, QueryParams, Repository, RepositoryCapabilities, WriteOptions } from "@mantlejs/mantle";
import {
  BadRequest,
  Conflict,
  PreconditionFailed,
  Forbidden,
  GeneralError,
  MantleError,
  NotFound,
  Unavailable,
  Unprocessable,
} from "@mantlejs/mantle";
import type { MantleApplication } from "@mantlejs/mantle";
import { knexify, mapWhereFields, capabilitiesForClient } from "./knexify.js";
import type { WhereClause } from "./knexify.js";
import { toCamelCase, toSnakeCase } from "./naming.js";

export abstract class KnexRepository<T extends Record<string, unknown>, D = Partial<T>> implements Repository<T, D> {
  protected readonly knex: Knex;
  protected _trx: Knex.Transaction | null = null;

  abstract readonly tableName: string;
  readonly idField: string = "id";
  readonly timestamps: boolean = true;
  /** Entity-side field written for auto-managed creation timestamps. @default "createdAt" */
  readonly createdAtField: string = "createdAt";
  /** Entity-side field written for auto-managed update timestamps. @default "updatedAt" */
  readonly updatedAtField: string = "updatedAt";
  /**
   * Naming convention used to derive column names from entity field names.
   * "camelCase" (default) uses entity field names verbatim as column names.
   * "snake_case" converts every field automatically (userId -> user_id) so the
   * entity/type can stay camelCase while the table uses snake_case columns.
   */
  readonly columnCase: "camelCase" | "snake_case" = "camelCase";
  /**
   * Explicit entity-field-to-column overrides, applied before `columnCase` conversion.
   * Use this for individual columns that don't follow the table's general convention.
   */
  readonly fieldMap: Record<string, string> = {};

  constructor(app: MantleApplication) {
    this.knex = app.get<Knex>("knex");
  }

  /** Raw query builder for this table, respecting any active transaction. */
  get db(): Knex.QueryBuilder {
    return this.qb(this.tableName);
  }

  describe(): RepositoryCapabilities {
    // Client-aware — not a static constant — so this can never drift from what the
    // translator actually accepts for the connected client (e.g. `$contains` and dot-path
    // fields are only advertised where they're actually supported).
    const { operators, nestedPaths } = capabilitiesForClient(this.clientName);
    return {
      adapter: "@mantlejs/knex",
      operators,
      pagination: "offset",
      fullTextSearch: false,
      nestedPaths,
    };
  }

  /** Readiness probe for `health()`: a `select 1` round trip on the connection pool. Writes nothing. */
  async ping(): Promise<void> {
    try {
      await this.knex.raw(this.clientName.startsWith("oracledb") ? "select 1 from dual" : "select 1");
    } catch (err) {
      throw this.wrapError(err);
    }
  }

  /**
   * Run a set of repository operations inside a single database transaction.
   * The callback receives a transaction-scoped copy of this repository.
   */
  async withTransaction<R>(callback: (repo: this) => Promise<R>): Promise<R> {
    return this.knex.transaction(async (trx) => {
      const copy = Object.create(this) as this;
      copy._trx = trx;
      return callback(copy);
    });
  }

  // ─── Internal helpers ─────────────────────────────────────────────────────

  protected get qb(): Knex | Knex.Transaction {
    return this._trx ?? this.knex;
  }

  /** The connected client's name (e.g. "pg", "mysql2", "better-sqlite3"), read off the raw
   * `Knex` instance rather than a query builder — available even before any query has run. */
  private get clientName(): string {
    return (this.knex.client as unknown as { config?: { client?: string } }).config?.client ?? "";
  }

  /**
   * The id to re-fetch a row by on clients without RETURNING. A caller-supplied id wins: MySQL's insert id is
   * only meaningful for AUTO_INCREMENT columns (it's `0` for a string primary key).
   */
  private insertedId(payload: Record<string, unknown>, insertId: unknown): Id {
    return (payload[this.toColumn(this.idField)] ?? insertId) as Id;
  }

  private get supportsReturning(): boolean {
    const client = this.clientName;
    return ["pg", "postgresql", "sqlite3", "better-sqlite3", "mssql", "oracledb"].some((c) => client.startsWith(c));
  }

  protected buildQuery(params?: QueryParams): Knex.QueryBuilder {
    let query: Knex.QueryBuilder = this.qb(this.tableName);
    if (params?.where) {
      query = knexify(
        query,
        mapWhereFields(params.where as WhereClause, (field) => this.toColumn(field)),
      );
    }
    if (params?.sort) {
      for (const [field, dir] of Object.entries(params.sort)) {
        query = query.orderBy(this.toColumn(field), dir);
      }
    }
    if (params?.skip != null) {
      query = query.offset(params.skip);
    }
    if (params?.limit != null) {
      query = query.limit(params.limit);
    }
    return query;
  }

  /** Translates an entity field name to its column name (fieldMap override, then columnCase convention). */
  protected toColumn(field: string): string {
    if (field in this.fieldMap) return this.fieldMap[field];
    return this.columnCase === "snake_case" ? toSnakeCase(field) : field;
  }

  /** Translates a column name back to its entity field name — the inverse of `toColumn`. */
  protected toEntityField(column: string): string {
    const mapped = Object.entries(this.fieldMap).find(([, col]) => col === column);
    if (mapped) return mapped[0];
    return this.columnCase === "snake_case" ? toCamelCase(column) : column;
  }

  /** Renames the keys of a data payload from entity field names to column names. */
  protected mapDataToColumns(data: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(data).map(([field, value]) => [this.toColumn(field), value]));
  }

  /** Renames the keys of a returned row from column names to entity field names. */
  protected mapRowToEntity(row: Record<string, unknown>): T {
    const entity = Object.fromEntries(
      Object.entries(row).map(([column, value]) => [this.toEntityField(column), value]),
    );
    // SQLite has no datetime type: the drivers bind a JS Date as epoch milliseconds and return the number. Restore
    // the repository-managed timestamps to Dates so they serialize as RFC 3339, like the other clients' do.
    if (this.timestamps && this.clientName.includes("sqlite")) {
      for (const field of [this.createdAtField, this.updatedAtField]) {
        if (typeof entity[field] === "number") entity[field] = new Date(entity[field] as number);
      }
    }
    return entity as T;
  }

  private withTimestamps(
    data: Record<string, unknown>,
    op: "create" | "update",
    now = new Date(),
  ): Record<string, unknown> {
    if (!this.timestamps) return data;
    return op === "create"
      ? { ...data, [this.createdAtField]: now, [this.updatedAtField]: now }
      : { ...data, [this.updatedAtField]: now };
  }

  // ─── Repository implementation ────────────────────────────────────────────

  async findAll(params?: QueryParams): Promise<T[]> {
    try {
      const query = this.buildQuery(params);
      const rows = params?.select
        ? await query.select(params.select.map((field) => this.toColumn(field)))
        : await query.select("*");
      return (rows as Array<Record<string, unknown>>).map((row) => this.mapRowToEntity(row));
    } catch (err) {
      throw this.wrapError(err);
    }
  }

  async findById(id: Id): Promise<T | null> {
    try {
      const row = await this.qb(this.tableName)
        .where({ [this.toColumn(this.idField)]: id })
        .first();
      return row ? this.mapRowToEntity(row as Record<string, unknown>) : null;
    } catch (err) {
      throw this.wrapError(err);
    }
  }

  async save(data: D): Promise<T> {
    try {
      const payload = this.mapDataToColumns(this.withTimestamps(data as Record<string, unknown>, "create"));
      if (this.supportsReturning) {
        const [row] = await this.qb(this.tableName).insert(payload).returning("*");
        return this.mapRowToEntity(row as Record<string, unknown>);
      }
      const [insertId] = await this.qb(this.tableName).insert(payload);
      const row = await this.qb(this.tableName)
        .where({ [this.toColumn(this.idField)]: this.insertedId(payload, insertId) })
        .first();
      return this.mapRowToEntity(row as Record<string, unknown>);
    } catch (err) {
      throw this.wrapError(err);
    }
  }

  async saveAll(data: D[]): Promise<T[]> {
    try {
      const now = new Date();
      const payload = data.map((d) =>
        this.mapDataToColumns(this.withTimestamps(d as Record<string, unknown>, "create", now)),
      );
      if (this.supportsReturning) {
        const rows = await this.qb(this.tableName).insert(payload).returning("*");
        return (rows as Array<Record<string, unknown>>).map((row) => this.mapRowToEntity(row));
      }
      // MySQL/MariaDB: insert rows individually to get each inserted id
      const results = await Promise.all(
        payload.map(async (row) => {
          const [insertId] = await this.qb(this.tableName).insert(row);
          return this.qb(this.tableName)
            .where({ [this.toColumn(this.idField)]: this.insertedId(row, insertId) })
            .first();
        }),
      );
      return (results as Array<Record<string, unknown>>).map((row) => this.mapRowToEntity(row));
    } catch (err) {
      throw this.wrapError(err);
    }
  }

  async updateById(id: Id, data: D, options?: WriteOptions): Promise<T> {
    try {
      const payload = this.mapDataToColumns(this.withTimestamps(data as Record<string, unknown>, "update"));
      if (this.supportsReturning) {
        const [row] = await this.targetRow(id, options).update(payload).returning("*");
        if (!row) throw this.missing(id, options);
        return this.mapRowToEntity(row as Record<string, unknown>);
      }
      const count = await this.targetRow(id, options).update(payload);
      if (count === 0) throw this.missing(id, options);
      const row = await this.targetRow(id).first();
      return this.mapRowToEntity(row as Record<string, unknown>);
    } catch (err) {
      throw this.wrapError(err);
    }
  }

  async patchById(id: Id, data: D, options?: WriteOptions): Promise<T> {
    try {
      const filtered = Object.fromEntries(
        Object.entries(data as Record<string, unknown>).filter(([, v]) => v !== undefined),
      );
      const payload = this.mapDataToColumns(this.withTimestamps(filtered, "update"));
      if (this.supportsReturning) {
        const [row] = await this.targetRow(id, options).update(payload).returning("*");
        if (!row) throw this.missing(id, options);
        return this.mapRowToEntity(row as Record<string, unknown>);
      }
      const count = await this.targetRow(id, options).update(payload);
      if (count === 0) throw this.missing(id, options);
      const row = await this.targetRow(id).first();
      return this.mapRowToEntity(row as Record<string, unknown>);
    } catch (err) {
      throw this.wrapError(err);
    }
  }

  async deleteById(id: Id, options?: WriteOptions): Promise<T> {
    try {
      // Knex's SQLite dialects ignore RETURNING on DELETE (the result is a row count), so SQLite takes the other path.
      if (this.supportsReturning && !this.clientName.includes("sqlite")) {
        const [row] = await this.targetRow(id, options).delete().returning("*");
        if (!row) throw this.missing(id, options);
        return this.mapRowToEntity(row as Record<string, unknown>);
      }
      // No RETURNING on DELETE (MySQL, SQLite): read the row to return it, then delete it only if it still matches.
      const row = await this.targetRow(id, options).first();
      if (!row) throw this.missing(id, options);
      const count = await this.targetRow(id, options).delete();
      if (count === 0) throw this.missing(id, options);
      return this.mapRowToEntity(row as Record<string, unknown>);
    } catch (err) {
      throw this.wrapError(err);
    }
  }

  /** The row a single-record write targets: its id, plus any `WriteOptions.where`, in the same statement. */
  private targetRow(id: Id, options?: WriteOptions): Knex.QueryBuilder {
    const query = this.qb(this.tableName).where({ [this.toColumn(this.idField)]: id });
    if (!options?.where) return query;
    return knexify(
      query,
      mapWhereFields(options.where as WhereClause, (field) => this.toColumn(field)),
    );
  }

  /** No row written: with a precondition the record changed (or vanished) since it was read; without, it never existed. */
  private missing(id: Id, options?: WriteOptions): Error {
    return options?.where
      ? new PreconditionFailed(`Record with ${this.idField} = ${id} no longer matches the write's precondition`)
      : new NotFound(`No record found with ${this.idField} = ${id}`);
  }

  async count(params?: QueryParams): Promise<number> {
    try {
      let query: Knex.QueryBuilder = this.qb(this.tableName);
      if (params?.where) {
        query = knexify(
          query,
          mapWhereFields(params.where as WhereClause, (field) => this.toColumn(field)),
        );
      }
      const results = (await query.count({ count: "*" })) as Array<{ count: string }>;
      return Number(results[0]?.count ?? 0);
    } catch (err) {
      throw this.wrapError(err);
    }
  }

  protected wrapError(err: unknown): Error {
    // Already a typed MantleError (e.g. thrown by the where-clause translator for an
    // unsupported operator or nested field) — pass it through unchanged. Below this point,
    // `code` is assumed to be a driver-supplied SQLSTATE-style *string*; a MantleError's `code`
    // is a numeric HTTP status, which would otherwise reach `.slice()` and throw a confusing
    // unrelated TypeError, masking the original, already-correct error.
    if (err instanceof MantleError) return err;
    if (!(err instanceof Error)) return new GeneralError("An unknown database error occurred");
    if (isDuplicateKey(err)) return new Conflict(err.message);
    const code = (err as { code?: string }).code ?? "";
    // SQLite reports constraint failures by name, not SQLSTATE; the non-duplicate ones mirror Postgres 23xxx.
    if (code.startsWith("SQLITE_CONSTRAINT")) return new BadRequest(err.message);
    const prefix = code.slice(0, 2);
    switch (prefix) {
      case "08": // Connection errors
      case "57": // Operator intervention (PostgreSQL)
        return new Unavailable(err.message);
      case "22": // Data exception
        return new BadRequest(err.message);
      case "23": // Integrity constraint violation
        return code === "23505" ? new Conflict(err.message) : new BadRequest(err.message);
      case "28": // Invalid authorization specification
        return new Forbidden(err.message);
      case "3D": // Invalid catalog name
      case "3F": // Invalid schema name
      case "42": // Syntax error or access rule violation
        // 42501 insufficient_privilege: a missing GRANT, or a row-level security policy rejecting the row.
        return code === "42501" ? new Forbidden(err.message) : new Unprocessable(err.message);
      default:
        return new GeneralError(err.message);
    }
  }
}

/**
 * A duplicate primary/unique key on insert, across the four supported clients. Postgres reports SQLSTATE
 * `23505`; the other drivers use their own codes rather than SQLSTATE. `save()` relies on this being
 * `Conflict` everywhere — it's the atomic insert-if-absent that `@mantlejs/idempotency` builds on.
 */
function isDuplicateKey(err: Error): boolean {
  const { code, errno, number } = err as { code?: unknown; errno?: unknown; number?: unknown };
  return (
    code === "23505" || // pg
    code === "SQLITE_CONSTRAINT_PRIMARYKEY" || // better-sqlite3
    code === "SQLITE_CONSTRAINT_UNIQUE" ||
    (code === "SQLITE_CONSTRAINT" && /UNIQUE constraint failed/.test(err.message)) || // sqlite3
    code === "ER_DUP_ENTRY" || // mysql / mysql2
    errno === 1062 ||
    number === 2627 || // mssql (tedious): primary key / unique constraint
    number === 2601 // mssql: unique index
  );
}
