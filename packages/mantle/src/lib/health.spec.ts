import { afterEach, describe, expect, it, vi } from "vitest";
import { health, runHealthChecks } from "./health.js";
import { mantle } from "./mantle.js";
import type { HttpRouteHandler, HttpRouterLike, Logger } from "./types.js";

/** A router that records handlers, and a way to call one and capture the response. */
function fakeRouter() {
  const routes = new Map<string, HttpRouteHandler>();
  const router: HttpRouterLike = {
    get: (path, handler) => void routes.set(path, handler),
    post: () => undefined,
  };
  async function call(path: string): Promise<{ status: number; body: unknown }> {
    const handler = routes.get(path);
    if (!handler) throw new Error(`no route ${path}; have ${[...routes.keys()].join(", ")}`);
    const res = { status: 200, body: undefined as unknown };
    await handler(
      { protocol: "http", query: {}, headers: {}, get: () => undefined },
      {
        status(code) {
          res.status = code;
          return this;
        },
        json(body) {
          res.body = body;
        },
        redirect: () => undefined,
      },
      () => undefined,
    );
    return res;
  }
  return { router, routes, call };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("health()", () => {
  it("requires an HTTP transport", () => {
    expect(() => mantle().configure(health())).toThrow(/requires an HTTP transport/);
  });

  it("mounts /health/live and /health/ready by default, or under a custom path", () => {
    const a = fakeRouter();
    mantle().set("http:router", a.router).configure(health());
    expect([...a.routes.keys()]).toEqual(["/health/live", "/health/ready"]);

    const b = fakeRouter();
    mantle()
      .set("http:router", b.router)
      .configure(health({ path: "/_status/" }));
    expect([...b.routes.keys()]).toEqual(["/_status/live", "/_status/ready"]);
  });

  it("answers /live with 200 pass without running checks", async () => {
    const { router, call } = fakeRouter();
    const check = vi.fn();
    mantle()
      .set("http:router", router)
      .configure(health({ checks: { db: check } }));
    expect(await call("/health/live")).toEqual({ status: 200, body: { status: "pass" } });
    expect(check).not.toHaveBeenCalled();
  });

  it("answers /ready with 200 and each check's result when all pass", async () => {
    const { router, call } = fakeRouter();
    mantle()
      .set("http:router", router)
      .configure(health({ checks: { db: async () => undefined, cache: () => "PONG" } }));
    const res = await call("/health/ready");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: "pass",
      checks: {
        db: { status: "pass", durationMs: expect.any(Number) },
        cache: { status: "pass", durationMs: expect.any(Number) },
      },
    });
  });

  it("answers /ready with 200 when there are no checks", async () => {
    const { router, call } = fakeRouter();
    mantle().set("http:router", router).configure(health());
    expect(await call("/health/ready")).toEqual({ status: 200, body: { status: "pass", checks: {} } });
  });

  it("answers /ready with 503 when any check fails, logging the error but not returning it", async () => {
    const { router, call } = fakeRouter();
    const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    mantle()
      .set("http:router", router)
      .set("logger", logger)
      .configure(
        health({
          checks: {
            db: () => Promise.reject(new Error("connect ECONNREFUSED 10.0.0.5:5432")),
            cache: async () => undefined,
          },
        }),
      );
    const res = await call("/health/ready");
    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      status: "fail",
      checks: {
        db: { status: "fail", durationMs: expect.any(Number), error: "error" },
        cache: { status: "pass", durationMs: expect.any(Number) },
      },
    });
    expect(JSON.stringify(res.body)).not.toContain("10.0.0.5");
    expect(logger.warn).toHaveBeenCalledWith("Health check failed", {
      component: "mantle:health",
      check: "db",
      message: "connect ECONNREFUSED 10.0.0.5:5432",
    });
  });
});

describe("runHealthChecks()", () => {
  it("treats a synchronous throw as a failure", async () => {
    const result = await runHealthChecks({
      sync: () => {
        throw new Error("boom");
      },
    });
    expect(result).toMatchObject({ status: "fail", checks: { sync: { status: "fail", error: "error" } } });
  });

  it("fails a check that outlives the timeout", async () => {
    vi.useFakeTimers();
    const pending = runHealthChecks({ slow: () => new Promise(() => undefined), fast: () => undefined }, 50);
    await vi.advanceTimersByTimeAsync(50);
    expect(await pending).toMatchObject({
      status: "fail",
      checks: { slow: { status: "fail", error: "timeout" }, fast: { status: "pass" } },
    });
  });

  it("runs checks in parallel, so the timeout bounds the whole probe", async () => {
    vi.useFakeTimers();
    const slow = () => new Promise((resolve) => setTimeout(resolve, 40));
    const pending = runHealthChecks({ a: slow, b: slow, c: slow }, 50);
    await vi.advanceTimersByTimeAsync(40);
    expect((await pending).status).toBe("pass");
  });
});
