import { GeneralError } from "./errors.js";
import type { HttpRouterLike, Logger, MantleApplication, MantlePlugin } from "./types.js";

/** A readiness check: resolves when the dependency is usable, throws (or rejects) when it isn't. */
export type HealthCheck = () => Promise<unknown> | unknown;

export interface HealthOptions {
  /** Readiness checks by name, e.g. `{ db: () => notes.ping() }`. They run in parallel on every readiness probe. */
  checks?: Record<string, HealthCheck>;
  /** Per-check timeout in milliseconds; a check still pending then fails. Default 1000. */
  timeoutMs?: number;
  /** Path prefix for the two endpoints. Default `"/health"`, serving `/health/live` and `/health/ready`. */
  path?: string;
}

export type HealthStatus = "pass" | "fail";

/** One check's outcome in a readiness response. */
export interface HealthCheckResult {
  status: HealthStatus;
  durationMs: number;
  /**
   * Why the check failed — `"timeout"` or `"error"`, never the error's message, which can carry hostnames or
   * connection strings. The full error goes to the app's logger.
   */
  error?: "timeout" | "error";
}

/** The body of `/health/live` and `/health/ready`, loosely following `draft-inadarei-api-health-check`. */
export interface HealthResponse {
  status: HealthStatus;
  checks?: Record<string, HealthCheckResult>;
}

const DEFAULT_TIMEOUT_MS = 1000;

/**
 * Liveness and readiness endpoints for load balancers and orchestrators (Cloud Run, Kubernetes, ECS):
 *
 * - `GET /health/live` → 200 while the process can answer at all.
 * - `GET /health/ready` → 200 when every check passes, else 503, with each check's status and duration.
 *
 * Configure it after the HTTP transport — it mounts raw routes through `"http:router"`, so health probes never run
 * hooks, authentication, or rate limits.
 *
 * ```ts
 * app.configure(express()).configure(health({ checks: { db: () => notes.ping() } }));
 * ```
 */
export function health(options: HealthOptions = {}): MantlePlugin {
  return (app: MantleApplication): void => {
    const router = app.get<HttpRouterLike | undefined>("http:router");
    if (!router) {
      throw new GeneralError("health() requires an HTTP transport — configure express(), koa(), or http() first");
    }
    const base = (options.path ?? "/health").replace(/\/+$/, "");

    router.get(`${base}/live`, (_req, res) => {
      res.status(200).json({ status: "pass" } satisfies HealthResponse);
    });

    router.get(`${base}/ready`, async (_req, res) => {
      const result = await runHealthChecks(options.checks ?? {}, options.timeoutMs ?? DEFAULT_TIMEOUT_MS, app);
      res.status(result.status === "pass" ? 200 : 503).json(result);
    });
  };
}

/** Run `checks` in parallel, each bounded by `timeoutMs`. Exported for transports and tests that probe directly. */
export async function runHealthChecks(
  checks: Record<string, HealthCheck>,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  app?: MantleApplication,
): Promise<HealthResponse> {
  const entries = await Promise.all(
    Object.entries(checks).map(async ([name, check]) => [name, await runCheck(name, check, timeoutMs, app)] as const),
  );
  const results = Object.fromEntries(entries);
  const status = entries.every(([, result]) => result.status === "pass") ? "pass" : "fail";
  return { status, checks: results };
}

const TIMED_OUT = Symbol("timeout");

async function runCheck(
  name: string,
  check: HealthCheck,
  timeoutMs: number,
  app: MantleApplication | undefined,
): Promise<HealthCheckResult> {
  const started = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs);
  });
  try {
    // `Promise.resolve().then(check)` turns a synchronous throw into a rejection too.
    const outcome = await Promise.race([Promise.resolve().then(check), timeout]);
    const durationMs = Math.round(performance.now() - started);
    if (outcome === TIMED_OUT) {
      logFailure(app, name, `Timed out after ${timeoutMs} ms`);
      return { status: "fail", durationMs, error: "timeout" };
    }
    return { status: "pass", durationMs };
  } catch (err) {
    logFailure(app, name, err instanceof Error ? err.message : String(err));
    return { status: "fail", durationMs: Math.round(performance.now() - started), error: "error" };
  } finally {
    clearTimeout(timer);
  }
}

function logFailure(app: MantleApplication | undefined, check: string, message: string): void {
  app?.get<Logger | undefined>("logger")?.warn("Health check failed", { component: "mantle:health", check, message });
}
