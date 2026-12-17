export { resolveAgentScope } from "./lib/agent-scope.js";
export type { LayeredMethodDescription, LayeredServiceSummary } from "./lib/layered.js";
export { mcp, startMcp } from "./lib/mcp.js";
export type { McpServerFactory, StartMcpOptions } from "./lib/mcp.js";
export { buildQuerySchema } from "./lib/query-schema.js";
export {
  combineAnnotations,
  createServiceMethodRunner,
  defaultAnnotations,
  describeServiceMethod,
  IDEMPOTENCY_KEY_META,
  IDEMPOTENCY_KEY_NOTE,
  toolName,
  validateToolArgs,
} from "./lib/tools.js";
export type { McpMethodRunner, McpMethodSchema } from "./lib/tools.js";
export type {
  McpCodeModeInput,
  McpCodeModeProvider,
  McpCodeModeSurface,
  McpExposedService,
  McpMode,
  McpOptions,
  McpPromptDefinition,
  McpPromptMessage,
  McpQueryOptions,
  McpResourceDefinition,
  McpToolAnnotations,
  McpToolContext,
  McpToolDefinition,
} from "./lib/types.js";
export type { EventRecord } from "./lib/events.js";
