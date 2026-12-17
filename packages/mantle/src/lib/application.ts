import { EventEmitter } from "node:events";
import { BadRequest, GeneralError, MantleError, MethodNotAllowed, NotFound } from "./errors.js";
import type { CallInstrumentation, HookPhase } from "./instrumentation.js";
import { startInstrumentation } from "./instrumentation.js";
import type {
  BatchCall,
  BatchDispatchOptions,
  BatchResult,
  ChannelPublisher,
  DispatchOptions,
  HookConfig,
  HookContext,
  HookFunction,
  HttpResponseMeta,
  Id,
  Logger,
  MantleApplication,
  MantleChannel,
  MantleOptions,
  MantlePlugin,
  Paginated,
  RepositoryCapabilities,
  Service,
  ServiceDescriptor,
  ServiceHandle,
  ServiceOptions,
  ServiceParams,
} from "./types.js";
import { DEFAULT_MAX_BATCH_SIZE } from "./types.js";

type ResolvedServiceOptions = {
  methods: string[];
  events: string[];
  schema?: unknown;
};

const DEFAULT_METHODS = ["find", "get", "create", "update", "patch", "remove"];
const DEFAULT_EVENTS = ["created", "updated", "patched", "removed"];
const BATCH_METHODS = new Set(DEFAULT_METHODS);

function toBatchError(reason: unknown): BatchResult["error"] {
  if (reason instanceof MantleError) {
    return reason.toJSON() as BatchResult["error"];
  }
  const message = reason instanceof Error ? reason.message : String(reason);
  return { name: "GeneralError", message, code: 500, className: "general-error" };
}

const SERVICE_EVENTS: Partial<Record<string, string>> = {
  create: "created",
  update: "updated",
  patch: "patched",
  remove: "removed",
};

/**
 * Runs hooks in order, storing each returned context in `state` as it goes, so when a hook throws the
 * error path still sees what earlier hooks returned (e.g. a rate-limit hook's response headers).
 */
async function runHookChain<T>(
  hooks: HookFunction<T>[],
  state: { ctx: HookContext<T> },
  observe?: (hook: HookFunction<T>, error?: unknown) => void,
): Promise<void> {
  for (const hook of hooks) {
    if (!observe) {
      state.ctx = await hook(state.ctx);
      continue;
    }
    try {
      state.ctx = await hook(state.ctx);
    } catch (error) {
      observe(hook, error);
      throw error;
    }
    observe(hook);
  }
}

type HookObserver<T> = (phase: HookPhase) => ((hook: HookFunction<T>, error?: unknown) => void) | undefined;

function hookObserver<T>(calls: CallInstrumentation[]): HookObserver<T> {
  return (phase) => (hook, error) => {
    for (const call of calls) call.hook?.(phase, hook as HookFunction, error);
  };
}

function copyHttpResponse(http: HttpResponseMeta | undefined, response: HttpResponseMeta | undefined): void {
  if (!http || !response) return;
  if (http.status !== undefined) response.status = http.status;
  if (http.headers) response.headers = { ...response.headers, ...http.headers };
}

class ServiceHandleImpl<T> implements ServiceHandle<T> {
  private hookConfig: HookConfig<T> = {};
  private _publisher?: ChannelPublisher<unknown>;
  readonly schema: unknown;

  constructor(
    private readonly service: Partial<Service<T>>,
    private readonly path: string,
    private readonly app: MantleApplication,
    private readonly options: ResolvedServiceOptions,
  ) {
    this.schema = options.schema;
  }

  get methods(): string[] {
    return this.options.methods;
  }

  get publisher(): ChannelPublisher<unknown> | undefined {
    return this._publisher;
  }

  publish(publisher: ChannelPublisher<T>): this {
    this._publisher = publisher as ChannelPublisher<unknown>;
    return this;
  }

  hooks(config: HookConfig<T>): this {
    this.hookConfig = config;
    return this;
  }

  private makeContext(method: string, params?: ServiceParams, id?: Id, data?: Partial<T>): HookContext<T> {
    return {
      app: this.app,
      service: this.service,
      path: this.path,
      method,
      // Mirrors params.provider — the top-level field documented on HookContext (CLAUDE.md) and
      // already read by @mantlejs/logger's logRequest/logError hooks. Was previously never set
      // here at all, so every log record's `provider` field was silently `undefined` regardless
      // of actual transport — a confirmed bug, not a design choice; params.provider is the field
      // hooks are actually meant to (and, e.g. @mantlejs/auth's authenticate(), correctly do)
      // branch on for "was this an internal call", so both fields must always agree.
      provider: (params ?? {}).provider,
      params: params ?? {},
      id,
      data,
    };
  }

  private getPhaseHooks(phase: "before" | "after" | "error", method: string): HookFunction<T>[] {
    const phaseMap = this.hookConfig[phase] as Record<string, HookFunction<T>[] | undefined> | undefined;
    if (!phaseMap) return [];
    return [...(phaseMap["all"] ?? []), ...(phaseMap[method] ?? [])];
  }

  private async callServiceMethod(ctx: HookContext<T>): Promise<T | T[] | Paginated<T>> {
    if (!this.options.methods.includes(ctx.method)) {
      throw new MethodNotAllowed(`Method '${ctx.method}' is not allowed on service '${ctx.path}'`);
    }

    switch (ctx.method) {
      case "find": {
        const fn = this.service.find;
        if (typeof fn !== "function") throw new MethodNotAllowed(`Method 'find' is not implemented on service '${ctx.path}'`);
        return (fn as Service<T>["find"]).call(this.service, ctx.params);
      }
      case "create": {
        const fn = this.service.create;
        if (typeof fn !== "function") throw new MethodNotAllowed(`Method 'create' is not implemented on service '${ctx.path}'`);
        return (fn as Service<T>["create"]).call(this.service, ctx.data as Partial<T>, ctx.params);
      }
      case "get": {
        const fn = this.service.get;
        if (typeof fn !== "function") throw new MethodNotAllowed(`Method 'get' is not implemented on service '${ctx.path}'`);
        if (ctx.id === undefined) throw new BadRequest("'id' is required for get");
        return (fn as Service<T>["get"]).call(this.service, ctx.id, ctx.params);
      }
      case "update": {
        const fn = this.service.update;
        if (typeof fn !== "function") throw new MethodNotAllowed(`Method 'update' is not implemented on service '${ctx.path}'`);
        if (ctx.id === undefined) throw new BadRequest("'id' is required for update");
        return (fn as Service<T>["update"]).call(this.service, ctx.id, ctx.data as Partial<T>, ctx.params);
      }
      case "patch": {
        const fn = this.service.patch;
        if (typeof fn !== "function") throw new MethodNotAllowed(`Method 'patch' is not implemented on service '${ctx.path}'`);
        if (ctx.id === undefined) throw new BadRequest("'id' is required for patch");
        return (fn as Service<T>["patch"]).call(this.service, ctx.id, ctx.data as Partial<T>, ctx.params);
      }
      case "remove": {
        const fn = this.service.remove;
        if (typeof fn !== "function") throw new MethodNotAllowed(`Method 'remove' is not implemented on service '${ctx.path}'`);
        if (ctx.id === undefined) throw new BadRequest("'id' is required for remove");
        return (fn as Service<T>["remove"]).call(this.service, ctx.id, ctx.params);
      }
      default: {
        const customFn = (this.service as Record<string, unknown>)[ctx.method];
        if (typeof customFn === "function") {
          return (customFn as (data: Partial<T>, params: ServiceParams) => Promise<T | T[] | Paginated<T>>).call(
            this.service,
            ctx.data as Partial<T>,
            ctx.params,
          );
        }
        throw new MethodNotAllowed(`Method '${ctx.method}' is not a standard service method`);
      }
    }
  }

  private async runPipeline(
    method: string,
    params?: ServiceParams,
    id?: Id,
    data?: Partial<T>,
    options?: DispatchOptions,
  ): Promise<T | T[] | Paginated<T>> {
    const state = { ctx: this.makeContext(method, params, id, data) };
    const calls = startInstrumentation(this.app, state.ctx as HookContext);
    if (calls.length === 0) return this.executePipeline(state, method, options);

    const observe = hookObserver<T>(calls);
    // The first registered instrumentation is outermost.
    const run = calls.reduceRight<() => Promise<T | T[] | Paginated<T>>>(
      (inner, call) => () => call.run(inner),
      () => this.executePipeline(state, method, options, observe),
    );
    try {
      const result = await run();
      for (const call of calls) call.end(state.ctx as HookContext);
      return result;
    } catch (error) {
      for (const call of calls) call.end(state.ctx as HookContext, error);
      throw error;
    }
  }

  private async executePipeline(
    state: { ctx: HookContext<T> },
    method: string,
    options?: DispatchOptions,
    observe?: HookObserver<T>,
  ): Promise<T | T[] | Paginated<T>> {
    try {
      try {
        await runHookChain(this.getPhaseHooks("before", method), state, observe?.("before"));

        if (state.ctx.result === undefined) {
          state.ctx.result = await this.callServiceMethod(state.ctx);
        }

        await runHookChain(this.getPhaseHooks("after", method), state, observe?.("after"));

        const serviceEventName = SERVICE_EVENTS[method] ?? (this.options.events.includes(method) ? method : undefined);
        if (serviceEventName && state.ctx.event !== null) {
          this.app.emit("service:event", this.path, serviceEventName, state.ctx.result, state.ctx.params);
        }

        return state.ctx.result as T | T[] | Paginated<T>;
      } catch (error) {
        state.ctx.error = error instanceof Error ? error : new GeneralError(String(error));
        await runHookChain(this.getPhaseHooks("error", method), state, observe?.("error"));
        if (state.ctx.error) throw state.ctx.error;
        return state.ctx.result as T | T[] | Paginated<T>;
      }
    } finally {
      copyHttpResponse(state.ctx.http, options?.response);
    }
  }

  async find(params?: ServiceParams): Promise<T[] | Paginated<T>> {
    return this.runPipeline("find", params) as Promise<T[] | Paginated<T>>;
  }

  async get(id: Id, params?: ServiceParams): Promise<T> {
    return this.runPipeline("get", params, id) as Promise<T>;
  }

  async create(data: Partial<T>, params?: ServiceParams): Promise<T> {
    return this.runPipeline("create", params, undefined, data) as Promise<T>;
  }

  async update(id: Id, data: Partial<T>, params?: ServiceParams): Promise<T> {
    return this.runPipeline("update", params, id, data) as Promise<T>;
  }

  async patch(id: Id, data: Partial<T>, params?: ServiceParams): Promise<T> {
    return this.runPipeline("patch", params, id, data) as Promise<T>;
  }

  async remove(id: Id, params?: ServiceParams): Promise<T> {
    return this.runPipeline("remove", params, id) as Promise<T>;
  }

  async dispatch(
    method: string,
    data?: Partial<T>,
    id?: Id,
    params?: ServiceParams,
    options?: DispatchOptions,
  ): Promise<T | T[] | Paginated<T>> {
    return this.runPipeline(method, params, id, data, options);
  }

  describe(): ServiceDescriptor {
    const standardEvents = this.options.methods
      .map((method) => SERVICE_EVENTS[method])
      .filter((event): event is string => event !== undefined);
    const customEvents = this.options.events.filter((event) => !DEFAULT_EVENTS.includes(event));

    const service = this.service as { describe?: () => RepositoryCapabilities | undefined };
    const capabilities = typeof service.describe === "function" ? service.describe() : undefined;

    // Auth hooks (e.g. @mantlejs/auth authenticate()) mark themselves with an `authStrategy` property.
    const authRequired = (this.hookConfig.before?.all ?? []).some(
      (hook) => typeof (hook as { authStrategy?: unknown }).authStrategy === "string",
    );

    // Idempotency guards (e.g. @mantlejs/idempotency) mark themselves with the methods they protect.
    const before = (this.hookConfig.before ?? {}) as Record<string, HookFunction<T>[] | undefined>;
    const idempotentMethods = this.options.methods.filter((method) =>
      [...(before["all"] ?? []), ...(before[method] ?? [])].some((hook) => {
        const marker = (hook as { idempotentMethods?: unknown }).idempotentMethods;
        return Array.isArray(marker) && marker.includes(method);
      }),
    );

    return {
      path: this.path,
      methods: [...this.options.methods],
      events: [...standardEvents, ...customEvents],
      ...(this.schema !== undefined ? { schema: this.schema } : {}),
      ...(capabilities !== undefined ? { capabilities } : {}),
      authRequired,
      ...(idempotentMethods.length > 0 ? { idempotentMethods } : {}),
    };
  }
}

export class MantleApplicationImpl implements MantleApplication {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly _services = new Map<string, ServiceHandleImpl<any>>();
  private readonly _settings = new Map<string, unknown>();
  private readonly _emitter = new EventEmitter();

  constructor(private readonly _options: MantleOptions = {}) {
    void this._options;
  }

  on(event: string, listener: (...args: unknown[]) => void): this {
    this._emitter.on(event, listener as (...args: unknown[]) => void);
    return this;
  }

  off(event: string, listener: (...args: unknown[]) => void): this {
    this._emitter.off(event, listener as (...args: unknown[]) => void);
    return this;
  }

  emit(event: string, ...args: unknown[]): void {
    this._emitter.emit(event, ...args);
  }

  channel(name: string | string[]): MantleChannel {
    const factory = this.get<((name: string | string[]) => MantleChannel) | undefined>("__channelFactory");
    if (!factory) throw new GeneralError("Channels are not configured — use app.configure(socketio()) first");
    return factory(name);
  }

  publish<T = unknown>(publisher: ChannelPublisher<T>): this {
    this._settings.set("__globalPublisher", publisher as ChannelPublisher<unknown>);
    return this;
  }

  use<T = unknown>(path: string, service: Partial<Service<T>>, options: ServiceOptions = {}): this {
    const key = path.replace(/^\//, "");
    const handle = new ServiceHandleImpl<T>(service, key, this, {
      methods: options.methods ?? DEFAULT_METHODS,
      events: options.events ?? DEFAULT_EVENTS,
      schema: options.schema,
    });
    this._services.set(key, handle);
    this.get<Logger | undefined>("logger")?.debug("Service registered", { component: "mantle:core", path: key });
    return this;
  }

  service<T = unknown>(path: string): ServiceHandle<T> {
    const key = path.replace(/^\//, "");
    const handle = this._services.get(key);
    if (!handle) throw new NotFound(`Service '${key}' is not registered`);
    return handle as ServiceHandle<T>;
  }

  async batch(calls: BatchCall[], params?: ServiceParams, options?: BatchDispatchOptions): Promise<BatchResult[]> {
    if (!Array.isArray(calls)) {
      throw new BadRequest("Batch body must be an array of calls");
    }
    const maxSize = options?.maxSize ?? DEFAULT_MAX_BATCH_SIZE;
    if (calls.length > maxSize) {
      throw new BadRequest(`Batch of ${calls.length} calls exceeds the maximum of ${maxSize}`, undefined, undefined, "Split the batch into multiple requests of at most the maximum size");
    }
    const settled = await Promise.allSettled(calls.map((call) => this.dispatchBatchCall(call, params)));
    return settled.map((outcome) =>
      outcome.status === "fulfilled"
        ? { status: "success" as const, result: outcome.value }
        : { status: "error" as const, error: toBatchError(outcome.reason) },
    );
  }

  private async dispatchBatchCall(call: BatchCall, base?: ServiceParams): Promise<unknown> {
    if (call === null || typeof call !== "object") {
      throw new BadRequest("Each batch call must be an object with 'service' and 'method'");
    }
    if (typeof call.service !== "string" || call.service.length === 0) {
      throw new BadRequest("Batch call is missing 'service'");
    }
    if (typeof call.method !== "string" || !BATCH_METHODS.has(call.method)) {
      throw new BadRequest(`Batch call method must be one of: ${[...BATCH_METHODS].join(", ")}`);
    }
    const handle = this.service(call.service);
    const params: ServiceParams = { ...base, query: call.params?.query ?? {} };
    return handle.dispatch(call.method, call.data as Partial<unknown> | undefined, call.id, params);
  }

  configure(plugin: MantlePlugin): this {
    void plugin(this);
    return this;
  }

  set(key: string, value: unknown): this {
    this._settings.set(key, value);
    return this;
  }

  get<T = unknown>(key: string): T {
    return this._settings.get(key) as T;
  }

  async teardown(): Promise<void> {
    this.get<Logger | undefined>("logger")?.info("Application teardown", { component: "mantle:core" });
  }
}
