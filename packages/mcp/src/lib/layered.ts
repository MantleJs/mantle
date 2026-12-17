import type { CapabilityScope, MantleApplication, ServiceParams } from "@mantlejs/mantle";
import { NotFound, matchesCapabilityScope } from "@mantlejs/mantle";
import { resolveAgentScope } from "./agent-scope.js";
import type { McpMethodRunner, McpMethodSchema, ToolEntry } from "./tools.js";
import {
  combineAnnotations,
  createServiceMethodRunner,
  describeServiceMethod,
  toolName,
  validateToolArgs,
  withIdempotencyKey,
} from "./tools.js";
import type { McpExposedService, McpQueryOptions, McpToolAnnotations } from "./types.js";

interface LayeredMethod {
  schema: McpMethodSchema;
  run: McpMethodRunner;
}

interface LayeredService {
  path: string;
  description: string;
  methods: Map<string, LayeredMethod>;
}

/** One `list_services` entry. */
export interface LayeredServiceSummary {
  path: string;
  description: string;
  methods: string[];
}

/** One method of a `describe_service` answer — the same metadata tool mode lists for that method's tool. */
export interface LayeredMethodDescription {
  method: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  /** The annotations tool mode lists on this method's tool. */
  annotations: McpToolAnnotations;
}

const LIST_SERVICES_DESCRIPTION =
  "List the services this session can call, each with a one-line description and its method names. " +
  "Then call describe_service for the input schemas of the methods you need, and call to run one.";

const DESCRIBE_SERVICE_DESCRIPTION =
  "Get the input schemas and descriptions of a service's methods (all of them, or those named in methods). " +
  "Pass a method's arguments to call as args, shaped exactly as its inputSchema describes.";

const CALL_DESCRIPTION =
  "Call one service method: { path, method, args }. args must match the method's inputSchema from describe_service " +
  "(e.g. { query } for find, { id } for get, { data } for create, { id, data } for patch). " +
  "Runs the service's full hook pipeline, exactly as the method's own tool would. " +
  "An idempotency key sent in this request's _meta applies to the method, as it would on its own tool.";

/**
 * Layered mode (`mcp({ mode: "layered" })`): three tools instead of one per exposed method,
 * so `tools/list` stays the same size however many services are exposed. Built from the same
 * `describeServiceMethod()` metadata and dispatched through the same `createServiceMethodRunner()`
 * as tool mode, with the same argument validation, so every call is accepted or rejected exactly
 * as the method's own tool would. Stateless: every answer is derived from the request's params.
 */
export function buildLayeredTools(
  app: MantleApplication,
  exposed: McpExposedService[],
  limits: Required<McpQueryOptions>,
): ToolEntry[] {
  const services = new Map<string, LayeredService>(
    exposed.map((service) => [
      service.path,
      {
        path: service.path,
        description: serviceDescription(service),
        methods: new Map(
          service.methods.map((method) => [
            method,
            {
              schema: layeredSchema(
                describeServiceMethod(service.descriptor, method, limits, service.annotations?.[method]),
                service.path,
              ),
              run: createServiceMethodRunner(app, service.descriptor, method, limits),
            },
          ]),
        ),
      },
    ]),
  );

  // Display narrowing only — `call` dispatches out-of-scope methods anyway, so `authorizeAgent()`
  // denies them with the same Forbidden tool mode gets. An agent is never *shown* what it can't call.
  const visibleMethods = (service: LayeredService, scope: CapabilityScope | undefined): string[] =>
    [...service.methods.keys()].filter(
      (method) => scope === undefined || matchesCapabilityScope(scope, service.path, method),
    );

  const visibleService = (path: unknown, scope: CapabilityScope | undefined): LayeredService => {
    const service = typeof path === "string" ? services.get(path.replace(/^\//, "")) : undefined;
    if (service === undefined || visibleMethods(service, scope).length === 0) {
      throw new NotFound(
        `Unknown service '${String(path)}'`,
        undefined,
        undefined,
        "Call list_services for the paths.",
      );
    }
    return service;
  };

  const listServices: ToolEntry = {
    name: "list_services",
    description: LIST_SERVICES_DESCRIPTION,
    annotations: { title: "List services", ...READ_ONLY_HINTS },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: {
          type: "string",
          description: "Keywords; only services whose path, description, or method names contain every one.",
        },
      },
    },
    run: async (args, params) => {
      validateToolArgs(listServices.inputSchema, args, "list_services");
      const scope = await resolveAgentScope(app, params);
      const keywords =
        typeof args["query"] === "string" ? args["query"].toLowerCase().split(/\s+/).filter(Boolean) : [];
      const summaries: LayeredServiceSummary[] = [];
      for (const service of services.values()) {
        const methods = visibleMethods(service, scope);
        if (methods.length === 0) continue;
        const haystack = [service.path, service.description, ...methods].join(" ").toLowerCase();
        if (keywords.every((keyword) => haystack.includes(keyword))) {
          summaries.push({ path: service.path, description: service.description, methods });
        }
      }
      return {
        result: { services: summaries },
        ...(summaries.length === 0
          ? { note: keywords.length > 0 ? "No services match. Call list_services without query." : undefined }
          : {}),
      };
    },
  };

  const describeService: ToolEntry = {
    name: "describe_service",
    description: DESCRIBE_SERVICE_DESCRIPTION,
    annotations: { title: "Describe a service", ...READ_ONLY_HINTS },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: { type: "string", description: "Service path from list_services." },
        methods: { type: "array", items: { type: "string" }, description: "Only these methods. Default: all." },
      },
    },
    run: async (args, params) => {
      validateToolArgs(describeService.inputSchema, args, "describe_service");
      const scope = await resolveAgentScope(app, params);
      const service = visibleService(args["path"], scope);
      const visible = visibleMethods(service, scope);
      const requested = Array.isArray(args["methods"]) ? args["methods"].map(String) : visible;
      const methods = requested.map((method): LayeredMethodDescription => {
        const entry = visible.includes(method) ? service.methods.get(method) : undefined;
        if (entry === undefined) {
          throw new NotFound(
            `Service '${service.path}' has no method '${method}'`,
            undefined,
            undefined,
            `Methods: ${visible.join(", ")}.`,
          );
        }
        const { description, inputSchema, outputSchema, annotations } = entry.schema;
        return {
          method,
          description,
          inputSchema,
          ...(outputSchema !== undefined ? { outputSchema } : {}),
          annotations,
        };
      });
      return { result: { path: service.path, methods } };
    },
  };

  const call: ToolEntry = {
    name: "call",
    description: CALL_DESCRIPTION,
    annotations: {
      title: "Call a service method",
      ...combineAnnotations(
        [...services.values()].flatMap((service) => [...service.methods.values()].map((m) => m.schema.annotations)),
      ),
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path", "method"],
      properties: {
        path: { type: "string", description: "Service path from list_services." },
        method: { type: "string", description: "Method name from list_services." },
        args: { type: "object", description: "The method's arguments, per its inputSchema from describe_service." },
      },
    },
    run: async (args, params: ServiceParams, options) => {
      validateToolArgs(call.inputSchema, args, "call");
      // Exposed-but-out-of-scope paths still dispatch, so the hooks deny them as they would in tool mode.
      const path = String(args["path"]).replace(/^\//, "");
      const method = String(args["method"]);
      const entry = services.get(path)?.methods.get(method);
      if (entry === undefined) {
        throw new NotFound(
          `No exposed method '${method}' on service '${path}'`,
          undefined,
          undefined,
          "Call list_services for the paths and methods.",
        );
      }
      const methodArgs = (args["args"] ?? {}) as Record<string, unknown>;
      validateToolArgs(entry.schema.inputSchema, methodArgs, `${path}.${method}`);
      return entry.run(methodArgs, { ...withIdempotencyKey(params, options), mcp: { mode: "layered" } });
    },
  };

  return [listServices, describeService, call];
}

const READ_ONLY_HINTS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/**
 * Tool-mode descriptions can point at sibling tools ("use articles_patch for partial changes"),
 * which don't exist in layered mode — name the method instead. Schemas are unchanged.
 */
function layeredSchema(schema: McpMethodSchema, path: string): McpMethodSchema {
  const description = schema.description.replace(
    new RegExp(`\\b${toolName(path, "")}(\\w+)\\b`, "g"),
    (_match, method: string) => `the ${method} method`,
  );
  return { ...schema, description };
}

/** One line for `list_services`: the schema's own `description`/`title` when it has one. */
function serviceDescription(service: McpExposedService): string {
  const schema = service.descriptor.schema as { description?: unknown; title?: unknown } | null | undefined;
  const own = typeof schema?.description === "string" ? schema.description : schema?.title;
  if (typeof own === "string" && own.trim() !== "") return own.trim().split("\n")[0] ?? own;
  return `The ${service.path} service.`;
}
