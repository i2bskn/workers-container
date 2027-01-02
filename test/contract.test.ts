/**
 * [contract] The behavior that users may rely on (see "Stability" in README.md). If the implementation is replaced,
 * these tests must pass unchanged, so they do not depend on check intervals, the number of starts, or the logs.
 */
import type { DurableObject } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import * as entry from "../src/index.js";
import type {
  ContainerContext,
  ContainerHandler,
  ContainerHandlerOptions,
  ContainerNamespace,
  ContainerStartOptions,
} from "../src/index.js";
import {
  CHOICE_MS,
  FakeApp,
  FakeContainer,
  IMAGE,
  OLD_IMAGE,
  ORDERS,
  READINESS_PATH,
  ask,
  fakeContext,
  get,
  hang,
  post,
  sequence,
  settle,
  setupWith,
  sleep,
  traffic,
  versionedApp,
  type Answer,
} from "./fake.js";

const { createContainerHandler } = entry;

const statuses = (responses: Response[]) => [...new Set(responses.map((r) => r.status))];

function expectNotDelivered(response: Response) {
  expect(response.status).toBe(503);
  expect(response.headers.get("X-Container-Delivery")).toBe("not-delivered");
  expect(response.headers.get("Retry-After")).toMatch(/^\d+$/);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  // Nothing else about the inside is told.
  expect([...response.headers.keys()].sort()).toEqual([
    "cache-control",
    "content-type",
    "retry-after",
    "x-container-delivery",
  ]);
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(async () => {
  // A timer left behind would keep the Durable Object in memory.
  // An inspect() that no request waits for can still be under way.
  await vi.advanceTimersByTimeAsync(CHOICE_MS);
  const timers = vi.getTimerCount();
  vi.useRealTimers();
  vi.restoreAllMocks();
  expect(timers).toBe(0);
});

describe.each(ORDERS)("[contract] start (%s)", (updateOrder) => {
  const setup = setupWith({ updateOrder });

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
    expect(ms).toBeLessThanOrEqual(CHOICE_MS);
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

describe("[contract] stop-first replacement", () => {
  const setup = setupWith({ updateOrder: "stop-first" });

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
      c.inspectMs = 0;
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

  it("works with the defaults for the timeouts", async () => {
    const { container, handler } = setup({}, (c) => {
      c.inspectMs = 0;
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
    expect(container.starts.map((s) => s.labels?.rev)).toEqual(["r2"]);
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

describe.each(ORDERS)("[contract] forwarding (%s)", (updateOrder) => {
  const setup = setupWith({ updateOrder });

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

describe.each(ORDERS)("[contract] slow applications (%s)", (updateOrder) => {
  const setup = setupWith({ updateOrder });

  it("waits for the application without a time limit", async () => {
    const { container, handler } = setup({}, (c) => {
      c.app = () => new Promise((resolve) => setTimeout(resolve, 1_000_000, new Response("late")));
    });
    const { value } = await settle(handler.fetch(get()), 1_100_000);
    expect(await value.text()).toBe("late");
    expect(container.forwarded).toHaveLength(1);
  });
});

describe.each(ORDERS)("[contract] errors and types (%s)", (updateOrder) => {
  const setup = setupWith({ updateOrder });

  it("keeps secrets, error messages, and image names out of responses and logs", async () => {
    const secret = "s3cret-value";
    const startOptions = { enableInternet: true, env: { TOKEN: secret } };
    const boom = () => Promise.reject(new Error(secret));
    const scenarios: ((c: FakeContainer, app: FakeApp) => Partial<ContainerHandlerOptions> | undefined)[] = [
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
      (_c, app) => void (app.onStandby = boom),
      (_c, app) => void (app.onStandby = () => Promise.resolve(new Response(secret))),
      (_c, app) => {
        app.standby.preset(IMAGE);
        app.standby.app = boom;
        return undefined;
      },
    ];
    const seen: string[] = [];
    for (const scenario of scenarios) {
      const app = new FakeApp();
      const overrides = scenario(app.entry, app);
      const handler = app.deploy({ startOptions, updateOrder, ...overrides });
      const { value } = await settle(handler.fetch(get(`/?token=${secret}`)));
      seen.push(JSON.stringify([...value.headers]), await value.text());
    }
    await vi.advanceTimersByTimeAsync(120_000);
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
      namespace: ContainerNamespace;
      updateOrder?: "start-first" | "stop-first";
      port: number;
      readinessPath: string;
      startOptions: ContainerStartOptions | (() => ContainerStartOptions | Promise<ContainerStartOptions>);
      revision?: string;
      inactivityTimeoutMs?: number;
      startupTimeoutMs?: number;
      drainTimeoutMs?: number;
    }>();
    expectTypeOf<ContainerNamespace>().toEqualTypeOf<{
      getByName(name: string): { fetch(request: Request): Promise<Response> };
    }>();
    expectTypeOf<DurableObjectState>().toExtend<ContainerContext>();
    expectTypeOf<DurableObjectNamespace>().toExtend<ContainerNamespace>();
  });

  it("works with the defaults for the timeouts when nothing ran before", async () => {
    const { container, handler } = setup({}, (c) => {
      c.inspectMs = 0;
      c.termMs = Infinity;
      c.readyMs = Infinity;
    });
    const response = handler.fetch(get());
    await vi.advanceTimersByTimeAsync(29_990);
    expect(container.timeouts).toEqual([600_000]);
    expect(container.count("signal:15")).toBe(0);
    await vi.advanceTimersByTimeAsync(9_990);
    expect([container.count("signal:15"), container.count("destroy")]).toEqual([1, 0]);
    await vi.advanceTimersByTimeAsync(1_010);
    expect(container.count("destroy")).toBe(1);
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

  it("passes the start options as they are, and puts only the revision and the start time in the labels", async () => {
    const startOptions = { enableInternet: false, instance: "basic", env: { A: "1" }, entrypoint: ["/app"] };
    for (const [revision, labels] of [
      ["r1", { rev: "r1" }],
      [undefined, {}],
    ] as const) {
      const { container, handler } = setup({ startOptions, revision });
      const at = String(Date.now());
      await settle(handler.fetch(get()));
      expect(container.starts).toStrictEqual([{ image: IMAGE, labels: { ...labels, at }, ...startOptions }]);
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
    ["missing namespace", { namespace: undefined }],
    ["namespace without getByName", { namespace: {} as ContainerNamespace }],
    ["unknown updateOrder", { updateOrder: "restart" as "stop-first" }],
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

describe.each(ORDERS)("[contract] readiness (%s)", (updateOrder) => {
  const setup = setupWith({ updateOrder });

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
    // fakeContext() throws on any member other than id, container, and blockConcurrencyWhile.
    const { ctx } = fakeContext(new FakeContainer());
    expect(() => (ctx as unknown as DurableObjectState).storage).toThrow("must not be used");
    expect((await settle(setup().handler.fetch(get()))).value.status).toBe(200);
  });
});

const summary = (answers: Answer[]) => ({
  statuses: sequence(answers.map((a) => a.status)),
  bodies: sequence(answers.map((a) => a.body)),
  held: answers.some((a) => a.ms > CHOICE_MS),
});

describe("[contract] start-first replacement", () => {
  it("answers with the old version until the new one is ready, without a wait or an error", async () => {
    const app = versionedApp();
    app.deploy({ revision: "v1" });
    await ask(app);
    app.deploy({ revision: "v2" });
    expect(summary(await traffic(app, 3_000))).toEqual({ statuses: [200], bodies: ["v1", "v2"], held: false });
    expect(app.running).toBe(1);
  });

  it("goes back to the old version without starting it again when the new one does not start", async () => {
    const app = versionedApp();
    app.deploy({ revision: "v1" });
    await ask(app);
    app.standby.readiness = () => new Response(null, { status: 500 });
    app.deploy({ revision: "v2", startupTimeoutMs: 5_000 });
    const broken = await traffic(app, 10_000);
    app.deploy({ revision: "v1" });
    const restored = await traffic(app, 3_000);
    expect(summary([...broken, ...restored])).toEqual({ statuses: [200], bodies: ["v1"], held: false });
    expect(app.entry.starts).toHaveLength(1);
    expect(app.entry.count("signal:15")).toBe(0);
    expect(app.running).toBe(1);
  });

  it("replaces a container that has no start time in its labels without an interruption", async () => {
    const app = versionedApp();
    app.entry.preset(IMAGE, { rev: "v1" });
    app.deploy({ revision: "v2" });
    expect(summary(await traffic(app, 3_000))).toEqual({ statuses: [200], bodies: ["v1", "v2"], held: false });
    expect(app.running).toBe(1);
  });

  it.each([true, false])(
    "keeps the old version when readinessPath changes, with a new one that starts: %s",
    async (ok) => {
      const app = versionedApp();
      const answer = (container: FakeContainer) => (url: string) => {
        const path = container.rev === "v1" ? "/health" : ok ? "/ready" : "/none";
        return new Response(null, { status: url.endsWith(path) ? 200 : 404 });
      };
      app.entry.readiness = answer(app.entry);
      app.standby.readiness = answer(app.standby);
      app.deploy({ revision: "v1" });
      await ask(app);
      app.deploy({ revision: "v2", readinessPath: "/ready", startupTimeoutMs: 2_000 });
      const { statuses, bodies, held } = summary(await traffic(app, 5_000));
      expect({ statuses, held }).toEqual({ statuses: [200], held: false });
      expect(bodies).toEqual(ok ? ["v1", "v2"] : ["v1"]);
    },
  );

  it("goes on with the old version after one failed request while the new one does not start", async () => {
    const app = versionedApp();
    app.deploy({ revision: "v1" });
    await ask(app);
    app.standby.readyMs = Infinity;
    app.deploy({ revision: "v2" });
    await traffic(app, 500);
    const works = app.entry.app;
    app.entry.app = () => Promise.reject(new Error("reset"));
    expect((await ask(app)).status).toBe(502);
    app.entry.app = works;
    expect(app.standby.running).toBe(true);
    expect(summary(await traffic(app, 5_000))).toEqual({ statuses: [200], bodies: ["v1"], held: false });
    await vi.advanceTimersByTimeAsync(60_000);
  });

  it("keeps the new container when a request to the old one fails after the switch", async () => {
    const app = versionedApp();
    app.deploy({ revision: "v1" });
    await ask(app);
    app.deploy({ revision: "v2" });
    const works = app.entry.app;
    let fail: ((error: Error) => void) | undefined;
    app.entry.app = () => new Promise((_resolve, reject) => (fail = reject));
    const slow = app.fetch();
    await vi.advanceTimersByTimeAsync(CHOICE_MS);
    app.entry.app = works;
    await traffic(app, 1_000);
    expect((await ask(app)).body).toBe("v2");
    const probes = app.standby.probes.length;
    fail?.(new Error("reset"));
    expect((await settle(slow)).value.status).toBe(502);
    expect(await ask(app)).toEqual({ status: 200, body: "v2", ms: 0 });
    expect(app.standby.probes).toHaveLength(probes);
    await vi.advanceTimersByTimeAsync(1_000);
  });
});

describe("[contract] stop-first with two places", () => {
  it.each(["entry", "standby"] as const)(
    "stops an old container in the %s before it starts the new one",
    async (place) => {
      const app = versionedApp();
      app[place].preset(OLD_IMAGE);
      app.deploy({ updateOrder: "stop-first", revision: "v2" });
      const { statuses, bodies } = summary(await traffic(app, 3_000));
      expect({ statuses, bodies }).toEqual({ statuses: [200], bodies: ["v2"] });
      expect(app.maxRunning).toBe(1);
      expect(app.entry.rev).toBe("v2");
    },
  );

  it("never runs two containers when it follows start-first", async () => {
    const app = versionedApp();
    for (const revision of ["v1", "v2"]) {
      app.deploy({ revision });
      await traffic(app, 2_000);
    }
    expect(app.standby.rev).toBe("v2");
    app.maxRunning = 0;
    app.deploy({ revision: "v3", updateOrder: "stop-first" });
    const { statuses, bodies } = summary(await traffic(app, 3_000));
    expect({ statuses, bodies }).toEqual({ statuses: [200], bodies: ["v3"] });
    expect(app.maxRunning).toBe(1);
    expect(app.entry.rev).toBe("v3");
  });
});

describe("[contract] what a log or a response reveals", () => {
  it("keeps the URL and the image out of the logs when the standby fails or runs another version", async () => {
    const app = versionedApp();
    app.standby.preset(IMAGE, { at: "1" });
    app.deploy();
    await ask(app);
    app.onStandby = () => Promise.reject(new Error("x"));
    expect((await ask(app, get("/?token=example-token"))).status).toBe(502);
    app.onStandby = undefined;
    app.deploy({ revision: "v2" }, "entry");
    await ask(app);
    await vi.advanceTimersByTimeAsync(5_000);
    const lines = vi.mocked(console.log).mock.calls.flat().join("\n");
    expect(lines).not.toContain("example-token");
    expect(lines).not.toContain("sha256");
  });

  it("removes X-Container-Control from a response whose headers cannot be changed", async () => {
    const app = new FakeApp();
    app.entry.app = () => {
      const response = new Response("app", { headers: { "X-Container-Control": "failed" } });
      response.headers.delete = () => {
        throw new TypeError("immutable");
      };
      return response;
    };
    app.deploy();
    const { value } = await settle(app.fetch());
    expect([value.status, value.headers.has("X-Container-Control")]).toEqual([200, false]);
  });
});

describe.each(ORDERS)("[contract] overlapping deployments (%s)", (updateOrder) => {
  /** Counts the SIGTERMs that a container of the revision receives. */
  const countStops = (app: FakeApp, revision: string) => {
    const stopped = { count: 0 };
    for (const container of [app.entry, app.standby]) {
      const signal = container.signal.bind(container);
      vi.spyOn(container, "signal").mockImplementation((n) => {
        if (container.rev === revision) stopped.count++;
        signal(n);
      });
    }
    return stopped;
  };

  it.each([
    ["cold", 0, 200, 10],
    ["during a replacement", 50, 1_500, 50],
  ])(
    "does not stop the container of the next version, which an old entry waited for: %s",
    async (_name, from, to, step) => {
      for (let gap = from; gap <= to; gap += step) {
        const app = versionedApp();
        const startOptions = () => sleep(20).then(() => ({ enableInternet: true }));
        if (from > 0) {
          app.deploy({ updateOrder, revision: "v1" });
          await ask(app);
        }
        app.entry.termMs = app.standby.termMs = 1_000;
        app.onStandby = async (_request, deliver) => {
          await sleep(5);
          return deliver();
        };
        app.deploy({ updateOrder, revision: "v2", startOptions });
        const first = app.fetch();
        await vi.advanceTimersByTimeAsync(gap);
        const stopped = countStops(app, "v3");
        app.deploy({ updateOrder, revision: "v3", startOptions });
        const answers = await traffic(app, 8_000);
        await settle(first);
        expect(stopped.count).toBe(0);
        expect(summary(answers).statuses).toEqual([200]);
        expect(answers.at(-1)?.body).toBe("v3");
        await vi.advanceTimersByTimeAsync(60_000);
      }
    },
  );

  it.each([20, 100, 350])(
    "does not stop what the next entry uses when only that one is new, after %i ms",
    async (gap) => {
      const app = versionedApp();
      app.deploy({ updateOrder, revision: "v1" });
      await ask(app);
      app.entry.termMs = app.standby.termMs = 2_000;
      app.entry.app = (request) => {
        const { rev } = app.entry;
        return sleep(request.method === "POST" ? 1_000 : 10).then(() => new Response(rev));
      };
      app.deploy({ updateOrder, revision: "v2" });
      const slow = app.fetch(post());
      await vi.advanceTimersByTimeAsync(gap);
      app.deploy({ updateOrder, revision: "v3" }, "entry");
      const apart = await traffic(app, 3_000);
      app.deploy({ updateOrder, revision: "v3" }, "standby");
      const together = await traffic(app, 20_000);
      await settle(slow);
      expect(summary([...apart, ...together]).statuses).toEqual([200]);
      expect(together.at(-1)?.body).toBe("v3");
      expect(app.running).toBe(1);
    },
  );
});

describe("[contract] choosing between outdated containers", () => {
  it.each([
    ["unreachable", () => Promise.reject(new Error("x"))],
    ["not answering", hang],
    ["misconfigured", () => Promise.resolve(new Response("hello"))],
  ])("goes on answering with the old version with stop-first when the standby is %s", async (_name, onStandby) => {
    const app = versionedApp();
    app.deploy({ updateOrder: "stop-first", revision: "v1" });
    await ask(app);
    app.onStandby = onStandby;
    app.deploy({ updateOrder: "stop-first", revision: "v2" });
    const { statuses, bodies } = summary(await traffic(app, 20_000));
    expect({ statuses, bodies }).toEqual({ statuses: [200], bodies: ["v1"] });
    expect(app.entry.count("signal:15")).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
  });

  it.each(["entry", "standby"] as const)(
    "prefers the one that is ready to a later one that answers an error: %s",
    async (ready) => {
      const app = versionedApp();
      const other = ready === "entry" ? "standby" : "entry";
      app[ready].preset(IMAGE, { rev: "v1", at: "1" });
      app[other].preset(IMAGE, { rev: "v2", at: "2" });
      app[other].readiness = () => new Response(null, { status: app[other].rev === "v2" ? 500 : 200 });
      app.deploy({ revision: "v3" });
      expect(summary(await traffic(app, 3_000))).toMatchObject({ statuses: [200], bodies: ["v1", "v3"] });
      expect(app.running).toBe(1);
    },
  );
});

describe.each(ORDERS)("[contract] a container in the standby (%s)", (updateOrder) => {
  /** The container of the standby is the active one. */
  async function setupStandby() {
    const app = versionedApp();
    app.standby.preset(IMAGE, { at: "1" });
    app.deploy({ updateOrder });
    expect((await ask(app)).status).toBe(200);
    expect(app.standby.forwarded).toHaveLength(1);
    return app;
  }

  it("starts again for a request without a body, and answers 503 to one with a body, when it stopped", async () => {
    const app = await setupStandby();
    app.standby.exit();
    expect((await ask(app)).status).toBe(200);

    const other = await setupStandby();
    other.standby.exit();
    expectNotDelivered((await settle(other.fetch(post()))).value);
    expect(other.standby.forwarded).toHaveLength(1);
    expect(other.entry.forwarded).toHaveLength(0);
    expect((await ask(other, post())).status).toBe(200);
  });

  it("ignores X-Container-Control from outside, and does not pass it to the container", async () => {
    for (const place of ["entry", "standby"] as const) {
      const app = versionedApp();
      app[place].preset(IMAGE, { at: "1" });
      app.deploy({ updateOrder });
      await ask(app);
      for (const value of ["control", "forward", "failed"]) {
        const body = JSON.stringify({ protocol: 1, op: "stop", image: IMAGE, at: "1" });
        const headers = { "X-Container-Control": value };
        const { status } = await ask(app, new Request("https://api.example.test/", { method: "POST", headers, body }));
        expect(status).toBe(200);
        const sent = app[place].forwarded.at(-1)?.request;
        expect(sent?.headers.has("X-Container-Control")).toBe(false);
        expect(await sent?.text()).toBe(body);
      }
      expect(app[place].forwarded).toHaveLength(4);
      expect(app.entry.calls.concat(app.standby.calls)).not.toContain("signal:15");
      expect(app.entry.count("start") + app.standby.count("start")).toBe(0);
    }
  });

  it("keeps the host, path, query, method, headers, and body, and overwrites X-Forwarded-Proto and -Host", async () => {
    const app = await setupStandby();
    const request = new Request("https://tenant.example.test:8443/a%2Fb/%E3%81%82?q=1&q=%2F", {
      method: "PUT",
      headers: { "X-Forwarded-Proto": "gopher", "X-Forwarded-Host": "evil.example.test", "X-Custom": "kept" },
      body: "payload",
    });
    await settle(app.fetch(request));
    const sent = app.standby.forwarded.at(-1);
    expect(sent?.request.url).toBe("http://tenant.example.test:8443/a%2Fb/%E3%81%82?q=1&q=%2F");
    expect(sent?.request.method).toBe("PUT");
    expect(await sent?.request.text()).toBe("payload");
    expect(sent?.redirect).toBe("manual");
    expect(Object.fromEntries(sent?.request.headers ?? [])).toMatchObject({
      "x-forwarded-proto": "https",
      "x-forwarded-host": "tenant.example.test:8443",
      "x-custom": "kept",
    });
  });

  it("returns redirects and streams of the application as they are", async () => {
    const app = await setupStandby();
    const redirects: unknown[] = [];
    app.onStandby = (request, deliver) => {
      redirects.push(request.redirect);
      return deliver();
    };
    const redirect = new Response(null, { status: 302, headers: { Location: "https://elsewhere.example.test/" } });
    app.standby.app = () => redirect;
    expect((await settle(app.fetch())).value).toBe(redirect);
    expect(redirects).toEqual(["manual"]);

    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>({ start: (controller) => void (stream = controller) });
    app.standby.app = () => new Response(body);
    const reader = (await settle(app.fetch())).value.body?.getReader();
    for (const part of ["first", "second"]) {
      stream?.enqueue(new TextEncoder().encode(part));
      expect(new TextDecoder().decode((await reader?.read())?.value as Uint8Array)).toBe(part);
    }
    stream?.close();
    expect((await reader?.read())?.done).toBe(true);
  });

  it("answers 502 without a retry when the call to the standby throws", async () => {
    for (const request of [get(), post()]) {
      const app = await setupStandby();
      let calls = 0;
      app.onStandby = (sent, deliver) => {
        if (sent.headers.get("X-Container-Control") !== "forward") return deliver();
        calls++;
        return Promise.reject(new Error("reset"));
      };
      const { value } = await settle(app.fetch(request));
      expect(value.status).toBe(502);
      expect(value.headers.get("X-Container-Delivery")).toBe("unknown");
      expect(value.headers.get("Cache-Control")).toBe("no-store");
      expect(calls).toBe(1);
      app.onStandby = undefined;
      expect((await ask(app)).status).toBe(200);
    }
  });

  it("replaces a revision that is not ASCII, and hides X-Container-Control from the client", async () => {
    const app = versionedApp();
    app.standby.preset(IMAGE, { rev: "版一", at: "1" });
    app.deploy({ updateOrder, revision: "版二" });
    await traffic(app, 2_000);
    expect(app.entry.rev).toBe("版二");

    const other = await setupStandby();
    other.standby.app = () => new Response("app", { status: 503, headers: { "X-Container-Control": "failed" } });
    const { value } = await settle(other.fetch());
    expect([value.status, await value.text()]).toEqual([503, "app"]);
    expect(value.headers.has("X-Container-Control")).toBe(false);
    expect(value.headers.has("X-Container-Delivery")).toBe(false);

    other.standby.app = () => Promise.reject(new Error("reset"));
    const failed = (await settle(other.fetch(post()))).value;
    expect(failed.status).toBe(502);
    expect(failed.headers.has("X-Container-Control")).toBe(false);
    other.standby.exit();
  });
});

it("[contract] accepts the binding of the class in a field initializer without a circular type", () => {
  // Only for the type checker. At run time, cloudflare:workers does not exist here.
  const declare = (Base: typeof DurableObject) => {
    interface Env {
      API: DurableObjectNamespace<Api>;
      CF_VERSION_METADATA: WorkerVersionMetadata;
    }
    class Api extends Base<Env> {
      private readonly container = createContainerHandler(this.ctx, {
        image: this.ctx.container?.images.api ?? "",
        namespace: this.env.API,
        port: 8080,
        readinessPath: "/health",
        revision: this.env.CF_VERSION_METADATA.id,
        startOptions: () => ({
          instance: "basic",
          enableInternet: true,
          env: { APP_VERSION: this.env.CF_VERSION_METADATA.id },
        }),
      });

      override fetch(request: Request): Promise<Response> {
        return this.container.fetch(request);
      }
    }
    return (env: Env) => env.API.getByName("main").fetch("https://api.example.test/");
  };
  expectTypeOf(declare).returns.returns.toEqualTypeOf<Promise<Response>>();
});
