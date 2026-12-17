import type { MantleApplication, Paginated, ServiceDescriptor, ServiceParams } from "@mantlejs/mantle";
import { BadRequest, NotFound } from "@mantlejs/mantle";
import { buildLayeredTools } from "./layered.js";
import { buildQuerySchema } from "./query-schema.js";
import type {
  McpExposedService,
  McpOptions,
  McpQueryOptions,
  McpResourceDefinition,
  McpToolAnnotations,
  McpToolDefinition,
} from "./types.js";
import { DEFAULT_FIND_LIMIT, DEFAULT_MAX_FIND_LIMIT } from "./types.js";

type JsonObject = Record<string, unknown>;

/**
 * The `tools/call` `_meta` key an agent sends an idempotency key under (reverse-DNS prefix, per the MCP
 * spec's `_meta` naming rule). Generated tools and layered `call` copy it into `params.idempotencyKey`.
 */
export const IDEMPOTENCY_KEY_META = "com.mantlejs/idempotencyKey";

/** Per-call options the server reads from the `tools/call` request, beyond the arguments. */
export interface ToolCallOptions {
  /** From `_meta["com.mantlejs/idempotencyKey"]`. */
  idempotencyKey?: string;
}

/**
 * Appended to the description of every method an idempotency guard protects. Code mode swaps it for
 * its own wording (the key is an argument there, not `_meta`).
 */
export const IDEMPOTENCY_KEY_NOTE = `Send a unique idempotency key (e.g. a UUID) as _meta["${IDEMPOTENCY_KEY_META}"] on the tools/call request, and reuse it when retrying: a retry replays the first result instead of running twice.`;

/** One callable tool: schema for listing, `run` for dispatch. `run` never bypasses the hook pipeline. */
export interface ToolEntry {
  name: string;
  description: string;
  inputSchema: JsonObject;
  outputSchema?: JsonObject;
  annotations?: McpToolAnnotations;
  /**
   * `options` carries per-call request metadata. Only single-method tools (generated tools, layered
   * `call`) apply the idempotency key: a tool that makes several service calls (app-authored, code
   * mode's `execute`) would send one key with different requests, which the guard rejects.
   */
  run(args: JsonObject, params: ServiceParams, options?: ToolCallOptions): Promise<{ result: unknown; note?: string }>;
}

export interface ToolTable {
  tools: Map<string, ToolEntry>;
  /** Service paths in the expose map — the only services whose events may surface as resources. */
  exposedPaths: string[];
  /** Resources contributed by the code-mode provider, served alongside `options.resources`. */
  providerResources: McpResourceDefinition[];
}

/**
 * Listing metadata for one exposed service method — tool name, description (including
 * destructive-operation notes and the find-limit clamp), and JSON Schemas. The single source
 * the generated tools are built from; exported so a code-mode provider derives its typed API
 * from exactly the same shapes and the two surfaces cannot drift.
 */
export interface McpMethodSchema {
  name: string;
  description: string;
  inputSchema: JsonObject;
  outputSchema?: JsonObject;
  /** Defaults by method (see `defaultAnnotations()`), with the expose-map overrides merged over them. */
  annotations: McpToolAnnotations;
}

/** The structured query argument accepted by generated find/get/remove tools. */
interface QueryArg {
  where?: Record<string, unknown>;
  limit?: number;
  skip?: number;
  sort?: Record<string, unknown>;
  select?: unknown[];
}

type FindLimits = Required<McpQueryOptions>;

/**
 * Resolve the expose map against the app's registered services and build the tool table.
 * Called when the server is first needed (boot for HTTP, `startMcp()` for stdio) — services
 * register after `configure(mcp())`, so this cannot run at configure time.
 */
export function buildToolTable(app: MantleApplication, options: McpOptions, registeredPaths: string[]): ToolTable {
  const limits: FindLimits = {
    defaultLimit: options.query?.defaultLimit ?? DEFAULT_FIND_LIMIT,
    maxLimit: options.query?.maxLimit ?? DEFAULT_MAX_FIND_LIMIT,
  };

  const exposeMap: Array<[string, string[] | true]> =
    options.services === "*"
      ? registeredPaths.map((path) => [path, true])
      : Object.entries(options.services).map(([path, methods]) => [path.replace(/^\//, ""), methods]);

  const mode = resolveMode(options);
  const tools = new Map<string, ToolEntry>();
  const exposed: McpExposedService[] = [];

  const overrides = resolveAnnotationOverrides(
    options.annotations,
    exposeMap.map(([path]) => path),
  );
  for (const [path, methodsSpec] of exposeMap) {
    const descriptor = describeService(app, path);
    const methods = resolveMethods(descriptor, methodsSpec);
    const annotations = overrides.get(path);
    for (const method of Object.keys(annotations ?? {})) {
      if (!methods.includes(method)) {
        throw new BadRequest(
          `mcp() annotations name method '${method}' on service '${path}', which the expose map does not expose`,
          undefined,
          undefined,
          `Exposed methods: ${methods.join(", ")}.`,
        );
      }
    }
    exposed.push({ path, methods, descriptor, ...(annotations !== undefined ? { annotations } : {}) });
    // Code and layered mode replace the per-method tools — the expose map still governs what they see.
    if (mode === "code" || mode === "layered") continue;
    for (const method of methods) {
      const entry = buildServiceTool(app, descriptor, method, limits, annotations?.[method]);
      tools.set(entry.name, entry);
    }
  }

  if (mode === "layered") {
    for (const entry of buildLayeredTools(app, exposed, limits)) tools.set(entry.name, entry);
  }

  for (const definition of options.tools ?? []) {
    if (tools.has(definition.name)) {
      throw new BadRequest(
        `Custom MCP tool '${definition.name}' collides with an existing tool name`,
        undefined,
        undefined,
        "Rename the custom tool, or exclude the conflicting service method from the expose map.",
      );
    }
    tools.set(definition.name, buildCustomTool(app, definition));
  }

  const providerResources: McpResourceDefinition[] = [];
  if (options.codeMode !== undefined && (mode === "code" || mode === "both")) {
    const surface = options.codeMode.build({ app, services: exposed, query: limits });
    for (const definition of surface.tools) {
      validateToolDefinition(definition, "code-mode provider tool");
      if (tools.has(definition.name)) {
        throw new BadRequest(
          `Code-mode provider tool '${definition.name}' collides with an existing tool name`,
          undefined,
          undefined,
          'Rename the conflicting custom tool, or exclude the conflicting service method from the expose map (or use mode: "code").',
        );
      }
      tools.set(definition.name, buildCustomTool(app, definition));
    }
    const resources = surface.resources ?? [];
    validateResourceDefinitions(
      resources,
      new Set((options.resources ?? []).map((r) => r.uri)),
      "code-mode provider resource",
    );
    providerResources.push(...resources);
  }

  return { tools, exposedPaths: exposed.map((service) => service.path), providerResources };
}

/** `mode` default: `"code"` when a provider is configured, `"tools"` otherwise. */
export function resolveMode(options: McpOptions): NonNullable<McpOptions["mode"]> {
  return options.mode ?? (options.codeMode !== undefined ? "code" : "tools");
}

/** Shared by `mcp()` option validation and code-mode provider output. `label` is lower-case, e.g. "custom MCP tool". */
export function validateToolDefinition(tool: McpToolDefinition, label: string): void {
  if (typeof tool.name !== "string" || tool.name.length === 0) {
    throw new BadRequest(`Every ${label} needs a non-empty 'name'`);
  }
  if (typeof tool.handler !== "function") {
    throw new BadRequest(`${capitalize(label)} '${tool.name}' needs a handler function`);
  }
}

/**
 * Shared by `mcp()` option validation and code-mode provider output. `seen` holds URIs
 * already taken (and accumulates these). `label` is lower-case, e.g. "custom MCP resource".
 */
export function validateResourceDefinitions(
  resources: McpResourceDefinition[],
  seen: Set<string>,
  label: string,
): void {
  for (const resource of resources) {
    if (typeof resource.uri !== "string" || resource.uri.length === 0) {
      throw new BadRequest(`Every ${label} needs a non-empty 'uri'`);
    }
    if (resource.uri.startsWith("mantle://events/")) {
      throw new BadRequest(
        `${capitalize(label)} '${resource.uri}' uses the reserved mantle://events/ namespace`,
        undefined,
        undefined,
        "Event resources are generated from the expose map when events: true — pick a different URI scheme or path.",
      );
    }
    if (seen.has(resource.uri)) {
      throw new BadRequest(`Duplicate ${label} URI '${resource.uri}'`);
    }
    seen.add(resource.uri);
    if (typeof resource.name !== "string" || resource.name.length === 0) {
      throw new BadRequest(`${capitalize(label)} '${resource.uri}' needs a non-empty 'name'`);
    }
    if (typeof resource.read !== "function") {
      throw new BadRequest(`${capitalize(label)} '${resource.uri}' needs a read function`);
    }
  }
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** `McpOptions.annotations` keyed by normalized path; a path outside the expose map throws. */
function resolveAnnotationOverrides(
  annotations: McpOptions["annotations"],
  exposedPaths: string[],
): Map<string, Record<string, McpToolAnnotations>> {
  const resolved = new Map<string, Record<string, McpToolAnnotations>>();
  for (const [rawPath, methods] of Object.entries(annotations ?? {})) {
    const path = rawPath.replace(/^\//, "");
    if (!exposedPaths.includes(path)) {
      throw new BadRequest(
        `mcp() annotations name service '${path}', which the expose map does not expose`,
        undefined,
        undefined,
        "Annotate only services listed in mcp({ services }).",
      );
    }
    resolved.set(path, methods);
  }
  return resolved;
}

/** Default hints per method (PRD spec 9). `openWorldHint` is always false: a Mantle service is a closed domain. */
const METHOD_HINTS: Record<string, Pick<McpToolAnnotations, "readOnlyHint" | "destructiveHint" | "idempotentHint">> = {
  find: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  get: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  create: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  update: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  patch: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  remove: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
};
/** Custom methods: conservative — may write, may destroy, not safe to repeat. */
const CUSTOM_HINTS = { readOnlyHint: false, destructiveHint: true, idempotentHint: false };

const TITLE_VERBS: Record<string, string> = {
  find: "Find",
  get: "Get",
  create: "Create",
  update: "Update",
  patch: "Patch",
  remove: "Remove",
};

/**
 * The default annotations for one service method, before overrides. A method an idempotency guard
 * protects (`descriptor.idempotentMethods`, e.g. `create` under `idempotency()`) is idempotent: a
 * retry with the same key replays the first result.
 */
export function defaultAnnotations(descriptor: ServiceDescriptor, method: string): McpToolAnnotations {
  const verb = TITLE_VERBS[method];
  const hints = METHOD_HINTS[method] ?? CUSTOM_HINTS;
  return {
    title: verb !== undefined ? `${verb} ${descriptor.path}` : `${descriptor.path}: ${method}`,
    ...hints,
    ...(descriptor.idempotentMethods?.includes(method) ? { idempotentHint: true } : {}),
    openWorldHint: false,
  };
}

/**
 * Hints for one tool that can reach several methods (layered `call`, code mode's `execute`): read-only
 * and idempotent only if every method is, destructive or open-world if any is. Never weaker than the
 * riskiest method.
 */
export function combineAnnotations(annotations: McpToolAnnotations[]): McpToolAnnotations {
  return {
    readOnlyHint: annotations.every((hints) => hints.readOnlyHint === true),
    destructiveHint: annotations.some((hints) => hints.readOnlyHint !== true && hints.destructiveHint !== false),
    idempotentHint: annotations.every((hints) => hints.idempotentHint === true),
    openWorldHint: annotations.some((hints) => hints.openWorldHint !== false),
  };
}

function describeService(app: MantleApplication, path: string): ServiceDescriptor {
  try {
    return app.service(path).describe();
  } catch (error) {
    if (error instanceof NotFound) {
      throw new BadRequest(
        `MCP expose map names service '${path}', which is not registered`,
        undefined,
        undefined,
        "Register the service with app.use() before starting, or remove it from mcp({ services }).",
      );
    }
    throw error;
  }
}

function resolveMethods(descriptor: ServiceDescriptor, spec: string[] | true): string[] {
  if (spec === true) return descriptor.methods;
  for (const method of spec) {
    if (!descriptor.methods.includes(method)) {
      throw new BadRequest(
        `MCP expose map lists method '${method}' on service '${descriptor.path}', but the service does not register it`,
        undefined,
        undefined,
        `Registered methods: ${descriptor.methods.join(", ")}.`,
      );
    }
  }
  return spec;
}

/** "admin/blog-posts" + "find" → "admin_blog_posts_find" */
export function toolName(path: string, method: string): string {
  return `${path.replace(/[/-]/g, "_")}_${method}`;
}

function entitySchema(descriptor: ServiceDescriptor): JsonObject {
  const schema = descriptor.schema;
  // Never-skip rule (mirrors the OpenAPI generator): no attached schema still yields a tool.
  return schema !== null && typeof schema === "object" && !Array.isArray(schema)
    ? (schema as JsonObject)
    : { type: "object" };
}

/** All-optional variant for patch: same properties, no required list. */
function partialSchema(schema: JsonObject): JsonObject {
  const partial = { ...schema };
  delete partial["required"];
  return partial;
}

const ID_SCHEMA: JsonObject = { type: ["string", "integer"], description: "Record id." };

/**
 * Listing metadata for one service method — see `McpMethodSchema`. `limits` are the effective
 * find() guardrails, advertised on `find` (pass `McpCodeModeInput.query`).
 */
export function describeServiceMethod(
  descriptor: ServiceDescriptor,
  method: string,
  limits: Required<McpQueryOptions>,
  annotations?: McpToolAnnotations,
): McpMethodSchema {
  const shape = describeMethodShape(descriptor, method, limits);
  return {
    ...shape,
    ...(descriptor.idempotentMethods?.includes(method)
      ? { description: `${shape.description} ${IDEMPOTENCY_KEY_NOTE}` }
      : {}),
    annotations: { ...defaultAnnotations(descriptor, method), ...annotations },
  };
}

/** `params` with the call's idempotency key, when it sent one. */
export function withIdempotencyKey(params: ServiceParams, options: ToolCallOptions | undefined): ServiceParams {
  return options?.idempotencyKey !== undefined ? { ...params, idempotencyKey: options.idempotencyKey } : params;
}

function describeMethodShape(
  descriptor: ServiceDescriptor,
  method: string,
  limits: Required<McpQueryOptions>,
): Omit<McpMethodSchema, "annotations"> {
  const path = descriptor.path;
  const name = toolName(path, method);
  const operators = descriptor.capabilities?.operators;
  const entity = entitySchema(descriptor);
  const output = descriptor.schema !== undefined ? { outputSchema: entity } : {};

  switch (method) {
    case "find":
      return {
        name,
        description: `Find ${path} records matching a query. Results are paginated — check the returned total and page with query.skip/query.limit.`,
        inputSchema: {
          type: "object",
          additionalProperties: false,
          properties: { query: buildQuerySchema(operators, limits) },
        },
      };
    case "get":
      return {
        name,
        description: `Get a single ${path} record by id.`,
        inputSchema: {
          type: "object",
          additionalProperties: false,
          required: ["id"],
          properties: { id: ID_SCHEMA, query: buildQuerySchema(operators) },
        },
        ...output,
      };
    case "create":
      return {
        name,
        description: `Create a new ${path} record.`,
        inputSchema: {
          type: "object",
          additionalProperties: false,
          required: ["data"],
          properties: { data: entity },
        },
        ...output,
      };
    case "update":
      return {
        name,
        description: `Update a ${path} record by id. Replaces the entire record — omitted fields are lost; use ${toolName(path, "patch")} for partial changes.`,
        inputSchema: {
          type: "object",
          additionalProperties: false,
          required: ["id", "data"],
          properties: { id: ID_SCHEMA, data: entity },
        },
        ...output,
      };
    case "patch":
      return {
        name,
        description: `Patch a ${path} record by id. Partial update — only the provided fields change.`,
        inputSchema: {
          type: "object",
          additionalProperties: false,
          required: ["id", "data"],
          properties: { id: ID_SCHEMA, data: partialSchema(entity) },
        },
        ...output,
      };
    case "remove":
      return {
        name,
        description: `Remove a ${path} record by id. Permanently deletes the record.`,
        inputSchema: {
          type: "object",
          additionalProperties: false,
          required: ["id"],
          properties: { id: ID_SCHEMA, query: buildQuerySchema(operators) },
        },
      };
    default:
      // Custom service method: dispatches as (data, params), like the HTTP transports' POST /path/:method.
      return {
        name,
        description: `Call the custom '${method}' method on the ${path} service.`,
        inputSchema: {
          type: "object",
          additionalProperties: false,
          properties: { data: { type: "object", description: "Payload passed to the method." } },
        },
      };
  }
}

/**
 * Executes one service method from tool-style arguments (`{ query }`, `{ id, query }`, `{ data }`,
 * `{ id, data }`) through `service.dispatch()` with the given params — find-limit clamping,
 * structured-query → REST-query translation, and id checks included. The generated tools run
 * exactly this; exported so a code-mode bridge dispatches through the identical path.
 */
export type McpMethodRunner = (
  args: Record<string, unknown>,
  params: ServiceParams,
) => Promise<{ result: unknown; note?: string }>;

/** See `McpMethodRunner`. `limits` are the effective find() guardrails (pass `McpCodeModeInput.query`). */
export function createServiceMethodRunner(
  app: MantleApplication,
  descriptor: ServiceDescriptor,
  method: string,
  limits: Required<McpQueryOptions>,
): McpMethodRunner {
  const path = descriptor.path;
  const name = toolName(path, method);
  const dispatch = (data: unknown, id: unknown, params: ServiceParams): Promise<unknown> =>
    app.service(path).dispatch(method, data as Partial<unknown> | undefined, id as string | number | undefined, params);

  switch (method) {
    case "find":
      return async (args, params) => {
        const query = (args["query"] ?? {}) as QueryArg;
        const requested = typeof query.limit === "number" ? query.limit : undefined;
        const limit = Math.min(requested ?? limits.defaultLimit, limits.maxLimit);
        const result = await dispatch(undefined, undefined, {
          ...params,
          query: toRestQuery(query, limit),
        });
        return { result, note: truncationNote(result) };
      };
    case "get":
    case "remove":
      return async (args, params) => ({
        result: await dispatch(undefined, requireId(args, name), {
          ...params,
          query: toRestQuery((args["query"] ?? {}) as QueryArg),
        }),
      });
    case "create":
      return async (args, params) => ({ result: await dispatch(args["data"], undefined, params) });
    case "update":
    case "patch":
      return async (args, params) => ({ result: await dispatch(args["data"], requireId(args, name), params) });
    default:
      return async (args, params) => ({ result: await dispatch(args["data"] ?? {}, undefined, params) });
  }
}

function buildServiceTool(
  app: MantleApplication,
  descriptor: ServiceDescriptor,
  method: string,
  limits: FindLimits,
  annotations?: McpToolAnnotations,
): ToolEntry {
  const schema = describeServiceMethod(descriptor, method, limits, annotations);
  const run = createServiceMethodRunner(app, descriptor, method, limits);
  return {
    ...schema,
    run: (args, params, options) => {
      validateToolArgs(schema.inputSchema, args, `${descriptor.path}.${method}`);
      return run(args, withIdempotencyKey(params, options));
    },
  };
}

const JSON_TYPE_CHECKS: Record<string, (value: unknown) => boolean> = {
  object: (value) => value !== null && typeof value === "object" && !Array.isArray(value),
  array: Array.isArray,
  string: (value) => typeof value === "string",
  number: (value) => typeof value === "number" && Number.isFinite(value),
  integer: Number.isInteger,
  boolean: (value) => typeof value === "boolean",
  null: (value) => value === null,
};

/**
 * Top-level check of tool arguments against a generated input schema: an object, every
 * `required` key present, no unknown key when `additionalProperties: false`, and each
 * property's JSON `type`. Deeper checks (the record's own fields) are the service's job — its
 * schema-validation hooks run for every caller. Tool mode and layered `call` both run this
 * first, so a malformed call gets the same `BadRequest` whichever surface it came through.
 * `label` names the method, e.g. "users.get".
 */
export function validateToolArgs(schema: JsonObject, args: unknown, label: string): void {
  const problems: string[] = [];
  if (!JSON_TYPE_CHECKS["object"]?.(args)) {
    problems.push("arguments must be an object");
  } else {
    const values = args as JsonObject;
    const properties = (schema["properties"] ?? {}) as Record<string, { type?: unknown }>;
    for (const key of (schema["required"] ?? []) as string[]) {
      if (values[key] === undefined) problems.push(`missing required '${key}'`);
    }
    for (const [key, value] of Object.entries(values)) {
      const property = properties[key];
      if (property === undefined) {
        if (schema["additionalProperties"] === false) problems.push(`unknown argument '${key}'`);
        continue;
      }
      if (value === undefined || property.type === undefined) continue;
      const types = (Array.isArray(property.type) ? property.type : [property.type]) as string[];
      if (!types.some((type) => JSON_TYPE_CHECKS[type]?.(value) ?? true)) {
        problems.push(`'${key}' must be ${types.join(" or ")}`);
      }
    }
  }
  if (problems.length > 0) {
    const allowed = Object.keys((schema["properties"] ?? {}) as JsonObject);
    throw new BadRequest(
      `Invalid arguments for ${label}: ${problems.join("; ")}`,
      { problems },
      undefined,
      allowed.length > 0 ? `Arguments: ${allowed.join(", ")}.` : undefined,
    );
  }
}

function buildCustomTool(app: MantleApplication, definition: McpToolDefinition): ToolEntry {
  const inputSchema = definition.inputSchema;
  return {
    name: definition.name,
    description: definition.description,
    ...(definition.annotations !== undefined ? { annotations: definition.annotations } : {}),
    inputSchema:
      inputSchema !== null && typeof inputSchema === "object" && !Array.isArray(inputSchema)
        ? (inputSchema as JsonObject)
        : { type: "object" },
    run: async (args, params) => ({ result: await definition.handler(args, { app, params }) }),
  };
}

function requireId(args: JsonObject, tool: string): string | number {
  const id = args["id"];
  if (typeof id !== "string" && typeof id !== "number") {
    throw new BadRequest(`Tool ${tool} requires an 'id' argument (string or number)`);
  }
  return id;
}

/**
 * Translate the structured query argument into the REST-convention `params.query`
 * (`$limit`/`$skip`/`$sort`/`$select` reserved keys, where-fields at the top level) —
 * the exact shape a parsed HTTP query string produces, so services and hooks see no
 * difference between MCP and REST callers. Values arrive typed from JSON; the
 * RepositoryService coercion path passes non-strings through untouched.
 */
function toRestQuery(query: QueryArg, limit?: number): Record<string, unknown> {
  const rest: Record<string, unknown> = { ...(query.where ?? {}) };
  if (limit !== undefined) rest["$limit"] = limit;
  else if (query.limit !== undefined) rest["$limit"] = query.limit;
  if (query.skip !== undefined) rest["$skip"] = query.skip;
  if (query.sort !== undefined) rest["$sort"] = query.sort;
  if (query.select !== undefined) rest["$select"] = query.select;
  return rest;
}

function isPaginated(result: unknown): result is Paginated<unknown> {
  return (
    result !== null &&
    typeof result === "object" &&
    Array.isArray((result as Paginated<unknown>).data) &&
    typeof (result as Paginated<unknown>).total === "number"
  );
}

/** Tell the caller the page is partial so it pages instead of assuming it saw everything. */
function truncationNote(result: unknown): string | undefined {
  if (!isPaginated(result) || result.data.length >= result.total) return undefined;
  return `Returned ${result.data.length} of ${result.total} records. Page with query.skip and query.limit; use query.select to trim fields.`;
}
