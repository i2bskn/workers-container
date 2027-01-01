/**
 * [contract] The behavior that users may rely on (see "Stability" in README.md). If the implementation is replaced,
 * these tests must pass unchanged, so they do not depend on check intervals, the number of starts, or the logs.
 */
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import * as entry from "../src/index.js";
import type {
  ContainerContext,
  ContainerHandler,
  ContainerHandlerOptions,
  ContainerStartOptions,
} from "../src/index.js";
import { FakeContainer, IMAGE, OLD_IMAGE, READINESS_PATH, baseOptions, fakeContext, get, settle } from "./fake.js";

const { createContainerHandler } = entry;

function setup(options: Partial<ContainerHandlerOptions> = {}, prepare?: (container: FakeContainer) => void) {
  const container = new FakeContainer();
  prepare?.(container);
  const { ctx, blocked } = fakeContext(container);
  return { container, blocked, handler: createContainerHandler(ctx, { ...baseOptions, ...options }) };
}

const statuses = (responses: Response[]) => [...new Set(responses.map((r) => r.status))];

function expectNotDelivered(response: Response) {
  expect(response.status).toBe(503);
  expect(response.headers.get("X-Container-Delivery")).toBe("not-delivered");
  expect(response.headers.get("Retry-After")).toMatch(/^\d+$/);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  // A timer left behind would keep the Durable Object in memory.
  const timers = vi.getTimerCount();
  vi.useRealTimers();
  vi.restoreAllMocks();
  expect(timers).toBe(0);
});

describe("[contract] start", () => {
  it("starts once for 50 concurrent requests, and again after the container stopped", async () => {
    const { container, handler } = setup();
    const first = await settle(Promise.all(Array.from({ length: 50 }, () => handler.fetch(get()))));
    expect(statuses(first.value)).toEqual([200]);
    expect(container.count("start")).toBe(1);

    container.exit();
    const early = handler.fetch(get());
    await vi.advanceTimersByTimeAsync(100);
    expect(container.running).toBe(true);
    const late = handler.fetch(get());
    const second = await settle(Promise.all([early, late]));
    expect(statuses(second.value)).toEqual([200]);
    expect(container.count("start")).toBe(2);
    expect(container.forwarded).toHaveLength(52);
  });

  it("answers 503 to everyone waiting when the start fails, and starts again on the next request", async () => {
    const { container, handler } = setup({}, (c) => {
      c.exits = Array.from({ length: 100 }, () => 10);
    });
    const failed = await settle(Promise.all(Array.from({ length: 50 }, () => handler.fetch(get()))));
    failed.value.forEach(expectNotDelivered);
    expect(container.forwarded).toHaveLength(0);

    container.exits = [];
    expect((await settle(handler.fetch(get()))).value.status).toBe(200);
  });

  it("joins a container that is already running when start() throws", async () => {
    const { container, handler } = setup({}, (c) => {
      c.startError = () => {
        c.preset(IMAGE);
      };
    });
    expect((await settle(handler.fetch(get()))).value.status).toBe(200);
    expect(container.starts).toHaveLength(0);
    expect(container.count("start")).toBe(1);
  });

  it("answers 503 at once when start() throws and nothing is running", async () => {
    const { container, handler } = setup({}, (c) => {
      c.startError = () => {
        throw new TypeError("unknown instance type");
      };
    });
    const { value, ms } = await settle(handler.fetch(get()));
    expectNotDelivered(value);
    expect(ms).toBe(0);
    expect(container.count("start")).toBe(1);
  });

  it("sets the inactivity timeout right after start() and when created with a running container", async () => {
    const started = setup({ inactivityTimeoutMs: 1_234 });
    expect(started.blocked).toHaveLength(0);
    await settle(started.handler.fetch(get()));
    expect(started.container.timeouts).toEqual([1_234]);
    expect(started.container.calls.slice(0, 2)).toEqual(["start", "setInactivityTimeout"]);

    const recreated = setup({ inactivityTimeoutMs: 1_234 }, (c) => {
      c.preset(IMAGE);
    });
    expect(recreated.blocked).toHaveLength(1);
    expect(recreated.container.timeouts).toEqual([1_234]);
  });
});

describe("[contract] replacement", () => {
  it("replaces an outdated image with SIGTERM, stop, and start, and holds requests meanwhile", async () => {
    const { container, handler } = setup({}, (c) => {
      c.preset(OLD_IMAGE);
    });
    const early = handler.fetch(get("/early"));
    await vi.advanceTimersByTimeAsync(100);
    const draining = handler.fetch(get("/draining"));
    await vi.advanceTimersByTimeAsync(200);
    const starting = handler.fetch(get("/starting"));
    const { value } = await settle(Promise.all([early, draining, starting]));
    expect(statuses(value)).toEqual([200]);
    expect(container.calls.filter((c) => c !== "inspect" && c !== "setInactivityTimeout")).toEqual([
      "signal:15",
      "start",
    ]);
    expect(container.image).toBe(IMAGE);
    expect(container.starts[0]).toMatchObject({ image: IMAGE, enableInternet: true });
  });

  it("replaces an outdated container without waiting until it is ready", async () => {
    const { container, handler } = setup({}, (c) => {
      c.preset(OLD_IMAGE, {}, { readyMs: Infinity });
    });
    const { value, ms } = await settle(handler.fetch(get()));
    expect(value.status).toBe(200);
    expect(ms).toBeLessThan(30_000); // startupTimeoutMs
    expect(container.image).toBe(IMAGE);
  });

  it("destroys a container that ignores SIGTERM after drainTimeoutMs", async () => {
    const { container, handler } = setup({ drainTimeoutMs: 3_050 }, (c) => {
      c.preset(OLD_IMAGE);
      c.termMs = Infinity;
    });
    const response = handler.fetch(get());
    await vi.advanceTimersByTimeAsync(3_049);
    expect(container.count("destroy")).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(container.count("destroy")).toBe(1);
    expect((await settle(response)).value.status).toBe(200);
    expect(container.image).toBe(IMAGE);
  });

  it("still waits for drainTimeoutMs when signal() throws", async () => {
    const { container, handler } = setup({ drainTimeoutMs: 1_000 }, (c) => {
      c.preset(OLD_IMAGE);
      c.signalError = new Error("not running");
    });
    const response = handler.fetch(get());
    await vi.advanceTimersByTimeAsync(999);
    expect(container.count("destroy")).toBe(0);
    expect((await settle(response)).value.status).toBe(200);
    expect(container.count("destroy")).toBe(1);
    expect(container.image).toBe(IMAGE);
  });

  it.each([
    ["differs", { rev: "r1" }],
    ["is missing", {}],
  ])("replaces the same image when the revision %s", async (_name, labels) => {
    const { container, handler } = setup({ revision: "r2" }, (c) => {
      c.preset(IMAGE, labels);
    });
    expect((await settle(handler.fetch(get()))).value.status).toBe(200);
    expect(container.starts.map((s) => s.labels)).toEqual([{ rev: "r2" }]);
  });

  it("keeps a container with the same image and revision, and compares only the image without one", async () => {
    for (const revision of ["r1", undefined]) {
      const { container, handler } = setup({ revision }, (c) => {
        c.preset(IMAGE, { rev: "r1" });
      });
      expect((await settle(handler.fetch(get()))).value.status).toBe(200);
      expect(container.calls).not.toContain("signal:15");
      expect(container.starts).toHaveLength(0);
    }
  });
});

describe("[contract] forwarding", () => {
  it("keeps the host, path, query, method, headers, and body, and overwrites X-Forwarded-Proto and -Host", async () => {
    const { container, handler } = setup();
    const request = new Request("https://tenant.example.test:8443/a%2Fb/%E3%81%82?q=1&q=%2F", {
      method: "PUT",
      headers: {
        "X-Forwarded-Proto": "gopher",
        "X-Forwarded-Host": "evil.example.test",
        "X-Forwarded-For": "192.0.2.1",
        "X-Custom": "kept",
      },
      body: "payload",
    });
    await settle(handler.fetch(request));
    const sent = container.forwarded[0]?.request;
    expect(sent?.url).toBe("http://tenant.example.test:8443/a%2Fb/%E3%81%82?q=1&q=%2F");
    expect(sent?.method).toBe("PUT");
    expect(await sent?.text()).toBe("payload");
    expect(Object.fromEntries(sent?.headers ?? [])).toMatchObject({
      "x-forwarded-proto": "https",
      "x-forwarded-host": "tenant.example.test:8443",
      "x-forwarded-for": "192.0.2.1",
      "x-custom": "kept",
    });
    expect(new Set(container.ports)).toEqual(new Set([8080]));
  });

  it("returns a redirect of the application as it is", async () => {
    const redirect = new Response(null, { status: 302, headers: { Location: "https://elsewhere.example.test/" } });
    const { container, handler } = setup({}, (c) => {
      c.app = () => redirect;
    });
    expect((await settle(handler.fetch(new Request("http://api.example.test/")))).value).toBe(redirect);
    expect(container.forwarded[0]?.redirect).toBe("manual");
    expect(container.forwarded[0]?.request.headers.get("X-Forwarded-Proto")).toBe("http");
  });

  it("answers 502 without a retry when forwarding fails, and checks readiness on the next request", async () => {
    const { container, handler } = setup();
    await settle(handler.fetch(get()));
    container.app = () => Promise.reject(new Error("connection reset"));
    const probes = container.probes.length;

    const { value } = await settle(handler.fetch(new Request("https://api.example.test/", { method: "POST" })));
    expect(value.status).toBe(502);
    expect(value.headers.get("X-Container-Delivery")).toBe("unknown");
    expect(value.headers.get("Cache-Control")).toBe("no-store");
    expect(container.forwarded).toHaveLength(2);
    expect(container.probes).toHaveLength(probes);

    container.app = () => new Response("app");
    expect((await settle(handler.fetch(get()))).value.status).toBe(200);
    expect(container.probes).toHaveLength(probes + 1);
  });

  it("does not check readiness again when the client disconnected", async () => {
    const { container, handler } = setup();
    await settle(handler.fetch(get()));
    const probes = container.probes.length;
    const controller = new AbortController();
    container.app = () => {
      controller.abort();
      return Promise.reject(new Error("aborted"));
    };
    await settle(handler.fetch(new Request("https://api.example.test/", { signal: controller.signal })));
    container.app = () => new Response("app");
    await settle(handler.fetch(get()));
    expect(container.probes).toHaveLength(probes);
  });

  it.each([500, 502, 503])("returns a %i of the application without restarting or checking again", async (status) => {
    const { container, handler } = setup();
    await settle(handler.fetch(get()));
    const calls = container.calls.length;
    const probes = container.probes.length;
    container.app = () => new Response("from app", { status });
    for (let i = 0; i < 2; i++) {
      const { value } = await settle(handler.fetch(get()));
      expect(value.status).toBe(status);
      expect(await value.text()).toBe("from app");
      expect(value.headers.has("X-Container-Delivery")).toBe(false);
    }
    expect(container.calls).toHaveLength(calls);
    expect(container.probes).toHaveLength(probes);
  });
});

describe("[contract] slow applications", () => {
  it("waits for the application without a time limit", async () => {
    const { container, handler } = setup({}, (c) => {
      c.app = () => new Promise((resolve) => setTimeout(resolve, 1_000_000, new Response("late")));
    });
    const { value } = await settle(handler.fetch(get()), 1_100_000);
    expect(await value.text()).toBe("late");
    expect(container.forwarded).toHaveLength(1);
  });
});

describe("[contract] errors and types", () => {
  it("keeps secrets, error messages, and image names out of responses and logs", async () => {
    const secret = "s3cret-value";
    const startOptions = { enableInternet: true, env: { TOKEN: secret } };
    const boom = () => Promise.reject(new Error(secret));
    const scenarios: ((c: FakeContainer) => Partial<ContainerHandlerOptions> | undefined)[] = [
      () => ({ startOptions: boom }),
      (c) => void (c.startError = () => { throw new Error(secret); }), // prettier-ignore
      (c) => void (c.exits = Array.from({ length: 100 }, () => 10)),
      (c) => void (c.app = boom),
      (c) => void (c.readiness = () => new Response(secret, { status: 500 })),
      (c) => void (c.onInspect = boom),
      (c) => void (c.onSetInactivityTimeout = boom),
      (c) => {
        c.preset(OLD_IMAGE);
        c.termMs = Infinity;
        c.onDestroy = boom;
        return undefined;
      },
      (c) => {
        c.preset(OLD_IMAGE);
        return undefined;
      },
    ];
    const seen: string[] = [];
    for (const scenario of scenarios) {
      const container = new FakeContainer();
      const overrides = scenario(container);
      const handler = createContainerHandler(fakeContext(container).ctx, {
        ...baseOptions,
        startOptions,
        ...overrides,
      });
      const { value } = await settle(handler.fetch(get(`/?token=${secret}`)));
      seen.push(JSON.stringify([...value.headers]), await value.text());
    }
    seen.push(...vi.mocked(console.log).mock.calls.flat().map(String));
    for (const text of seen) {
      expect(text).not.toContain(secret);
      expect(text).not.toContain("sha256");
      expect(text).not.toContain("example.test");
    }
  });

  it("exports only the documented names and types", () => {
    expect(Object.keys(entry)).toEqual(["createContainerHandler"]);
    expectTypeOf(createContainerHandler).toEqualTypeOf<
      (ctx: ContainerContext, options: ContainerHandlerOptions) => ContainerHandler
    >();
    expectTypeOf<ContainerHandler>().toEqualTypeOf<{ fetch(request: Request): Promise<Response> }>();
    expectTypeOf<ContainerStartOptions>().toEqualTypeOf<{
      enableInternet: boolean;
      instance?: string | { vcpu: number; memoryMib: number; diskMb: number };
      env?: Record<string, string>;
      entrypoint?: string[];
    }>();
    expectTypeOf<ContainerHandlerOptions>().toEqualTypeOf<{
      image: string;
      port: number;
      readinessPath: string;
      startOptions: ContainerStartOptions | (() => ContainerStartOptions | Promise<ContainerStartOptions>);
      revision?: string;
      inactivityTimeoutMs?: number;
      startupTimeoutMs?: number;
      drainTimeoutMs?: number;
    }>();
    expectTypeOf<DurableObjectState>().toExtend<ContainerContext>();
  });

  it("works with the defaults when every optional value is omitted", async () => {
    const { container, handler } = setup({}, (c) => {
      c.preset(OLD_IMAGE);
      c.termMs = Infinity;
      c.readyMs = Infinity;
    });
    const response = handler.fetch(get());
    await vi.advanceTimersByTimeAsync(9_999);
    expect(container.count("destroy")).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(container.count("destroy")).toBe(1);
    expect(container.timeouts).toEqual([600_000, 600_000]);
    await vi.advanceTimersByTimeAsync(29_990);
    expect(container.count("signal:15")).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(container.count("signal:15")).toBe(2);
    expectNotDelivered((await settle(response)).value);
  });

  it("calls a startOptions function only when the container starts", async () => {
    const startOptions = vi.fn(() => Promise.resolve({ enableInternet: false }));
    const { container, handler } = setup({ startOptions, revision: "r1" });
    await settle(handler.fetch(get()));
    await settle(handler.fetch(get()));
    expect(startOptions).toHaveBeenCalledTimes(1);
    expect(container.starts).toHaveLength(1);
  });

  it("passes the start options as they are, and puts only the revision in the labels", async () => {
    const startOptions = { enableInternet: false, instance: "basic", env: { A: "1" }, entrypoint: ["/app"] };
    for (const [revision, labels] of [
      ["r1", { rev: "r1" }],
      [undefined, undefined],
    ] as const) {
      const { container, handler } = setup({ startOptions, revision });
      await settle(handler.fetch(get()));
      expect(container.starts).toStrictEqual([{ image: IMAGE, labels, ...startOptions }]);
    }
  });

  it.each<[string, Partial<ContainerHandlerOptions>]>([
    ["empty image", { image: "" }],
    ["port 0", { port: 0 }],
    ["port 65536", { port: 65_536 }],
    ["fractional port", { port: 80.5 }],
    ["relative readinessPath", { readinessPath: "health" }],
    ["empty revision", { revision: "" }],
    ["revision over 64 bytes", { revision: "あ".repeat(22) }],
    ["revision of 65 bytes", { revision: "a".repeat(65) }],
    ["C0 control character in revision", { revision: "a\nb" }],
    ["C1 control character in revision", { revision: "a\u0085b" }],
    ["lone surrogate in revision", { revision: "a\ud800" }],
    ["inactivityTimeoutMs 999", { inactivityTimeoutMs: 999 }],
    ["inactivityTimeoutMs over 6 hours", { inactivityTimeoutMs: 21_600_001 }],
    ["startupTimeoutMs 999", { startupTimeoutMs: 999 }],
    ["startupTimeoutMs over 2 minutes", { startupTimeoutMs: 120_001 }],
    ["drainTimeoutMs -1", { drainTimeoutMs: -1 }],
    ["drainTimeoutMs over 1 minute", { drainTimeoutMs: 60_001 }],
    ["NaN", { startupTimeoutMs: NaN }],
  ])("throws on creation for an invalid option: %s", (_name, options) => {
    expect(() => setup(options)).toThrow();
  });

  it("accepts the limits of each range and ignores unknown options", () => {
    const low = { port: 1, inactivityTimeoutMs: 1_000, startupTimeoutMs: 1_000, drainTimeoutMs: 0, revision: "a" };
    const high = { port: 65_535, inactivityTimeoutMs: 21_600_000, startupTimeoutMs: 120_000, drainTimeoutMs: 60_000 };
    expect(() => setup(low)).not.toThrow();
    expect(() => setup({ ...high, revision: "a".repeat(64) })).not.toThrow();
    expect(() => setup({ unknown: true } as Partial<ContainerHandlerOptions>)).not.toThrow();
  });
});

describe("[contract] readiness", () => {
  it.each([10_000, 0])("stops a container that never becomes ready, with drainTimeoutMs %i", async (drainTimeoutMs) => {
    const { container, handler } = setup({ startupTimeoutMs: 5_000, drainTimeoutMs }, (c) => {
      c.readiness = () => new Response(null, { status: 503 });
    });
    const { value, ms } = await settle(handler.fetch(get()));
    expectNotDelivered(value);
    expect(ms).toBeGreaterThanOrEqual(5_000);
    expect(ms).toBeLessThan(7_000);
    expect(container.running).toBe(false);

    container.readiness = () => new Response("ok");
    expect((await settle(handler.fetch(get()))).value.status).toBe(200);
    expect(container.count("start")).toBe(2);
  });

  it("checks readiness with GET and Host: container, and accepts only 2xx", async () => {
    const answers = [500, 404, 302, 204];
    const { container, handler } = setup({}, (c) => {
      c.readyMs = 0;
      c.readiness = () => new Response(null, { status: answers.shift() ?? 200 });
    });
    expect((await settle(handler.fetch(get()))).value.status).toBe(200);
    expect(container.probes).toHaveLength(4);
    for (const probe of container.probes) {
      expect(probe).toMatchObject({ url: `http://container${READINESS_PATH}`, method: "GET", redirect: "manual" });
    }
  });

  it("does not touch the storage of the Durable Object", async () => {
    // fakeContext() throws on any member other than container and blockConcurrencyWhile.
    const { ctx } = fakeContext(new FakeContainer());
    expect(() => (ctx as unknown as DurableObjectState).storage).toThrow("must not be used");
    expect((await settle(createContainerHandler(ctx, baseOptions).fetch(get()))).value.status).toBe(200);
  });
});
