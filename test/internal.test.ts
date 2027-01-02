/** Behavior that may change without notice. The promised behavior is in test/contract.test.ts. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createContainerHandler, type ContainerHandlerOptions } from "../src/index.js";
import {
  CHOICE_MS,
  FakeApp,
  FakeContainer,
  IMAGE,
  OLD_IMAGE,
  ORDERS,
  ask,
  baseOptions,
  control,
  fakeContext,
  get,
  hang,
  logs,
  post,
  sequence,
  settle,
  sleep,
  setupWith,
  traffic,
  versionedApp,
  type UpdateOrder,
} from "./fake.js";

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(async () => {
  // An inspect() that no request waits for can still be under way.
  await vi.advanceTimersByTimeAsync(CHOICE_MS);
  const timers = vi.getTimerCount();
  vi.useRealTimers();
  vi.restoreAllMocks();
  expect(timers).toBe(0);
});

/** Replaces the first inspect() that is called after the container answered readinessPath. */
function lastInspect(
  container: FakeContainer,
  replacement: (inspect: FakeContainer["inspect"]) => ReturnType<FakeContainer["inspect"]>,
): void {
  const inspect = container.inspect.bind(container);
  let calls = 0;
  let ready = false;
  container.readiness = () => {
    ready = true;
    return new Response("ok");
  };
  vi.spyOn(container, "inspect").mockImplementation(() => (ready && calls++ === 0 ? replacement(inspect) : inspect()));
}

const events = () => logs().map((l) => [l.event, l.reason]);

describe.each(ORDERS)("start (%s)", (updateOrder) => {
  const setup = setupWith({ updateOrder });

  it("gives up before the deadline when the started container stops twice", async () => {
    const { container, handler } = setup({}, (c) => {
      c.exits = [50, 50];
    });
    const { value, ms } = await settle(handler.fetch(get()));
    expect(value.status).toBe(503);
    expect(ms).toBeLessThan(1_000);
    expect(container.count("start")).toBe(2);
    expect(logs()).toEqual([expect.objectContaining({ event: "failed", reason: "exited" })]);
  });

  it("waits 100 ms before it starts a stopped container again", async () => {
    const { handler } = setup({}, (c) => {
      c.inspectMs = 0;
      c.exits = [50];
      c.readyMs = 0;
      c.readiness = () => new Response(null, { status: c.starts.length === 2 ? 200 : 503 });
    });
    expect((await settle(handler.fetch(get()))).ms).toBe(200);
  });

  it("treats null from inspect() as stopped", async () => {
    const { container, handler } = setup({}, (c) => {
      c.inspectMs = 0;
      lastInspect(c, () => Promise.resolve(null));
    });
    const { value, ms } = await settle(handler.fetch(get()));
    expect(value.status).toBe(200);
    expect(ms).toBe(400); // Ready at 300, and checked again after 100.
    expect(container.count("start")).toBe(1);
  });

  it("starts again when the started container stops once", async () => {
    const { container, handler } = setup({}, (c) => {
      c.exits = [50];
    });
    expect((await settle(handler.fetch(get()))).value.status).toBe(200);
    expect(container.count("start")).toBe(2);
  });

  it("does not count a container that was already running and stopped while waiting", async () => {
    const { container, handler } = setup({}, (c) => {
      c.preset(IMAGE, {}, { readyMs: Infinity });
      c.exits = [50];
    });
    const response = handler.fetch(get());
    await vi.advanceTimersByTimeAsync(250);
    container.exit();
    expect((await settle(response)).value.status).toBe(200);
    expect(container.count("start")).toBe(2);
  });

  it("does not start when another instance did while startOptions() was pending", async () => {
    const { container, handler } = setup({
      startOptions: () =>
        new Promise((resolve) => {
          setTimeout(() => {
            container.preset(IMAGE);
            resolve({ enableInternet: true });
          }, 100);
        }),
    });
    expect((await settle(handler.fetch(get()))).value.status).toBe(200);
    expect(container.count("start")).toBe(0);
    expect(events()).toEqual([["switched", "cold"]]);
  });

  it("starts again when the container stops during the last inspect()", async () => {
    const { container, handler } = setup({}, (c) => {
      c.exits = [350];
      lastInspect(c, async (inspect) => {
        const info = await inspect();
        await sleep(200);
        return info;
      });
    });
    expect((await settle(handler.fetch(get()))).value.status).toBe(200);
    expect(container.count("start")).toBe(2);
    // The one that stopped never counts as ready.
    expect(events()).toEqual([
      ["ready", "cold"],
      ["switched", "cold"],
    ]);
  });

  it("goes on for the others when the client that came first disconnects", async () => {
    const { container, handler } = setup();
    const controller = new AbortController();
    const first = handler.fetch(new Request("https://api.example.test/", { signal: controller.signal }));
    const second = handler.fetch(get());
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    await settle(first);
    expect((await settle(second)).value.status).toBe(200);
    expect(container.count("start")).toBe(1);
  });

  it("logs how long the start took, with the reason", async () => {
    const cold = setup({}, (c) => {
      c.inspectMs = 0;
    });
    await settle(cold.handler.fetch(get()));
    expect(logs()).toEqual([
      { event: "ready", durationMs: 300, reason: "cold" },
      { event: "switched", durationMs: 300, reason: "cold", to: "entry" },
    ]);
  });
});

describe.each(ORDERS)("review (%s)", (updateOrder) => {
  const setup = setupWith({ updateOrder });

  it("forwards when the image stays empty, and inspects again in the next review", async () => {
    const { container, handler } = setup({}, (c) => {
      c.imageMs = Infinity;
    });
    expect((await settle(handler.fetch(get()))).value.status).toBe(200);
    const inspections = container.count("inspect");
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await settle(handler.fetch(get()))).value.status).toBe(200);
    expect(container.count("inspect")).toBeGreaterThan(inspections);
    expect(container.count("start")).toBe(1);
  });

  it("forgets the active container when another one is starting, even if it is replaced again", async () => {
    const { container, handler } = setup();
    await settle(handler.fetch(get()));
    await vi.advanceTimersByTimeAsync(30_000);
    container.preset(IMAGE, {}, { imageMs: 200, readyMs: Infinity });
    setTimeout(() => {
      container.exit();
    }, 250);
    setTimeout(() => {
      container.preset(IMAGE, {}, { readyMs: 500 });
    }, 350);
    // Requests do not wait for the review.
    expect((await settle(handler.fetch(get()))).value.status).toBe(502);
    expect((await settle(handler.fetch(get()))).value.status).toBe(200);
  });

  it("waits until ready when another container is starting in place of the active one", async () => {
    const { container, handler } = setup();
    await settle(handler.fetch(get()));
    await vi.advanceTimersByTimeAsync(30_000);
    container.inspectMs = 0;
    container.preset(IMAGE, {}, { imageMs: 400, readyMs: 400 });
    expect((await settle(handler.fetch(get()))).value.status).toBe(502);
    const { value, ms } = await settle(handler.fetch(get()));
    expect(value.status).toBe(200);
    expect(ms).toBe(400);
  });

  it("only inspects after 30 seconds when nothing changed", async () => {
    const { container, handler } = setup();
    await settle(handler.fetch(get()));
    const probes = container.probes.length;
    const inspections = container.count("inspect");
    await vi.advanceTimersByTimeAsync(30_000);
    await settle(handler.fetch(get()));
    await settle(handler.fetch(get()));
    expect(container.count("inspect")).toBe(inspections + 1);
    expect(container.probes).toHaveLength(probes);
  });

  it("ignores a late failure of a request while it chooses again, and checks readiness once more", async () => {
    const { container, handler } = setup();
    await settle(handler.fetch(get()));
    let failSlow: ((error: Error) => void) | undefined;
    container.app = () => new Promise((_resolve, reject) => (failSlow = reject));
    const slow = handler.fetch(get());
    await vi.advanceTimersByTimeAsync(0);
    container.app = () => Promise.reject(new Error("reset"));
    await settle(handler.fetch(get()));

    container.app = () => new Response("app");
    const inspect = container.inspect.bind(container);
    vi.spyOn(container, "inspect").mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return inspect();
    });
    const next = handler.fetch(get());
    await vi.advanceTimersByTimeAsync(50); // In the inspect() next to the readiness check.
    failSlow?.(new Error("reset"));
    expect((await settle(slow)).value.status).toBe(502);
    expect((await settle(next)).value.status).toBe(200);
    const probes = container.probes.length;
    await settle(handler.fetch(get()));
    expect(container.probes).toHaveLength(probes);
  });
});

it("returns to the new revision after 30 seconds when an old instance that cannot reach the standby replaced it", async () => {
  const { app, container, handler: current } = setupWith({ revision: "v2" })();
  await settle(current.fetch(get()));
  const readyAt = Date.now();
  const unreachable = { getByName: () => ({ fetch: () => Promise.reject(new Error("x")) }) };
  const options = { ...baseOptions, namespace: unreachable, revision: "v1" };
  const old = createContainerHandler(fakeContext(container).ctx, options);
  // The old instance replaces a container that does not answer.
  container.readiness = () => (container.rev === "v1" ? new Response("ok") : hang());
  expect((await settle(old.fetch(get()))).value.status).toBe(200);
  expect(container.rev).toBe("v1");

  await vi.advanceTimersByTimeAsync(readyAt + 29_990 - Date.now());
  await settle(current.fetch(get()));
  await vi.advanceTimersByTimeAsync(5);
  expect(app.standby.count("start")).toBe(0);
  await vi.advanceTimersByTimeAsync(5);
  for (let i = 0; i < 10; i++) {
    expect((await settle(current.fetch(get()))).value.status).toBe(200);
    await vi.advanceTimersByTimeAsync(100);
  }
  expect([app.entry.rev, app.standby.rev]).toEqual([undefined, "v2"]);
});

describe.each(ORDERS)("limits (%s)", (updateOrder) => {
  const setup = setupWith({ updateOrder });

  it("fails after 5 seconds when startOptions() hangs, and does not start with a late value", async () => {
    let resolveLate: ((value: { enableInternet: boolean }) => void) | undefined;
    const startOptions = vi
      .fn<() => Promise<{ enableInternet: boolean }>>()
      .mockImplementationOnce(() => new Promise((resolve) => (resolveLate = resolve)))
      .mockResolvedValue({ enableInternet: true });
    const { container, handler } = setup({ startOptions });
    const { value, ms } = await settle(handler.fetch(get()));
    expect(value.status).toBe(503);
    expect(ms).toBe(5_000);
    expect(logs()).toEqual([{ event: "failed", durationMs: 5_000, reason: "start_options" }]);

    resolveLate?.({ enableInternet: true });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(container.count("start")).toBe(0);
    expect((await settle(handler.fetch(get()))).value.status).toBe(200);
  });

  it("goes on when inspect() hangs or fails, and inspects again in the next review", async () => {
    for (const [onInspect, limit] of [
      [hang, 5_000],
      [() => Promise.reject(new Error("x")), 0],
    ] as const) {
      const { container, handler } = setup({}, (c) => {
        c.onInspect = onInspect;
      });
      const { value, ms } = await settle(handler.fetch(get()));
      expect(value.status).toBe(200);
      expect(ms).toBe(300 + limit);
      container.onInspect = undefined;
      const inspections = container.count("inspect");
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await settle(handler.fetch(get()))).value.status).toBe(200);
      expect(container.count("inspect")).toBeGreaterThan(inspections);
      expect(container.count("start")).toBe(1);
    }
  });

  it("keeps the active container when inspect() fails in a review", async () => {
    const { container, handler } = setup();
    await settle(handler.fetch(get()));
    const probes = container.probes.length;
    await vi.advanceTimersByTimeAsync(30_000);
    container.onInspect = () => Promise.reject(new Error("x"));
    const inspections = container.count("inspect");
    expect((await settle(handler.fetch(get()))).value.status).toBe(200);
    expect((await settle(handler.fetch(get()))).value.status).toBe(200);
    expect(container.count("inspect")).toBe(inspections + 1);
    expect(container.probes).toHaveLength(probes);
  });

  it("goes on when setInactivityTimeout() hangs, also on creation", async () => {
    const { container, blocked, handler } = setup({}, (c) => {
      c.preset(IMAGE);
      c.onSetInactivityTimeout = hang;
    });
    expect((await settle(Promise.all(blocked))).ms).toBe(5_000);
    expect(logs()).toEqual([{ event: "inactivity_timeout_failed" }]);

    container.exit();
    const { value, ms } = await settle(handler.fetch(get()));
    expect(value.status).toBe(200);
    // Found ready in the turn after the start, before the call times out.
    expect(ms).toBe(1_000 + container.inspectMs);
    await vi.advanceTimersByTimeAsync(5_000);
  });

  it("swallows a synchronous error of setInactivityTimeout() on creation", async () => {
    const { blocked } = setup({}, (c) => {
      c.preset(IMAGE);
      c.onSetInactivityTimeout = () => {
        throw new TypeError("x");
      };
    });
    await expect(Promise.all(blocked)).resolves.toBeDefined();
  });

  it("uses short readiness requests for at most half of startupTimeoutMs", async () => {
    const { app, standby } = setup({ startupTimeoutMs: 2_000 });
    standby.inspectMs = 0;
    standby.readyMs = 0;
    standby.readiness = hang;
    await settle(control(app, "start"));
    const startedAt = standby.probes[0]?.at ?? 0;
    expect(standby.probes.map((p) => p.at - startedAt)).toEqual([0, 300, 600, 900, 1_200]);
  });

  it("limits each readiness request to 200 ms at first and to 1 second later", async () => {
    const { app, standby } = setup({ startupTimeoutMs: 10_000 });
    standby.inspectMs = 0;
    standby.readyMs = 0;
    standby.readiness = hang;
    const { value, ms } = await settle(control(app, "start"));
    expect(value).toMatchObject({ result: "not_ready" });
    expect(ms).toBe(10_000 + 200); // The stop takes 200 ms.
    expect(standby.probes.every((p) => p.signal?.aborted)).toBe(true);
    const gaps = standby.probes.slice(1).map((p, i) => p.at - (standby.probes[i]?.at ?? 0));
    expect(gaps.slice(0, 7)).toEqual([300, 300, 300, 300, 300, 300, 300]);
    expect(new Set(gaps.slice(7))).toEqual(new Set([1_100]));
    expect(logs()).toEqual([{ event: "stopped", durationMs: 200, reason: "not_ready" }]);
  });

  it("answers 503 when a request has waited long enough, and the next one waits for the same replacement", async () => {
    // A request waits for 8 + 3 + 10 seconds. The first container exits at 11.9, and the second one starts at about 17.
    const { container, handler } = setup(
      {
        startupTimeoutMs: 8_000,
        drainTimeoutMs: 3_000,
        startOptions: () => new Promise((resolve) => setTimeout(resolve, 4_900, { enableInternet: true })),
      },
      (c) => {
        c.readyMs = 5_000;
        c.exits = [7_000];
        c.readiness = hang;
      },
    );
    const { value, ms } = await settle(handler.fetch(get()));
    expect(value.status).toBe(503);
    expect(ms).toBe(21_000);
    expect(logs()).toEqual([]);
    expect(container.running).toBe(true);
    expect(container.count("signal:15")).toBe(0);

    container.readiness = () => new Response("ok");
    expect((await settle(handler.fetch(get()))).value.status).toBe(200);
    expect(container.count("start")).toBe(2);
    await vi.advanceTimersByTimeAsync(1_000);
  });
});

describe.each(ORDERS)("logs (%s)", (updateOrder) => {
  const setup = setupWith({ updateOrder });

  it("does not report ready for a container that another instance started", async () => {
    const { handler } = setup({}, (c) => {
      c.startError = () => {
        c.preset(IMAGE);
      };
    });
    await settle(handler.fetch(get()));
    expect(events()).toEqual([["switched", "cold"]]);
  });

  it("reports destroy when a container that is not ready cannot be destroyed", async () => {
    const { handler } = setup({ startupTimeoutMs: 1_000, drainTimeoutMs: 0 }, (c) => {
      c.readyMs = Infinity;
      c.onDestroy = hang;
    });
    await settle(handler.fetch(get()));
    expect(events()).toEqual([["failed", "destroy"]]);
  });

  it("does not count the last inspect() in the duration of ready", async () => {
    const { handler } = setup({}, (c) => {
      c.onInspect = hang;
    });
    await settle(handler.fetch(get()));
    expect(logs()[0]).toEqual({ event: "ready", durationMs: 300, reason: "cold" });
    await vi.advanceTimersByTimeAsync(10_000);
  });

  it("does not report a disconnected client", async () => {
    const controller = new AbortController();
    const { handler } = setup({}, (c) => {
      c.app = () => {
        controller.abort();
        return Promise.reject(new Error("aborted"));
      };
    });
    await settle(handler.fetch(new Request("https://api.example.test/", { signal: controller.signal })));
    expect(events()).toEqual([
      ["ready", "cold"],
      ["switched", "cold"],
    ]);
  });
});

it("never calls monitor()", async () => {
  // ctx.waitUntil() is covered by fakeContext(), which throws on members other than those the handler may use.
  const { container, handler } = setupWith({ updateOrder: "stop-first" })({}, (c) => {
    c.preset(OLD_IMAGE);
    c.exits = [50];
  });
  await settle(handler.fetch(get()));
  container.exit();
  await settle(handler.fetch(get()));
  expect(container.monitor).not.toHaveBeenCalled();
});

const places = ["entry", "standby"] as const;
const reasons = () =>
  logs()
    .filter((l) => l.event === "failed")
    .map((l) => l.reason);
const isControl = (request: Request) => request.headers.get("X-Container-Control") === "control";

/** Starts v1 in the entry. */
async function setupV1(options: Partial<ContainerHandlerOptions> = {}): Promise<FakeApp> {
  const app = versionedApp();
  app.deploy({ ...options, revision: "v1" });
  await ask(app);
  vi.mocked(console.log).mockClear();
  return app;
}

/** Ways in which the standby does not run the same version, by the reason that is logged. */
const faults = {
  stale: (app: FakeApp) => {
    app.deploy({ revision: "v0" }, "standby");
  },
  unreachable: (app: FakeApp) => {
    app.onStandby = () => Promise.reject(new Error("x"));
  },
  misconfigured: (app: FakeApp) => {
    app.onStandby = () => Promise.resolve(new Response("hello"));
  },
};
type Fault = keyof typeof faults;

describe("start-first replacement", () => {
  it("alternates between the two places and leaves one container", async () => {
    const app = await setupV1();
    for (const [revision, place] of [
      ["v2", "standby"],
      ["v3", "entry"],
    ] as const) {
      app.deploy({ revision });
      await traffic(app, 2_000);
      expect(app[place].rev).toBe(revision);
      expect(app.running).toBe(1);
      expect(logs().at(-2)).toMatchObject({ event: "switched", reason: "replace", to: place });
    }
  });

  it.each([
    ["never becomes ready", 1, (c: FakeContainer) => (c.readyMs = Infinity)],
    ["stops right after the start", 2, (c: FakeContainer) => (c.exits = Array.from({ length: 9 }, () => 50))],
  ])("keeps the old version when the new one %s, and tries again after 30 seconds", async (_name, starts, breakIt) => {
    const app = await setupV1();
    breakIt(app.standby);
    app.deploy({ revision: "v2", startupTimeoutMs: 2_000 });
    const first = await traffic(app, 29_000, 500);
    expect(app.standby.count("start")).toBe(starts);
    const second = await traffic(app, 10_000, 500);
    expect(app.standby.count("start")).toBe(2 * starts);
    expect(new Set([...first, ...second].map((a) => `${String(a.status)} ${a.body}`))).toEqual(new Set(["200 v1"]));
    expect(app.entry.count("signal:15")).toBe(0);
  });

  /** Switches from v1 at the place to v2 while a request to v1 waits for its answer. The next v2 takes 3 seconds. */
  async function switchWhileBusy(place: "entry" | "standby", answerMs: number) {
    const app = versionedApp();
    const [old, next] = place === "entry" ? [app.entry, app.standby] : [app.standby, app.entry];
    old.preset(IMAGE, { rev: "v1", at: "1" });
    old.app = (request) =>
      request.method === "GET" ? new Response(old.rev) : sleep(answerMs).then(() => new Response("slow"));
    app.deploy({ revision: "v2" });
    const slow = app.fetch(post());
    await vi.advanceTimersByTimeAsync(500);
    expect((await ask(app)).body).toBe("v2");
    next.readyMs = 3_000;
    return { app, old, next, slow };
  }

  it.each(places)(
    "starts the new version again when it exits while the old container in the %s ends",
    async (place) => {
      const { app, next, slow } = await switchWhileBusy(place, 6_000);
      next.exit();
      const answers = await traffic(app, 2_000);
      expect(new Set(answers.map((a) => `${String(a.status)} ${a.body}`))).toEqual(new Set(["200 v2"]));
      // The rest of the request to the old container, its exit, and the start of the new one.
      expect(Math.max(...answers.map((a) => a.ms))).toBeLessThanOrEqual(10_000);
      expect((await settle(slow)).value.status).toBe(200);
      await vi.advanceTimersByTimeAsync(1_000);
      expect([app.entry, app.standby].filter((c) => c.running).map((c) => c.rev)).toEqual(["v2"]);
    },
  );

  it.each([
    [3_000, 3_000],
    [Infinity, 10_300], // The switch after 300 ms, and drainTimeoutMs.
  ])("waits for the response headers of the old container before SIGTERM: %s ms", async (answerMs, signalMs) => {
    const app = await setupV1();
    app.deploy({ revision: "v2" });
    const startedAt = Date.now();
    app.entry.app = () => (answerMs === Infinity ? hang() : sleep(answerMs).then(() => new Response("slow")));
    const slow = app.fetch(post());
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await ask(app)).body).toBe("v2");
    let signaledAt = 0;
    const signal = app.entry.signal.bind(app.entry);
    vi.spyOn(app.entry, "signal").mockImplementation((n) => {
      signaledAt = Date.now();
      signal(n);
    });
    expect((await settle(slow)).value.status).toBe(answerMs === Infinity ? 502 : 200);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(signaledAt - startedAt).toBeGreaterThanOrEqual(signalMs);
    expect(signaledAt - startedAt).toBeLessThanOrEqual(signalMs + 100);
    expect(app.entry.running).toBe(false);
  });

  it("chooses the active container from the labels after the Durable Object was recreated", async () => {
    const app = await setupV1();
    app.deploy({ revision: "v2" });
    await traffic(app, 2_000);
    app.deploy({ revision: "v2" });
    expect(await ask(app)).toEqual({ status: 200, body: "v2", ms: app.entry.inspectMs });
    expect(app.standby.count("start")).toBe(1);

    app.entry.preset(IMAGE, { rev: "v1", at: "1" });
    app.deploy({ revision: "v2" });
    expect(sequence((await traffic(app, 1_000)).map((a) => a.body))).toEqual(["v2"]);
    expect([app.entry.rev, app.standby.rev]).toEqual([undefined, "v2"]);
  });

  it("does not wait for the old container to stop when it does not answer any more", async () => {
    const app = await setupV1();
    app.standby.readyMs = 1_500;
    app.deploy({ revision: "v2" });
    await traffic(app, 200);
    app.entry.app = () => Promise.reject(new Error("reset"));
    app.entry.readiness = hang;
    app.entry.termMs = Infinity;
    expect((await ask(app)).status).toBe(502);
    const { status, body, ms } = await ask(app);
    expect({ status, body }).toEqual({ status: 200, body: "v2" });
    expect(ms).toBeLessThan(1_500);
    expect(app.entry.running).toBe(true);
    await vi.advanceTimersByTimeAsync(11_000);
    expect(app.entry.running).toBe(false);
  });

  it("answers within the limit when the old container is lost and the new one does not start", async () => {
    const app = await setupV1();
    app.standby.readyMs = Infinity;
    app.entry.readyMs = Infinity;
    app.deploy({ revision: "v2", startupTimeoutMs: 5_000, drainTimeoutMs: 1_000 });
    await traffic(app, 1_000);
    app.entry.exit();
    const { status, ms } = await ask(app);
    expect(status).toBe(503);
    expect(ms).toBeLessThanOrEqual(16_000);
    await vi.advanceTimersByTimeAsync(20_000);
  });

  it.each(places)("keeps the one that was chosen when both are outdated: %s", async (ready) => {
    const app = versionedApp();
    const other = ready === "entry" ? "standby" : "entry";
    app[ready].preset(IMAGE, { rev: "v0", at: "1" });
    app[other].preset(IMAGE, { rev: "v1", at: "2" });
    app[other].readiness = () => (app[other].rev === "v2" ? new Response("ok") : hang());
    app.deploy({ revision: "v2" });
    const answers = await traffic(app, 5_000);
    expect(new Set(answers.map((a) => a.status))).toEqual(new Set([200]));
    expect(sequence(answers.map((a) => a.body))).toEqual(["v0", "v2"]);
    expect(app[other].rev).toBe("v2");
    expect(app[ready].running).toBe(false);
  });
});

describe("overlapping deployments", () => {
  it("does not let an old entry start its version again once the standby runs the next one", async () => {
    const app = await setupV1();
    app.deploy({ revision: "v2" });
    await traffic(app, 150);
    app.deploy({ revision: "v3" });
    const answers = await traffic(app, 15_000);
    expect(new Set(answers.map((a) => a.status))).toEqual(new Set([200]));
    expect(sequence(answers.map((a) => a.body))).toEqual(["v1", "v3"]);
    expect([...app.entry.starts, ...app.standby.starts].map((s) => s.labels?.rev)).toEqual(["v1", "v2", "v3"]);
    expect(app.entry.count("destroy") + app.standby.count("destroy")).toBe(0);
    expect([app.entry.rev, app.standby.rev]).toEqual([undefined, "v3"]);
  });

  it("does not let an old entry stop its container when the next version came while requests finished", async () => {
    const app = await setupV1();
    app.deploy({ revision: "v2" });
    app.entry.app = (request) => (request.method === "POST" ? sleep(3_000) : sleep(0)).then(() => new Response("v1"));
    const slow = app.fetch(post());
    await vi.advanceTimersByTimeAsync(1_000); // v2 is active, and its entry waits for the request.
    app.deploy({ revision: "v1" });
    await settle(slow);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(app.entry.rev).toBe("v1");
    expect(app.entry.count("signal:15")).toBe(0);
  });

  it("does not let an old entry that gives up stop a container of the next version that is starting", async () => {
    const app = versionedApp();
    app.entry.readyMs = Infinity;
    app.deploy({ revision: "v2", startupTimeoutMs: 1_000 });
    const waiting = app.fetch();
    await vi.advanceTimersByTimeAsync(900);
    app.deploy({ revision: "v3" });
    app.entry.preset(IMAGE, { rev: "v3", at: "3" }, { imageMs: 500, readyMs: 500 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(app.entry.rev).toBe("v3");
    expect(app.entry.count("signal:15")).toBe(0);
    await settle(waiting);
  });

  it("does not destroy a container that another instance started during the stop", async () => {
    const app = versionedApp();
    app.entry.termMs = 230;
    app.entry.preset(IMAGE, { rev: "v0" });
    app.deploy({ updateOrder: "stop-first", revision: "v1" });
    const first = app.fetch();
    await vi.advanceTimersByTimeAsync(50);
    app.deploy({ updateOrder: "stop-first", revision: "v2" });
    expect(await ask(app)).toMatchObject({ status: 200, body: "v2" });
    await vi.advanceTimersByTimeAsync(11_000);
    expect(app.entry.starts.map((c) => c.labels?.rev)).toEqual(["v2"]);
    expect(app.entry.count("destroy")).toBe(0);
    await settle(first);
    await vi.advanceTimersByTimeAsync(60_000);
  });
});

describe("what a replacement does, by the version of the standby", () => {
  interface Case {
    fault: Fault | "same";
    order: (typeof ORDERS)[number];
    /** Containers that run but do not answer. */
    entry?: "old" | "new";
    standby?: "old";
    /** What happens in the entry, and whether the standby is stopped. */
    started: boolean;
    stopped?: boolean;
    standbyStarted?: boolean;
    standbyStopped?: boolean;
  }

  it.each<Case>([
    { fault: "same", order: "start-first", started: true },
    { fault: "same", order: "start-first", standby: "old", started: true, standbyStopped: true },
    { fault: "same", order: "start-first", entry: "old", started: false, stopped: true, standbyStarted: true },
    { fault: "same", order: "stop-first", started: true },
    {
      fault: "same",
      order: "stop-first",
      entry: "old",
      standby: "old",
      started: true,
      stopped: true,
      standbyStopped: true,
    },
    { fault: "stale", order: "start-first", started: true },
    { fault: "stale", order: "start-first", standby: "old", started: true },
    { fault: "stale", order: "start-first", entry: "old", started: false },
    { fault: "stale", order: "stop-first", started: true },
    { fault: "stale", order: "stop-first", standby: "old", started: false },
    { fault: "stale", order: "stop-first", entry: "old", started: false },
    ...(["unreachable", "misconfigured"] as const).flatMap((fault): Case[] => [
      { fault, order: "start-first", started: true },
      { fault, order: "start-first", entry: "old", started: true, stopped: true },
      { fault, order: "start-first", entry: "new", started: true, stopped: true },
      { fault, order: "stop-first", started: false },
      { fault, order: "stop-first", entry: "old", started: false },
      { fault, order: "stop-first", entry: "new", started: false },
    ]),
  ])("without an active container: %o", async ({ fault, order, ...c }) => {
    const app = versionedApp();
    const options = { updateOrder: order, revision: "v2", startupTimeoutMs: 1_000, drainTimeoutMs: 1_000 };
    for (const place of places) {
      if (c[place as "entry"]) app[place].preset(IMAGE, { rev: c[place as "entry"] === "old" ? "v1" : "v2", at: "1" });
      const { starts } = app[place];
      app[place].readiness = () => (starts.length > 0 ? new Response("ok") : hang());
    }
    app.deploy(options);
    if (fault !== "same") faults[fault](app);
    const { status, ms } = await ask(app);
    expect(status).toBe(c.started || c.standbyStarted ? 200 : 503);
    expect(ms).toBeLessThanOrEqual(12_000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(app.entry.count("start")).toBe(Number(c.started));
    expect(app.entry.count("signal:15")).toBe(Number(c.stopped ?? false));
    expect(app.standby.count("start")).toBe(Number(c.standbyStarted ?? false));
    expect(app.standby.count("signal:15")).toBe(Number(c.standbyStopped ?? false));
    expect(new Set(reasons())).toEqual(new Set(fault === "same" ? [] : [fault]));
  });

  describe.each(ORDERS)("with an active container (%s)", (updateOrder) => {
    it("stops the other one when the standby runs the same version", async () => {
      const app = await setupV1({ updateOrder });
      app.standby.preset(OLD_IMAGE);
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await traffic(app, 1_000)).every((a) => a.status === 200 && a.ms === 0)).toBe(true);
      expect([app.entry.running, app.standby.running]).toEqual([true, false]);
      expect(app.entry.count("signal:15")).toBe(0);
    });

    it.each(["stale", "unreachable", "misconfigured"] as const)("does nothing when it is %s", async (fault) => {
      const app = await setupV1({ updateOrder });
      app.standby.preset(OLD_IMAGE);
      faults[fault](app);
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await traffic(app, 10_000)).every((a) => a.status === 200 && a.ms === 0)).toBe(true);
      expect([app.entry.running, app.standby.running]).toEqual([true, true]);
      expect(app.entry.count("start") + app.standby.count("start")).toBe(1);
      expect(new Set(reasons())).toEqual(new Set([fault]));
    });
  });

  it.each(["unreachable", "misconfigured"] as const)(
    "keeps an outdated active container when it is %s",
    async (fault) => {
      const app = await setupV1();
      app.deploy({ revision: "v2" });
      faults[fault](app);
      expect((await traffic(app, 40_000, 500)).every((a) => a.body === "v1" && a.ms <= CHOICE_MS)).toBe(true);
      expect(app.entry.starts).toHaveLength(1);
    },
  );
});

describe.each(ORDERS)("the two Durable Objects (%s)", (updateOrder) => {
  it("answers with the old version until the standby runs the new one too", async () => {
    const app = versionedApp();
    app.standby.preset(IMAGE, { rev: "v1", at: "1" });
    app.deploy({ updateOrder, revision: "v1" });
    await ask(app);
    app.deploy({ updateOrder, revision: "v2" }, "entry");
    expect((await traffic(app, 20_000)).every((a) => a.body === "v1" && a.ms <= CHOICE_MS)).toBe(true);
    expect(app.entry.count("start")).toBe(0);
    expect(new Set(reasons())).toEqual(new Set(["stale"]));

    app.deploy({ updateOrder, revision: "v2" }, "standby");
    const answers = await traffic(app, 7_000);
    expect(new Set(answers.map((a) => a.status))).toEqual(new Set([200]));
    expect(sequence(answers.map((a) => a.body))).toEqual(["v1", "v2"]);
    expect([app.entry.rev, app.standby.rev]).toEqual(["v2", undefined]);
  });

  it.each([hang, () => new Response(null, { status: 500 })])(
    "does not hold requests or stop the active container when readiness fails later: %#",
    async (readiness) => {
      const app = await setupV1({ updateOrder });
      app.entry.readiness = readiness;
      // The other one cannot be stopped, so every review tries again.
      app.standby.preset(OLD_IMAGE);
      app.standby.termMs = Infinity;
      app.standby.onDestroy = () => Promise.reject(new Error("x"));
      const answers = await traffic(app, 200_000, 1_000);
      expect(answers.every((a) => a.status === 200 && a.body === "v1" && a.ms === 0)).toBe(true);
      expect(app.standby.count("destroy")).toBeGreaterThan(2);
      expect(app.entry.count("signal:15")).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
    },
  );

  it("does not hold requests while the standby does not answer a read", async () => {
    const app = await setupV1({ updateOrder });
    await vi.advanceTimersByTimeAsync(30_000);
    app.onStandby = hang;
    expect((await traffic(app, 6_000)).every((a) => a.status === 200 && a.ms === 0)).toBe(true);
    expect(reasons()).toEqual(["unreachable"]);
  });

  it.each(places)("keeps the later one of two current containers: %s", async (later) => {
    const app = versionedApp();
    const other = later === "entry" ? "standby" : "entry";
    app[later].preset(IMAGE, { at: "1000" });
    app[other].preset(IMAGE, { at: "999" });
    app.deploy({ updateOrder });
    expect((await traffic(app, 2_000)).every((a) => a.status === 200)).toBe(true);
    expect([app[later].running, app[other].running]).toEqual([true, false]);
    expect(app.entry.count("start") + app.standby.count("start")).toBe(0);
  });

  it.each(["stale", "unreachable"] as const)(
    "answers within the limit when it becomes %s right before the start",
    async (fault) => {
      const app = versionedApp();
      const startOptions = () => {
        faults[fault](app);
        return { enableInternet: true };
      };
      app.deploy({ updateOrder, revision: "v1", startOptions });
      const { status, ms } = await ask(app);
      const starts = updateOrder === "start-first" || fault === "stale";
      expect(status).toBe(starts ? 200 : 503);
      expect(ms).toBeLessThanOrEqual(50_000);
      expect(app.entry.count("start")).toBe(Number(starts));
    },
  );

  it("comes back in the next turn when the container of a stale standby missed one readiness check", async () => {
    const app = versionedApp();
    app.standby.preset(IMAGE, { rev: "v1", at: "1" });
    app.deploy({ updateOrder, revision: "v1" });
    app.entry.readyMs = Infinity;
    app.deploy({ updateOrder, revision: "v2" }, "entry");
    const answers = [new Response(null, { status: 500 })];
    app.standby.readiness = () => answers.shift() ?? new Response("ok");
    const { status, body, ms } = await ask(app);
    expect({ status, body }).toEqual({ status: 200, body: "v1" });
    expect(ms).toBeLessThanOrEqual(1_100);
    await vi.advanceTimersByTimeAsync(60_000);
  });

  it("keeps an active container whose start time is known only later", async () => {
    const app = versionedApp();
    app.entry.preset(IMAGE, { at: "7" }, { imageMs: 1_000 });
    app.deploy({ updateOrder });
    expect((await ask(app)).status).toBe(200);
    const probes = app.entry.probes.length;
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await ask(app)).ms).toBe(0);
    }
    expect(app.entry.probes).toHaveLength(probes);

    // Once it is known, another container is noticed.
    app.entry.preset(IMAGE, { at: "8" });
    await vi.advanceTimersByTimeAsync(30_000);
    await ask(app);
    await ask(app);
    expect(app.entry.probes).toHaveLength(probes + 1);
  });

  it("logs misconfigured when the namespace belongs to another class", async () => {
    const app = versionedApp();
    app.onStandby = () => Promise.resolve(new Response("hello"));
    app.deploy({ updateOrder });
    expect((await ask(app)).status).toBe(updateOrder === "start-first" ? 200 : 503);
    expect(new Set(reasons())).toEqual(new Set(["misconfigured"]));
  });
});

describe("stop-first replacement", () => {
  const setup = setupWith({ updateOrder: "stop-first" });

  it("waits for a starting container, and replaces it once its image is known to be outdated", async () => {
    const { container, handler } = setup({}, (c) => {
      c.preset(OLD_IMAGE, {}, { imageMs: 250, readyMs: 250 });
    });
    const response = handler.fetch(get());
    await vi.advanceTimersByTimeAsync(240);
    expect(container.calls).not.toContain("signal:15");
    expect((await settle(response)).value.status).toBe(200);
    expect(container.calls).toContain("signal:15");
    expect(container.image).toBe(IMAGE);
  });

  it("gives up as still_outdated when the started container never matches", async () => {
    const startOptions = vi.fn(() => ({ enableInternet: true }));
    const { container, handler } = setup({ revision: "v2", startOptions });
    vi.spyOn(container, "inspect").mockImplementation(() => Promise.resolve({ image: IMAGE, labels: {} }));
    expect((await settle(handler.fetch(get()))).value.status).toBe(503);
    expect(container.count("start")).toBe(2);
    expect(startOptions).toHaveBeenCalledTimes(2);
    expect(container.running).toBe(false);
    expect(logs().at(-1)).toMatchObject({ event: "failed", reason: "still_outdated" });
  });

  it("fails when destroy() hangs, and tries again on the next request", async () => {
    const { container, handler } = setup({ drainTimeoutMs: 1_000 }, (c) => {
      c.preset(OLD_IMAGE);
      c.inspectMs = 0;
      c.termMs = Infinity;
      c.onDestroy = hang;
    });
    const { value, ms } = await settle(handler.fetch(get()));
    expect(value.status).toBe(503);
    expect(ms).toBe(6_000);
    expect(logs()).toEqual([{ event: "failed", durationMs: 6_000, reason: "destroy" }]);

    container.onDestroy = undefined;
    expect((await settle(handler.fetch(get()))).value.status).toBe(200);
    expect(container.image).toBe(IMAGE);
  });

  it("fails when destroy() hangs after the second check", async () => {
    const { handler } = setup({ drainTimeoutMs: 1_000 }, (c) => {
      c.preset(OLD_IMAGE, {}, { imageMs: 250, readyMs: 250 });
      c.termMs = Infinity;
      c.inspectMs = 0;
      c.onDestroy = hang;
    });
    const { value, ms } = await settle(handler.fetch(get()));
    expect(value.status).toBe(503);
    expect(ms).toBe(6_300);
    expect(logs().at(-1)).toMatchObject({ event: "failed", reason: "destroy" });
  });

  it("goes on with a stop after the request that waited for it was answered", async () => {
    // A request waits for 1 + 0 + 10 seconds. With an inspect() that hangs, the stop alone takes 14.9.
    const { container, handler } = setup({ startupTimeoutMs: 1_000, drainTimeoutMs: 0 }, (c) => {
      c.preset(OLD_IMAGE);
      c.termMs = Infinity;
      const inspect = c.inspect.bind(c);
      vi.spyOn(c, "inspect").mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 4_900));
        return inspect();
      });
    });
    const { value, ms } = await settle(handler.fetch(get()));
    expect(value.status).toBe(503);
    expect(ms).toBe(11_000);
    expect(container.image).toBe(OLD_IMAGE);
    expect(container.count("start")).toBe(0);

    expect((await settle(handler.fetch(get()))).value.status).toBe(200);
    expect(container.image).toBe(IMAGE);
    expect(container.count("start")).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
  });

  it("reports replace when the second check finds an outdated container", async () => {
    const { handler } = setup({}, (c) => {
      c.preset(OLD_IMAGE, {}, { imageMs: 250, readyMs: 250 });
    });
    await settle(handler.fetch(get()));
    expect(events()).toEqual([
      ["stopped", "image"],
      ["ready", "replace"],
      ["switched", "cold"],
    ]);
  });

  it("reports exited when the new container stops twice after a replacement", async () => {
    const { handler } = setup({}, (c) => {
      c.preset(OLD_IMAGE);
      c.exits = [50, 50];
    });
    await settle(handler.fetch(get()));
    expect(events()).toEqual([
      ["stopped", "image"],
      ["failed", "exited"],
    ]);
  });

  it("logs the stop, the start, and the switch", async () => {
    const { handler } = setup({}, (c) => {
      c.preset(OLD_IMAGE);
      c.inspectMs = 0;
    });
    await settle(handler.fetch(get()));
    expect(logs()).toEqual([
      { event: "stopped", durationMs: 200, reason: "image" },
      { event: "ready", durationMs: 300, reason: "replace" },
      { event: "switched", durationMs: 500, reason: "cold", to: "entry" },
    ]);
  });

  it("logs every event, with forced for a container that had to be destroyed", async () => {
    const replaced = setup({ drainTimeoutMs: 1_000 }, (c) => {
      c.preset(OLD_IMAGE);
      c.termMs = Infinity;
      c.inspectMs = 0;
      c.onSetInactivityTimeout = () => Promise.reject(new Error("x"));
      c.app = () => Promise.reject(new Error("x"));
    });
    await settle(replaced.handler.fetch(get()));
    expect(logs()).toEqual([
      { event: "inactivity_timeout_failed" },
      { event: "stopped", durationMs: 1_000, reason: "image", forced: true },
      { event: "inactivity_timeout_failed" },
      { event: "ready", durationMs: 300, reason: "replace" },
      { event: "switched", durationMs: 1_300, reason: "cold", to: "entry" },
      { event: "forward_failed", durationMs: 0 },
    ]);
  });

  it.each(places)("does not start when the old container in the %s cannot be stopped", async (place) => {
    const app = versionedApp();
    app[place].preset(OLD_IMAGE);
    app[place].termMs = Infinity;
    app[place].onDestroy = hang;
    app.deploy({ updateOrder: "stop-first", drainTimeoutMs: 1_000 });
    expect((await ask(app)).status).toBe(503);
    expect(app.entry.count("start") + app.standby.count("start")).toBe(0);
    expect(reasons()).toEqual(["destroy"]);
  });

  it("does not bring back a stopped standby for a request of an old entry", async () => {
    const app = versionedApp();
    app.standby.preset(IMAGE, { rev: "v1", at: "1" });
    app.deploy({ revision: "v1" });
    await ask(app);
    app.onStandby = async (request, deliver) => {
      if (!isControl(request)) await sleep(2_000);
      return deliver();
    };
    const late = app.fetch(post());
    app.deploy({ revision: "v2", updateOrder: "stop-first" });
    await traffic(app, 1_000);
    expect((await settle(late)).value.status).toBe(503);
    expect(app.standby.count("start")).toBe(0);
    expect(app.maxRunning).toBe(1);
  });

  it("does not start in the entry when the standby started while the entry was being stopped", async () => {
    const app = versionedApp();
    app.entry.preset(OLD_IMAGE);
    app.deploy({ updateOrder: "stop-first" });
    const response = app.fetch();
    await vi.advanceTimersByTimeAsync(100);
    app.standby.preset(OLD_IMAGE);
    const runningAtStart: boolean[] = [];
    const start = app.entry.start.bind(app.entry);
    vi.spyOn(app.entry, "start").mockImplementation((options) => {
      runningAtStart.push(app.standby.running);
      start(options);
    });
    expect((await settle(response)).value.status).toBe(200);
    expect(runningAtStart).toEqual([false]);
    expect(app.standby.count("signal:15")).toBe(1);
  });
});

describe("the operations of the standby", () => {
  const setupStandby = () => {
    const app = new FakeApp();
    app.deploy({ drainTimeoutMs: 1_000 });
    return { app, standby: app.standby };
  };

  it("runs start and stop one after another, and shares a start", async () => {
    const { app, standby } = setupStandby();
    const at = String(Date.now());
    const first = control(app, "start");
    const second = control(app, "start");
    const stop = control(app, "stop", { at });
    const third = control(app, "start");
    const { value } = await settle(Promise.all([first, second, stop, third]));
    expect(value.map((v) => v.result)).toEqual(["ok", "ok", "ok", "ok"]);
    expect(value[0].at).toBe(at);
    expect(value[1].at).toBe(at);
    // One that was not shared would find the container running.
    expect(value.map((v) => v.started)).toEqual([true, true, undefined, true]);
    expect(standby.calls.filter((c) => c === "start" || c === "signal:15")).toEqual(["start", "signal:15", "start"]);
  });

  it("refuses to start or stop for another version or protocol", async () => {
    const { app, standby } = setupStandby();
    standby.preset(IMAGE, { at: "1" });
    for (const fields of [{ protocol: 2 }, { image: OLD_IMAGE }, { revision: "other" }]) {
      for (const op of ["start", "stop"]) {
        const { value } = await settle(control(app, op, { at: "1", ...fields }));
        expect(value).toEqual({ protocol: 1, sameVersion: false, result: "different_version" });
      }
    }
    expect(standby.count("signal:15")).toBe(0);
    standby.preset(OLD_IMAGE);
    expect((await settle(control(app, "start"))).value).toMatchObject({ sameVersion: true, result: "outdated" });
  });

  it("gives up without stopping another container that was put in place", async () => {
    const app = new FakeApp();
    app.deploy({ startupTimeoutMs: 1_000 });
    app.standby.readyMs = Infinity;
    const start = control(app, "start");
    await vi.advanceTimersByTimeAsync(900);
    app.standby.preset(IMAGE, { at: "9" }, { readyMs: 1_000 });
    expect((await settle(start)).value).toMatchObject({ result: "exited" });
    expect(app.standby.count("signal:15")).toBe(0);
  });

  it.each([
    ["of another version", OLD_IMAGE, "exited"],
    ["of the same version", IMAGE, "ok"],
  ])("does not take a container %s that became ready for the one it started", async (_name, image, result) => {
    const { app, standby } = setupStandby();
    standby.readyMs = Infinity;
    const start = control(app, "start");
    await vi.advanceTimersByTimeAsync(150);
    standby.preset(image, { at: "9" });
    expect((await settle(start)).value).toMatchObject({ result, started: true });
    expect(events()).toEqual([]);
  });

  it("leaves another container alone that is starting in place of the one it waits for", async () => {
    const { app, standby } = setupStandby();
    standby.readyMs = Infinity;
    const start = control(app, "start");
    await vi.advanceTimersByTimeAsync(900);
    standby.preset(IMAGE, { at: "9" }, { imageMs: Infinity, readyMs: Infinity });
    const { value, ms } = await settle(start);
    expect(value).toMatchObject({ result: "exited" });
    expect(ms).toBeLessThan(500);
    expect(standby.count("signal:15")).toBe(0);
  });

  it("does not take another container for its own when it could not read its own yet", async () => {
    const { app, standby } = setupStandby();
    standby.imageMs = Infinity;
    standby.readyMs = Infinity;
    const start = control(app, "start");
    await vi.advanceTimersByTimeAsync(500);
    standby.preset(IMAGE, { at: "9" }, { readyMs: 1_000 });
    expect((await settle(start)).value).toMatchObject({ result: "exited" });
    expect(standby.count("signal:15")).toBe(0);
  });

  it("does not stop another container when inspect() fails while it gives up", async () => {
    const app = new FakeApp();
    app.deploy({ startupTimeoutMs: 1_000 });
    const { standby } = app;
    standby.readyMs = Infinity;
    const startedAt = Date.now();
    const inspect = standby.inspect.bind(standby);
    let failed = false;
    vi.spyOn(standby, "inspect").mockImplementation(() => {
      if (failed || Date.now() < startedAt + 1_000) return inspect();
      failed = true;
      standby.preset(IMAGE, { at: "9" });
      return Promise.reject(new Error("x"));
    });
    await settle(control(app, "start"));
    expect(failed).toBe(true);
    expect(standby.count("signal:15")).toBe(0);
  });

  it("reports a container as outdated even if the next inspect() fails", async () => {
    const { app, standby } = setupStandby();
    standby.preset(OLD_IMAGE, {}, { imageMs: 300, readyMs: Infinity });
    const inspect = standby.inspect.bind(standby);
    vi.spyOn(standby, "inspect").mockImplementation(async () => {
      const info = await inspect();
      if (info?.image) standby.onInspect = () => Promise.reject(new Error("x"));
      return info;
    });
    expect((await settle(control(app, "start"))).value).toMatchObject({ result: "outdated" });
  });

  it("does nothing at once for a start when an outdated container runs that does not answer", async () => {
    const { app, standby } = setupStandby();
    standby.preset(OLD_IMAGE, {}, { readyMs: Infinity });
    const { value, ms } = await settle(control(app, "start"));
    expect(value).toMatchObject({ result: "outdated", started: false });
    expect(ms).toBeLessThanOrEqual(CHOICE_MS);
    expect(standby.probes).toHaveLength(0);
  });

  it("does not wait longer than drainTimeoutMs and one more call when inspect() hangs during a stop", async () => {
    const { app, standby } = setupStandby();
    standby.termMs = Infinity;
    standby.preset(IMAGE, { at: "1" });
    const stop = control(app, "stop", { at: "1" });
    await vi.advanceTimersByTimeAsync(50);
    standby.onInspect = hang;
    const { value, ms } = await settle(stop);
    expect(value).toMatchObject({ result: "ok" });
    expect(50 + ms).toBe(standby.inspectMs + 1_000 + 5_000);
  });

  it("ends the wait for a stop when another container was put in place", async () => {
    const { app, standby } = setupStandby();
    standby.termMs = Infinity;
    standby.preset(IMAGE, { at: "1" });
    const stop = control(app, "stop", { at: "1" });
    await vi.advanceTimersByTimeAsync(150);
    standby.preset(IMAGE, { at: "9" });
    const { value, ms } = await settle(stop);
    expect(value).toMatchObject({ result: "ok" });
    expect(150 + ms).toBeLessThan(400);
    expect(standby.running).toBe(true);
  });

  it("does not report a container as ready while it is being stopped", async () => {
    const { app, standby } = setupStandby();
    standby.acceptsAfterSigterm = true;
    standby.termMs = 500;
    standby.preset(IMAGE, { at: "1" });
    const read = async () => (await settle(control(app, "read", { probe: true }))).value.ready;
    expect(await read()).toBe(true);
    const stop = control(app, "stop", { at: "1" });
    await vi.advanceTimersByTimeAsync(50);
    expect(await read()).toBe(false);
    await settle(stop);
  });

  it("refuses an entry that is older than one it heard from", async () => {
    const { app, standby } = setupStandby();
    standby.preset(IMAGE, { at: "1" });
    const sameVersion = async (entry: unknown) => (await settle(control(app, "read", { entry }))).value.sameVersion;
    expect(await sameVersion(5.25)).toBe(true);
    expect(await sameVersion(5.5)).toBe(true);
    expect(await sameVersion(5.25)).toBe(false);
    expect(await sameVersion(undefined)).toBe(false);
    expect((await settle(control(app, "stop", { at: "1", entry: 5.25 }))).value.result).toBe("different_version");
    expect(await sameVersion(5.5)).toBe(true);
    // One with other options counts, too.
    await settle(control(app, "read", { entry: 6, revision: "other" }));
    expect(await sameVersion(5.5)).toBe(false);
    expect(standby.running).toBe(true);
  });

  it("is stale for the entry when it answers with another protocol", async () => {
    const app = await setupV1();
    app.onStandby = async (_request, deliver) => {
      const reply = await (await deliver()).json<object>();
      return Response.json({ ...reply, protocol: 2 });
    };
    app.deploy({ revision: "v2" });
    expect((await traffic(app, 2_000)).every((a) => a.body === "v1")).toBe(true);
    expect(new Set(reasons())).toEqual(new Set(["stale"]));
  });

  interface StopCase {
    name: string;
    labels?: Record<string, string>;
    /** From now until the image is known. */
    imageMs?: number;
    target: { at?: string | null };
    /** Happens 500 ms after SIGTERM. */
    meanwhile?: (container: FakeContainer) => void;
    inspectFails?: boolean;
    calls: string[];
  }
  const exits = (container: FakeContainer) => {
    container.exit();
  };
  const replacedBy =
    (labels: Record<string, string>, imageMs = 0) =>
    (container: FakeContainer) => {
      container.preset(IMAGE, labels, { imageMs });
    };
  const byForce = ["signal:15", "destroy"];

  it.each<StopCase>([
    { name: "the same start time", labels: { at: "1" }, target: { at: "1" }, calls: byForce },
    { name: "no start time on both sides", target: { at: null }, calls: byForce },
    { name: "another start time", labels: { at: "2" }, target: { at: "1" }, calls: [] },
    { name: "a start time where none was", labels: { at: "2" }, target: { at: null }, calls: [] },
    {
      name: "another start time during the stop",
      labels: { at: "1" },
      target: { at: "1" },
      meanwhile: replacedBy({ at: "2" }),
      calls: ["signal:15"],
    },
    {
      name: "an empty image where one was known",
      labels: { at: "1" },
      target: { at: "1" },
      meanwhile: replacedBy({ at: "1" }, Infinity),
      calls: ["signal:15"],
    },
    {
      name: "an inspect() that fails",
      labels: { at: "1" },
      target: { at: "1" },
      inspectFails: true,
      calls: byForce,
    },
    { name: "starting, and stuck", imageMs: Infinity, target: {}, calls: byForce },
    {
      name: "starting, and the start time is known during the stop",
      labels: { at: "1" },
      imageMs: 500,
      target: {},
      calls: byForce,
    },
    {
      name: "starting, and it exits",
      imageMs: Infinity,
      target: {},
      meanwhile: exits,
      calls: ["signal:15"],
    },
  ])("stops only the container it was told to: $name", async ({ labels, imageMs, target, ...c }) => {
    const { app, standby } = setupStandby();
    standby.termMs = Infinity;
    standby.preset(IMAGE, labels, { imageMs: imageMs ?? 0 });
    if (c.inspectFails) standby.onInspect = () => Promise.reject(new Error("x"));
    setTimeout(() => c.meanwhile?.(standby), 500);
    expect((await settle(control(app, "stop", target))).value).toMatchObject({ result: "ok" });
    await vi.advanceTimersByTimeAsync(500);
    expect(standby.calls.filter((call) => call !== "inspect")).toEqual(c.calls);
  });

  it("checks once more right before destroy() when inspect() was too slow during the stop", async () => {
    const { app, standby } = setupStandby();
    standby.termMs = Infinity;
    standby.preset(IMAGE, { at: "1" });
    const stop = control(app, "stop", { at: "1" });
    await vi.advanceTimersByTimeAsync(0);
    const inspect = standby.inspect.bind(standby);
    vi.spyOn(standby, "inspect").mockImplementation(() => sleep(600).then(inspect));
    await vi.advanceTimersByTimeAsync(750); // Between two calls of inspect().
    standby.preset(IMAGE, { at: "2" });
    expect((await settle(stop)).value).toMatchObject({ result: "ok" });
    expect(standby.count("destroy")).toBe(0);
    await vi.advanceTimersByTimeAsync(600);
  });

  it("stops a container that is stuck while it is starting, and starts again", async () => {
    const app = versionedApp();
    app.entry.preset(OLD_IMAGE, {}, { imageMs: Infinity, readyMs: Infinity });
    app.entry.termMs = Infinity;
    app.deploy({ startupTimeoutMs: 1_000, drainTimeoutMs: 1_000 });
    expect((await ask(app)).status).toBe(503);
    expect(app.entry.running).toBe(false);
    expect((await ask(app)).status).toBe(200);
  });
});

describe("what ends a replacement", () => {
  it.each(["stale", "unreachable", "misconfigured"] as const)("fails as %s after three more rounds", async (fault) => {
    // The standby is fine when a round begins, and not right before the start.
    const app = versionedApp();
    let reads = 0;
    app.onStandby = async (request, deliver) => {
      const { op, probe } = await request.clone().json<{ op: string; probe?: boolean }>();
      if (op !== "read" || probe) return deliver();
      if (++reads % 2 === 1) return deliver();
      if (fault === "unreachable") throw new Error("x");
      if (fault === "misconfigured") return new Response("hello");
      return Response.json({ protocol: 1, sameVersion: false, result: "ok", running: false });
    };
    const startOptions = vi.fn(() => ({ enableInternet: true }));
    app.deploy({ updateOrder: "stop-first", startOptions });
    expect((await ask(app)).status).toBe(503);
    expect(reads).toBe(8);
    expect(startOptions).toHaveBeenCalledTimes(4);
    expect(app.entry.starts).toHaveLength(0);
    expect(reasons()).toEqual([fault]);
  });

  const failures: [string, number, (c: FakeContainer) => Partial<ContainerHandlerOptions>][] = [
    ["start_options", 0, () => ({ startOptions: () => Promise.reject(new Error("x")) })],
    [
      "start_rejected",
      1,
      (c) => {
        c.startError = () => {
          throw new Error("x");
        };
        return {};
      },
    ],
    [
      "exited",
      2,
      (c) => {
        c.exits = [50, 50];
        return {};
      },
    ],
    [
      "not_ready",
      1,
      (c) => {
        c.readyMs = Infinity;
        return {};
      },
    ],
    [
      "still_outdated",
      2,
      (c) => {
        vi.spyOn(c, "inspect").mockImplementation(() =>
          Promise.resolve(c.running ? { image: OLD_IMAGE, labels: {} } : null),
        );
        return {};
      },
    ],
  ];
  it.each(failures)("keeps the active container after %s", async (reason, starts, breakIt) => {
    const app = await setupV1();
    const overrides = breakIt(app.standby);
    app.deploy({ revision: "v2", startupTimeoutMs: 2_000, ...overrides });
    expect((await traffic(app, 10_000)).every((a) => a.status === 200 && a.body === "v1" && a.ms <= CHOICE_MS)).toBe(
      true,
    );
    expect(reasons()).toEqual([reason]);
    expect(app.standby.count("start")).toBe(starts);
    expect(app.entry.count("signal:15")).toBe(0);
    expect(app.running).toBe(1);
  });

  it("does not start when the other outdated container cannot be stopped", async () => {
    const app = await setupV1();
    app.standby.preset(OLD_IMAGE);
    app.standby.termMs = Infinity;
    app.standby.onDestroy = () => Promise.reject(new Error("x"));
    app.deploy({ revision: "v2", drainTimeoutMs: 1_000 });
    expect((await traffic(app, 5_000)).every((a) => a.status === 200 && a.body === "v1")).toBe(true);
    expect(app.standby.count("start")).toBe(0);
    expect(reasons()).toEqual(["destroy"]);
  });

  it("does not wait for a current container with stop-first when the other one cannot be stopped", async () => {
    const app = versionedApp();
    app.entry.preset(IMAGE, {}, { readyMs: 5_000 });
    app.standby.preset(OLD_IMAGE);
    app.standby.termMs = Infinity;
    app.standby.onDestroy = () => Promise.reject(new Error("x"));
    app.entry.inspectMs = app.standby.inspectMs = 0;
    app.deploy({ updateOrder: "stop-first", drainTimeoutMs: 1_000 });
    const { status, ms } = await ask(app);
    expect({ status, ms }).toEqual({ status: 503, ms: 1_000 });
    expect(app.entry.count("start") + app.standby.count("start")).toBe(0);
    expect(reasons()).toEqual(["destroy"]);
  });

  it("stays switched when the old container cannot be stopped, and tries again in the next review", async () => {
    const app = await setupV1();
    app.entry.termMs = Infinity;
    app.entry.onDestroy = () => Promise.reject(new Error("x"));
    app.deploy({ revision: "v2", drainTimeoutMs: 1_000 });
    expect((await traffic(app, 10_000)).at(-1)?.body).toBe("v2");
    expect(events()).toEqual([
      ["ready", "replace"],
      ["switched", "replace"],
      ["failed", "destroy"],
    ]);
    expect(app.running).toBe(2);
    app.entry.onDestroy = undefined;
    const answers = await traffic(app, 30_000, 500);
    expect(answers.every((a) => a.status === 200 && a.body === "v2" && a.ms === 0)).toBe(true);
    expect(app.running).toBe(1);
  });
});

describe("random deployments", () => {
  interface Mode {
    updateOrder: UpdateOrder;
    /** The two Durable Objects get the new code at different times. */
    apart: boolean;
    crash: boolean;
    /** Whether the old Durable Objects end with a deployment, or what they do goes on. */
    vanish: boolean;
  }
  interface Result {
    status: number;
    delivery: string | null;
    sentAt: number;
    answeredAt: number;
    /** The versions that were deployed last when the request was sent, and when it was answered. */
    sent: number;
    answered: number;
  }

  const modes = ORDERS.flatMap((updateOrder) =>
    [false, true].flatMap((vanish) =>
      [false, true].flatMap((apart) => [false, true].map((crash): Mode => ({ updateOrder, vanish, apart, crash }))),
    ),
  );

  /**
   * Deploys 20 versions at random intervals, without waiting for the answers to the requests that keep coming in. The
   * calls to the standby take a while, and some versions do not start: they never listen, or readinessPath answers 500.
   */
  async function deployAtRandom(seed: number, { updateOrder, apart, crash, vanish }: Mode) {
    let state = seed;
    const stops: number[] = [];
    const random = () => (state = (state * 48_271) % 2_147_483_647) / 2_147_483_647;
    const app = versionedApp();
    app.vanish = vanish;
    app.deploy({ updateOrder, revision: "v1" });
    await ask(app);
    for (const container of [app.entry, app.standby]) {
      container.readiness = () => {
        if (container.rev?.endsWith("silent")) throw new Error("x");
        return new Response(null, { status: container.rev?.endsWith("failing") ? 500 : 200 });
      };
      container.app = () => sleep(random() * 100).then(() => new Response(container.rev));
      const signal = container.signal.bind(container);
      container.signal = (number) => {
        stops.push(Date.now());
        signal(number);
      };
    }
    app.onStandby = async (_request, deliver) => {
      await sleep(random() * 30);
      const response = await deliver();
      await sleep(random() * 30);
      return response;
    };
    app.maxRunning = 0;

    const results: Result[] = [];
    const pending = new Set<Promise<void>>();
    const broken = new Set<number>();
    const crashes: number[] = [];
    const resets: number[] = [];
    /** Deployments before the previous version was the only one, although it could start. */
    let unfinished = 0;
    let version = 1;
    let revision = "v1";
    const send = async (durationMs: number, everyMs = 20) => {
      for (let elapsed = 0; elapsed < durationMs; elapsed += everyMs) {
        const sentAt = Date.now();
        const sent = version;
        const record = (status: number, delivery: string | null) => {
          results.push({ status, delivery, sentAt, answeredAt: Date.now(), sent, answered: version });
        };
        const request = app.fetch().then(
          (response) => {
            record(response.status, response.headers.get("X-Container-Delivery"));
          },
          () => {
            record(0, null);
          },
        );
        pending.add(request);
        void request.then(() => pending.delete(request));
        await vi.advanceTimersByTimeAsync(everyMs);
      }
    };

    for (let i = 2; i <= 21; i++) {
      const isFinished = app.running === 1 && (app.entry.rev ?? app.standby.rev) === revision;
      if (!isFinished && !broken.has(version)) unfinished++;
      const kind = random();
      revision = i === 21 ? "last" : `v${String(i)}${kind < 0.1 ? "silent" : kind < 0.2 ? "failing" : ""}`;
      const options = { revision, updateOrder, ...(i < 21 && { startupTimeoutMs: 3_000 }) };
      const deploy = (place?: "entry" | "standby") => {
        app.deploy(options, place);
        if (place !== "standby") version = i;
        if (place !== "entry") resets.push(Date.now());
      };
      if (/silent|failing/.test(revision)) broken.add(i);
      if (apart) {
        const [first, second] = random() < 0.5 ? places : (["standby", "entry"] as const);
        deploy(first);
        await send(random() * 600);
        deploy(second);
      } else {
        deploy();
      }
      if (crash && random() < 0.5) {
        const container = app[random() < 0.5 ? "entry" : "standby"];
        if (container.running) crashes.push(Date.now());
        container.exit();
      }
      await send(random() * 1_500);
    }
    // Long enough for what the old entries still do, and for one more review.
    await send(80_000, 200);
    await settle(Promise.all(pending));
    const end = await traffic(app, 1_000);
    expect(new Set(end.map((a) => `${String(a.status)} ${a.body}`))).toEqual(new Set(["200 last"]));
    expect(app.running).toBe(1);
    expect(pending.size).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    return { results, broken, crashes, stops, resets, unfinished, maxRunning: app.maxRunning };
  }

  const during = (times: number[], { sentAt, answeredAt }: Result) =>
    times.some((time) => time >= sentAt && time <= answeredAt);

  // Three orders of events can still end in a 502, and are not among these seeds. In the first, an old entry asks the
  // standby right before it stops its container, and while the answer is on its way back, the next entry is created and
  // chooses the same container. In the second, v3 is deployed before the replacement with v2 is done, and v2 again right
  // after that: the first entry of v2 is still there, reads the standby before the new one does, and stops v3. In the
  // third, the only container that answers never became ready, and the old standby that started it gives up on it.
  it.each(modes)("$updateOrder, apart: $apart, crash: $crash, vanish: $vanish", async (mode) => {
    const startFirst = mode.updateOrder === "start-first";
    // The application takes up to 100 ms, and so do a choice after the entry was recreated and a call to the standby.
    const maxWaitMs = 300;
    let unfinished = 0;
    for (let seed = 1; seed <= 6; seed++) {
      const run = await deployAtRandom(seed, mode);
      const { results, broken, crashes, stops, resets, maxRunning } = run;
      unfinished += run.unfinished;
      if (!startFirst) expect(maxRunning).toBe(1);
      const unexpected = results.filter((result) => {
        const { status, delivery, sentAt, answeredAt, sent, answered } = result;
        if (status === 200) return startFirst && !mode.crash && answeredAt - sentAt > maxWaitMs;
        const isOld = sent !== answered;
        // The Durable Object that had the request is gone.
        if (status === 0) return !(mode.vanish && isOld);
        if (status === 502) {
          // With stop-first, a newer entry stops the container that an old one still uses.
          const stopped = during(crashes, result) || (!startFirst && isOld && during(stops, result));
          return !(stopped || (mode.vanish && during(resets, result)));
        }
        // Only without a container that answers, which start-first keeps unless it exits on its own.
        const startsNothing = [...broken].some((version) => version >= sent && version <= answered);
        const hasNone = !startFirst || crashes.some((time) => time <= answeredAt);
        return !(delivery === "not-delivered" && startsNothing && hasNone);
      });
      expect({ seed, unexpected }).toEqual({ seed, unexpected: [] });
    }
    // It would be 0 if the deployments came one after another.
    expect(unfinished).toBeGreaterThanOrEqual(10);
  });
});

describe("waiting until a container is ready", () => {
  it("leaves another container alone that is starting in place of the one in the entry", async () => {
    const app = versionedApp();
    app.entry.readyMs = Infinity;
    app.deploy({ revision: "v1", startupTimeoutMs: 5_000 });
    const answer = app.fetch();
    await vi.advanceTimersByTimeAsync(4_900);
    app.entry.preset(IMAGE, { rev: "v1", at: "9" }, { imageMs: 2_000, readyMs: 2_500 });
    expect((await settle(answer)).value.status).toBe(200);
    expect(app.entry.count("signal:15")).toBe(0);
    expect(app.entry.starts).toHaveLength(1);
  });

  it("does not stop a container that was put in place while the standby was being asked", async () => {
    const app = versionedApp();
    app.entry.readyMs = Infinity;
    app.deploy({ revision: "v1", startupTimeoutMs: 1_000 });
    const startedAt = Date.now();
    let replaced = false;
    app.onStandby = async (request, deliver) => {
      const isProbe = (await request.clone().text()).includes('"probe":true');
      const response = await deliver();
      if (!replaced && !isProbe && Date.now() - startedAt > 1_000) {
        replaced = true;
        app.entry.preset(IMAGE, { rev: "v1", at: "9" }, { readyMs: 500 });
      }
      return response;
    };
    const answer = app.fetch();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(replaced).toBe(true);
    expect(app.entry.count("signal:15")).toBe(0);
    await settle(answer);
  });

  it("does not stop a container that replaced one whose labels were never read, right before the stop", async () => {
    const app = versionedApp();
    app.entry.imageMs = 1_001;
    app.entry.readyMs = Infinity;
    app.deploy({ revision: "v2", startupTimeoutMs: 1_000 });
    const startedAt = Date.now();
    let replaced = false;
    app.onStandby = async (request, deliver) => {
      const isRead = (await request.clone().text()).includes('"probe":false');
      const response = await deliver();
      if (isRead && !replaced && Date.now() >= startedAt + 1_000) {
        replaced = true;
        app.entry.preset(IMAGE, { rev: "v2", at: "9" }, { readyMs: 200 });
      }
      return response;
    };
    const answer = app.fetch();
    await vi.advanceTimersByTimeAsync(8_000);
    await settle(answer);
    expect(replaced).toBe(true);
    expect(app.entry.count("signal:15")).toBe(0);
    expect((await ask(app)).status).toBe(200);
  });

  it.each(ORDERS)(
    "does not wait for a broken version that is starting when the next one comes: %s",
    async (updateOrder) => {
      const app = await setupV1({ updateOrder });
      for (const container of [app.entry, app.standby]) {
        container.imageMs = 2_000;
        container.readyMs = 2_500;
        container.readiness = () => new Response(null, { status: container.rev === "v2" ? 500 : 200 });
      }
      app.deploy({ updateOrder, revision: "v2" });
      await traffic(app, 500);
      app.deploy({ updateOrder, revision: "v3" });
      const answers = await traffic(app, 10_000);
      expect(new Set(answers.map((a) => a.status))).toEqual(new Set([200]));
      // Until the image of v2 is known, and then the stop and the start.
      const first = answers.findIndex((a) => a.body === "v3");
      expect(first * 50 + (answers[first]?.ms ?? Infinity)).toBeLessThan(5_000);
    },
  );
});

describe("options for the start with stop-first", () => {
  it("keeps the old container when startOptions() fails", async () => {
    const app = await setupV1({ updateOrder: "stop-first" });
    const startOptions = () => Promise.reject(new Error("x"));
    app.deploy({ updateOrder: "stop-first", revision: "v2", startOptions });
    expect((await ask(app)).status).toBe(503);
    expect(app.entry.rev).toBe("v1");
    expect(app.entry.count("signal:15")).toBe(0);
    expect(new Set(reasons())).toEqual(new Set(["start_options"]));
  });

  it("does not stop the old container while startOptions() is slow", async () => {
    const app = await setupV1({ updateOrder: "stop-first" });
    const startOptions = () => sleep(3_000).then(() => ({ enableInternet: true }));
    app.deploy({ updateOrder: "stop-first", revision: "v2", startOptions });
    const answer = app.fetch();
    await vi.advanceTimersByTimeAsync(2_900);
    expect(app.entry.count("signal:15")).toBe(0);
    let stoppedAt: number | undefined;
    app.entry.onChange = () => {
      if (!app.entry.running) stoppedAt = Date.now();
    };
    expect(await (await settle(answer)).value.text()).toBe("v2");
    expect(Number(app.entry.starts.at(-1)?.labels?.at) - (stoppedAt ?? 0)).toBeLessThan(200);
  });

  it("does not stop a container that turned out to be outdated before startOptions() is done", async () => {
    const app = versionedApp();
    app.entry.preset(IMAGE, { rev: "v1", at: "1" }, { imageMs: 300, readyMs: Infinity });
    const startOptions = () => sleep(1_000).then(() => ({ enableInternet: true }));
    app.deploy({ updateOrder: "stop-first", revision: "v2", startOptions });
    const answer = app.fetch();
    await vi.advanceTimersByTimeAsync(1_200);
    expect(app.entry.count("signal:15")).toBe(0);
    expect(await (await settle(answer)).value.text()).toBe("v2");
  });

  it("does not call startOptions() when nothing is started", async () => {
    const app = versionedApp();
    app.entry.preset(IMAGE, { at: "1" }, { readyMs: 500 });
    const startOptions = vi.fn(() => ({ enableInternet: true }));
    app.deploy({ updateOrder: "stop-first", startOptions });
    expect((await ask(app)).status).toBe(200);
    expect(startOptions).not.toHaveBeenCalled();
  });

  it("looks at both containers once after 5 seconds, and then every 30", async () => {
    const app = versionedApp();
    app.deploy({ updateOrder: "stop-first" });
    await ask(app);
    const reads: number[] = [];
    const startedAt = Date.now();
    app.onStandby = (_request, deliver) => {
      reads.push(Math.floor((Date.now() - startedAt) / 1_000));
      return deliver();
    };
    await traffic(app, 40_000, 500);
    expect(reads).toEqual([5, 35]);
  });

  it("does not start in the entry when a stale standby started while startOptions() was pending", async () => {
    const startOptions = () => sleep(300).then(() => ({ enableInternet: true }));
    const app = versionedApp();
    app.deploy({ updateOrder: "stop-first", revision: "v1" });
    app.deploy({ updateOrder: "stop-first", revision: "v2", startOptions }, "entry");
    const answer = app.fetch();
    await vi.advanceTimersByTimeAsync(350);
    expect(app.entry.count("start")).toBe(0);
    app.standby.preset(IMAGE, { rev: "v1", at: "1" });
    const { value } = await settle(answer);
    expect([value.status, await value.text()]).toEqual([200, "v1"]);
    expect(app.maxRunning).toBe(1);
  });

  it("calls startOptions() for each start", async () => {
    const app = await setupV1({ updateOrder: "stop-first" });
    app.entry.exits = [50];
    const startOptions = vi.fn(() => ({ enableInternet: true }));
    app.deploy({ updateOrder: "stop-first", revision: "v2", startOptions });
    expect((await ask(app)).body).toBe("v2");
    expect(app.entry.starts).toHaveLength(3);
    expect(startOptions).toHaveBeenCalledTimes(2);
  });
});

describe("choosing the active container", () => {
  it("checks the entry again when it had to wait for the standby", async () => {
    const app = versionedApp();
    app.entry.preset(IMAGE, { rev: "v1", at: "1" });
    app.entry.termMs = 2_000;
    app.onStandby = async (_request, deliver) => {
      await sleep(300);
      return deliver();
    };
    app.deploy({ revision: "v2" });
    const answer = app.fetch();
    await vi.advanceTimersByTimeAsync(100);
    app.entry.signal(15); // By an older entry.
    const { value } = await settle(answer);
    expect([value.status, await value.text()]).toEqual([200, "v2"]);
    await vi.advanceTimersByTimeAsync(5_000);
  });

  it("waits up to 1 second for a container that does not answer before it chooses the other one", async () => {
    const app = versionedApp();
    app.entry.preset(IMAGE, { rev: "v2", at: "2" });
    app.entry.readiness = hang;
    app.standby.preset(IMAGE, { rev: "v1", at: "1" });
    app.deploy({ revision: "v2" });
    const { body, ms } = await ask(app);
    expect(body).toBe("v1");
    expect(ms).toBeLessThanOrEqual(1_000 + CHOICE_MS);
    app.entry.readiness = () => new Response("ok");
    await vi.advanceTimersByTimeAsync(3_000);
  });

  it("uses a container in the standby whose inspect() hangs", async () => {
    const app = versionedApp();
    app.standby.preset(IMAGE, { at: "1" });
    app.standby.onInspect = hang;
    app.deploy();
    expect((await ask(app)).status).toBe(200);
    await vi.advanceTimersByTimeAsync(12_000);
    expect([app.entry.starts.length, app.standby.forwarded.length]).toEqual([0, 1]);
  });

  it.each(["started", "found"])("notices in a review that the container it %s was replaced", async (how) => {
    const app = versionedApp();
    if (how === "found") app.entry.preset(IMAGE, { at: "1" });
    app.deploy();
    await ask(app);
    await vi.advanceTimersByTimeAsync(30_000);
    app.entry.preset(IMAGE, { at: "9" });
    const probes = app.entry.probes.length;
    await ask(app); // Begins the review.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(app.entry.probes.length).toBeGreaterThan(probes);
  });

  it("does not choose a current container in the entry that is about to be stopped", async () => {
    const app = versionedApp();
    app.entry.preset(IMAGE, { at: "1" });
    app.deploy();
    await ask(app);
    app.entry.app = async (request) => {
      await sleep(request.method === "POST" ? 3_000 : 0);
      return new Response("entry");
    };
    await vi.advanceTimersByTimeAsync(30_000);
    app.standby.preset(IMAGE, { at: "2" });
    const slow = app.fetch(post());
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await ask(app)).body).not.toBe("entry");
    expect(app.entry.count("signal:15")).toBe(0);
    app.standby.exit();
    const answers = await traffic(app, 12_000);
    expect(new Set(answers.map((a) => a.status))).toEqual(new Set([200]));
    await settle(slow);
  });

  it.each(places)("prefers the later one of two outdated containers: %s", async (later) => {
    const app = versionedApp();
    app[later].preset(IMAGE, { rev: "v2", at: "1000" });
    app[later === "entry" ? "standby" : "entry"].preset(IMAGE, { rev: "v1", at: "999" });
    app.deploy({ revision: "v3" });
    expect((await ask(app)).body).toBe("v2");
    await vi.advanceTimersByTimeAsync(2_000);
  });

  it("does not choose a container that is about to be stopped, while requests to it finish", async () => {
    const app = await setupV1();
    app.entry.app = async (request) => {
      const { rev } = app.entry;
      await sleep(request.method === "POST" ? 3_000 : 0);
      return new Response(rev);
    };
    app.deploy({ revision: "v2" });
    const slow = app.fetch(post());
    await traffic(app, 1_000);
    expect(app.entry.count("signal:15")).toBe(0);
    app.standby.exit();
    app.standby.readyMs = 0;
    const { status, body } = await ask(app);
    expect({ status, body }).toEqual({ status: 200, body: "v2" });
    await settle(slow);
    await vi.advanceTimersByTimeAsync(2_000);
  });

  it("does not choose a container whose stop ended while the other one was being read", async () => {
    const app = versionedApp();
    app.standby.preset(IMAGE, { rev: "v2", at: "1" });
    let stops = 0;
    app.onStandby = async (request, deliver) => {
      if (isControl(request) && (await request.clone().text()).includes('"op":"stop"')) {
        stops++;
        await sleep(500);
      }
      return deliver();
    };
    app.deploy({ revision: "v3" });
    await traffic(app, 500);
    expect([app.entry.rev, app.standby.rev, stops]).toEqual(["v3", "v2", 1]);
    const works = app.entry.app;
    app.entry.app = () => Promise.reject(new Error("x"));
    expect((await ask(app)).status).toBe(502);
    app.entry.app = works;
    // The standby answers at once that it is ready, and has stopped when the check of the entry times out.
    let checks = 0;
    app.entry.readiness = () => (checks++ === 0 ? hang() : new Response("ok"));
    const { status, body } = await ask(app, post());
    expect({ status, body }).toEqual({ status: 200, body: "v3" });
    expect(app.standby.running).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
  });

  it("does not choose a container that the start is giving up on", async () => {
    const app = versionedApp();
    app.entry.readyMs = 0;
    // It would answer from the moment on at which the start gives up.
    app.entry.readiness = () => {
      const startedAt = Number(app.entry.starts.at(-1)?.labels?.at);
      return Date.now() - startedAt < 1_050 ? Promise.reject(new Error("x")) : new Response("ok");
    };
    app.entry.app = () => sleep(2_000).then(() => new Response("v1"));
    app.onStandby = async (request, deliver) => {
      if ((await request.clone().text()).includes('"probe":false')) await sleep(1_500);
      return deliver();
    };
    app.deploy({ revision: "v1", startupTimeoutMs: 1_000 });
    const answers = await traffic(app, 6_000, 100);
    expect(new Set(answers.map((a) => a.status))).not.toContain(502);
    await vi.advanceTimersByTimeAsync(5_000);
  });

  it("does not stop it when the start that it came from times out", async () => {
    const app = versionedApp();
    const startedAt = Date.now();
    app.entry.readyMs = 0;
    // Too slow for the first checks of the start, and fast enough for those of the requests.
    app.entry.readiness = () => (Date.now() - startedAt < 1_600 ? sleep(500).then(() => new Response("ok")) : hang());
    app.deploy({ revision: "v1", startupTimeoutMs: 3_500 });
    expect((await traffic(app, 10_000)).every((a) => a.status === 200)).toBe(true);
    expect(app.entry.count("signal:15")).toBe(0);
  });

  it.each(places)("does not choose a container that is being stopped: %s", async (stopping) => {
    const app = versionedApp();
    const other = stopping === "entry" ? "standby" : "entry";
    app[other].preset(IMAGE, { rev: "v2", at: "2" });
    app[stopping].preset(IMAGE, { rev: "v1", at: "1" });
    app[stopping].acceptsAfterSigterm = true;
    app[stopping].termMs = 2_000;
    for (const container of [app.entry, app.standby]) {
      container.app = () => sleep(300).then(() => new Response(container.rev));
    }
    app.deploy({ revision: "v2" });
    await traffic(app, 500);
    expect(app[stopping].count("signal:15")).toBe(1);
    await vi.advanceTimersByTimeAsync(400);
    app[other].exit();
    const answers = await traffic(app, 6_000);
    expect(new Set(answers.map((a) => `${String(a.status)} ${a.body}`))).toEqual(new Set(["200 v2"]));
  });

  it("does not choose a container that began to stop while the standby was being read", async () => {
    const app = versionedApp();
    app.entry.preset(IMAGE, { rev: "v1", at: "1" });
    app.entry.acceptsAfterSigterm = true;
    app.entry.termMs = 150;
    app.onStandby = async (request, deliver) => {
      const probe = (await request.clone().text()).includes('"probe":true');
      const response = await deliver();
      if (probe) await sleep(300);
      return response;
    };
    app.deploy({ revision: "v2", updateOrder: "stop-first" });
    expect((await ask(app)).body).toBe("v2");
    expect(app.entry.forwarded).toHaveLength(1);
  });

  it("chooses once more after a replacement failed", async () => {
    const app = await setupV1();
    app.standby.exits = [50, 50];
    const changedAt = Date.now();
    // The first check fails, and the replacement ends before the next turn.
    app.entry.readiness = () => (Date.now() === changedAt ? Promise.reject(new Error("x")) : new Response("ok"));
    app.deploy({ revision: "v2" });
    const { status, body, ms } = await ask(app);
    expect({ status, body }).toEqual({ status: 200, body: "v1" });
    expect(ms).toBeLessThan(1_000);
    expect(app.standby.starts).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1_000);
  });

  it("notices that a replacement failed while it was choosing", async () => {
    const app = versionedApp();
    app.entry.readyMs = 0;
    app.entry.readiness = hang;
    app.onStandby = async (request, deliver) => {
      if ((await request.clone().text()).includes('"probe":true')) await sleep(900);
      return deliver();
    };
    app.deploy({ startupTimeoutMs: 3_500 });
    const { status, ms } = await ask(app);
    expect(status).toBe(503);
    // It starts at 0.9 s and gives up at 4.4 s, during the selection from 3.8 s to 4.7 s. Another one follows.
    expect(ms).toBeGreaterThan(5_500);
    expect(ms).toBeLessThan(6_000);
    expect(app.entry.starts).toHaveLength(1);
  });

  it("chooses again after a failure behind the standby", async () => {
    const app = versionedApp();
    app.standby.preset(IMAGE, { at: "1" });
    app.deploy();
    await ask(app);
    const works = app.standby.app;
    app.standby.app = () => Promise.reject(new Error("x"));
    const probes = app.standby.probes.length;
    expect((await ask(app)).status).toBe(502);
    app.standby.app = works;
    await ask(app);
    expect(app.standby.probes).toHaveLength(probes + 1);
  });

  it("does not wait for a standby that hangs when the entry has a current container", async () => {
    const app = versionedApp();
    app.entry.preset(IMAGE, { at: "1" });
    app.deploy();
    app.onStandby = hang;
    expect((await ask(app)).ms).toBe(app.entry.inspectMs);
    await vi.advanceTimersByTimeAsync(6_000);
  });

  it("looks again after 5 seconds when the standby turns out to be stale after that", async () => {
    const app = versionedApp();
    app.entry.preset(IMAGE, { rev: "v2", at: "1" });
    app.deploy({ revision: "v1" });
    app.deploy({ revision: "v2" }, "entry");
    app.onStandby = async (_request, deliver) => {
      await sleep(100);
      return deliver();
    };
    await ask(app);
    await vi.advanceTimersByTimeAsync(4_900);
    const reads = app.entry.count("inspect");
    await ask(app);
    expect(app.entry.count("inspect")).toBe(reads);
    await vi.advanceTimersByTimeAsync(200);
    await ask(app);
    expect(app.entry.count("inspect")).toBe(reads + 1);
    await vi.advanceTimersByTimeAsync(200);
  });

  it("goes back to a review every 30 seconds once the standby has caught up", async () => {
    const app = await setupV1();
    app.deploy({ revision: "v2" }, "entry");
    await traffic(app, 2_000);
    app.deploy({ revision: "v2" }, "standby");
    await traffic(app, 15_000);
    expect([app.entry.rev, app.standby.rev]).toEqual([undefined, "v2"]);
    const reads: number[] = [];
    app.onStandby = (request, deliver) => {
      if (isControl(request)) reads.push(Date.now());
      return deliver();
    };
    await traffic(app, 65_000);
    expect(reads).toHaveLength(2);
    expect(Number(reads[1]) - Number(reads[0])).toBeGreaterThanOrEqual(30_000);
  });

  it("logs at most every 5 seconds that a replacement has to wait for the standby", async () => {
    const app = await setupV1({ updateOrder: "stop-first" });
    app.entry.exit();
    const failed: [number, unknown][] = [];
    const startedAt = Date.now();
    vi.mocked(console.log).mockImplementation((line) => {
      const { event, reason } = JSON.parse(String(line)) as Record<string, unknown>;
      if (event === "failed") failed.push([Date.now() - startedAt, reason]);
    });
    app.onStandby = async () => {
      await sleep(5);
      throw new Error("x");
    };
    await traffic(app, 14_000);
    expect(failed.filter(([at]) => at < 14_000)).toEqual([
      [5, "unreachable"],
      [5_005, "unreachable"],
      [10_005, "unreachable"],
    ]);
  });

  it("logs the same failure at most every 5 seconds, and another one at once", async () => {
    const app = await setupV1();
    app.entry.exit();
    // One start goes on all the time, and only the selections fail.
    app.entry.readyMs = 20_000;
    const failed: [number, unknown][] = [];
    const startedAt = Date.now();
    vi.mocked(console.log).mockImplementation((line) => {
      const { event, reason } = JSON.parse(String(line)) as Record<string, unknown>;
      if (event === "failed") failed.push([Date.now() - startedAt, reason]);
    });
    let selections = 0;
    app.onStandby = async (request) => {
      if ((await request.text()).includes('"probe":true')) selections++;
      await sleep(5);
      if (Date.now() >= startedAt + 12_000) return new Response("x");
      throw new Error("x");
    };
    await traffic(app, 14_000);
    expect(selections).toBeGreaterThan(200);
    expect(failed.slice(0, 4)).toEqual([
      [5, "unreachable"],
      [5_005, "unreachable"],
      [10_005, "unreachable"],
      [12_005, "misconfigured"],
    ]);
    await traffic(app, 10_000, 500);
  });

  it("reads the standby once for 50 requests after the Durable Object was recreated", async () => {
    const app = await setupV1();
    app.deploy({ revision: "v1" });
    let selections = 0;
    app.onStandby = async (request, deliver) => {
      if ((await request.clone().text()).includes('"probe":true')) selections++;
      return deliver();
    };
    const answers = await settle(Promise.all(Array.from({ length: 50 }, () => app.fetch())));
    expect(answers.value.every((response) => response.status === 200)).toBe(true);
    expect(selections).toBe(1);
  });

  it("prefers the current version to a later outdated one", async () => {
    const app = versionedApp();
    app.standby.preset(IMAGE, { rev: "v1", at: "1" });
    app.entry.preset(IMAGE, { rev: "v2", at: "2" });
    app.deploy({ revision: "v1" });
    expect((await ask(app)).body).toBe("v1");
    await vi.advanceTimersByTimeAsync(1_000);
  });

  it("chooses the standby at once when the entry exits while the standby is being read", async () => {
    const app = versionedApp();
    app.entry.preset(IMAGE, { rev: "v1", at: "2" });
    app.standby.preset(IMAGE, { rev: "v0", at: "1" });
    app.onStandby = async (_request, deliver) => {
      await sleep(500);
      return deliver();
    };
    app.deploy({ revision: "v2" });
    const answer = app.fetch();
    await vi.advanceTimersByTimeAsync(100);
    app.entry.exit();
    const { value, ms } = await settle(answer);
    expect(await value.text()).toBe("v0");
    expect(100 + ms).toBeLessThan(1_100);
    await vi.advanceTimersByTimeAsync(5_000);
  });

  it("keeps another container that became active while the review was reading", async () => {
    const app = versionedApp();
    app.entry.preset(IMAGE, { at: "1" });
    app.deploy();
    await ask(app);
    await vi.advanceTimersByTimeAsync(30_000);
    app.onStandby = async (request, deliver) => {
      if ((await request.clone().text()).includes('"probe":false')) await sleep(500);
      return deliver();
    };
    await ask(app); // Begins the review, which sees that the entry has stopped.
    await vi.advanceTimersByTimeAsync(1);
    app.entry.exit();
    app.standby.preset(IMAGE, { at: "2" });
    expect((await ask(app)).status).toBe(200);
    vi.mocked(console.log).mockClear();
    const probes = app.standby.probes.length;
    await vi.advanceTimersByTimeAsync(600);
    expect((await ask(app)).ms).toBe(0);
    expect(app.standby.probes).toHaveLength(probes);
    expect(logs()).toEqual([]);
  });

  it("does not forget another container in the same place when an old request fails late", async () => {
    const app = versionedApp();
    app.standby.preset(IMAGE, { at: "1" });
    app.deploy();
    await ask(app);
    let fails = true;
    app.standby.app = (request) => {
      if (request.method === "POST") return hang();
      return fails ? Promise.reject(new Error("x")) : new Response("new");
    };
    app.onStandby = async (request, deliver) => {
      const response = await deliver();
      if (request.method === "POST" && response.status === 502) await sleep(500);
      return response;
    };
    const late = app.fetch(post());
    await vi.advanceTimersByTimeAsync(10);
    app.standby.preset(IMAGE, { at: "2" });
    expect((await ask(app)).status).toBe(502);
    fails = false;
    expect((await ask(app)).body).toBe("new");
    const probes = app.standby.probes.length + app.entry.probes.length;
    const { value, ms } = await settle(late);
    expect(value.status).toBe(502);
    expect(ms).toBeGreaterThan(100);
    expect((await ask(app)).ms).toBe(0);
    expect(app.standby.probes.length + app.entry.probes.length).toBe(probes);
  });

  it("answers 503 when the standby returns a request twice", async () => {
    const app = versionedApp();
    app.standby.preset(IMAGE, { at: "1" });
    app.deploy();
    await ask(app);
    let calls = 0;
    app.onStandby = (request, deliver) => {
      if (isControl(request)) return deliver();
      calls++;
      return Promise.resolve(new Response(null, { status: 503, headers: { "X-Container-Control": "failed" } }));
    };
    expect((await ask(app)).status).toBe(503);
    expect(calls).toBe(2);
  });

  it("does not report a disconnected client when the call to the standby fails", async () => {
    const app = versionedApp();
    app.standby.preset(IMAGE, { at: "1" });
    app.deploy();
    await ask(app);
    vi.mocked(console.log).mockClear();
    const controller = new AbortController();
    app.onStandby = () => {
      controller.abort();
      return Promise.reject(new Error("aborted"));
    };
    await settle(app.fetch(new Request("https://api.example.test/", { signal: controller.signal })));
    expect(logs()).toEqual([]);
    app.onStandby = undefined;
    expect((await ask(app)).ms).toBe(0);
  });

  it.each(["standby:x", `standby:${"0123456789abcdef".repeat(4)}0`])(
    "serves as an entry with the name %s",
    async (name) => {
      const app = new FakeApp();
      app.deploy();
      const container = new FakeContainer();
      const { ctx } = fakeContext(container, { name, toString: () => "0123456789abcdef".repeat(4) });
      const handler = createContainerHandler(ctx, { ...baseOptions, namespace: app.namespace });
      expect((await settle(handler.fetch(get()))).value.status).toBe(200);
    },
  );
});

describe("rounds of a replacement", () => {
  it("stops both containers at the same time with stop-first", async () => {
    const app = versionedApp();
    for (const [i, container] of [app.entry, app.standby].entries()) {
      container.termMs = 2_000;
      container.preset(IMAGE, { rev: "v1", at: String(i) });
    }
    app.deploy({ updateOrder: "stop-first", revision: "v2" });
    const { body, ms } = await ask(app);
    expect(body).toBe("v2");
    expect(ms).toBeLessThan(3_000);
  });

  it("goes back to one container in seconds when an old start in the standby comes late", async () => {
    const app = await setupV1();
    const startOptions = () => sleep(1_000).then(() => ({ enableInternet: true }));
    app.deploy({ revision: "v2", startOptions });
    await traffic(app, 30, 10);
    app.deploy({ updateOrder: "stop-first", revision: "v3" });
    let twoMs = 0;
    for (let i = 0; i < 200; i++) {
      await traffic(app, 100, 100);
      if (app.running === 2) twoMs += 100;
    }
    expect(app.standby.starts).toHaveLength(1);
    expect(twoMs).toBeGreaterThan(0);
    expect(twoMs).toBeLessThan(6_000);
    expect([app.entry.rev, app.running]).toEqual(["v3", 1]);
  });

  it("lets a newer entry start first after it stopped the container", async () => {
    const app = await setupV1({ updateOrder: "stop-first" });
    app.deploy({ updateOrder: "stop-first", revision: "v2" }, "entry");
    app.entry.exit();
    const answer = app.fetch();
    // The entry of v2 is stale, and would start its own version.
    await vi.advanceTimersByTimeAsync(150);
    expect(app.entry.starts).toHaveLength(1);
    app.entry.preset(IMAGE, { rev: "v3", at: "9" });
    expect(await (await settle(answer)).value.text()).toBe("v3");
    expect(app.entry.starts).toHaveLength(1);
  });

  it("does not stop the entry with stop-first when the standby became unreachable before the stop", async () => {
    const app = await setupV1({ updateOrder: "stop-first" });
    app.deploy({ updateOrder: "stop-first", revision: "v2" });
    let reads = 0;
    app.onStandby = async (request, deliver) => {
      if (!(await request.clone().text()).includes('"probe":true')) reads++;
      if (reads > 1) throw new Error("x");
      return deliver();
    };
    const answers = await traffic(app, 10_000);
    expect(app.entry.count("signal:15")).toBe(0);
    expect(new Set(answers.map((a) => `${String(a.status)} ${a.body}`))).toEqual(new Set(["200 v1"]));
  });

  it("waits for an outdated container that is not ready yet when the standby is stale", async () => {
    const app = versionedApp();
    app.entry.preset(IMAGE, { rev: "v1", at: "1" }, { readyMs: 3_000 });
    app.deploy({ revision: "v1" });
    app.deploy({ revision: "v2" }, "entry");
    const { status, body } = await ask(app);
    expect({ status, body }).toEqual({ status: 200, body: "v1" });
    expect(reasons()).not.toContain("still_outdated");
  });

  it("waits with stop-first for a container of a stale standby that is not ready yet", async () => {
    const app = versionedApp();
    app.standby.preset(IMAGE, { rev: "v1", at: "1" }, { readyMs: 3_000 });
    app.deploy({ updateOrder: "stop-first", revision: "v1" });
    app.deploy({ updateOrder: "stop-first", revision: "v2" }, "entry");
    expect(await ask(app)).toMatchObject({ status: 200, body: "v1" });
    expect(app.entry.count("start")).toBe(0);
  });

  it("asks a standby that hangs only once before it replaces an outdated container", async () => {
    const app = versionedApp();
    app.entry.preset(IMAGE, { rev: "v1", at: "1" }, { readyMs: Infinity });
    app.onStandby = hang;
    app.deploy({ revision: "v2" });
    const { body, ms } = await ask(app);
    expect(body).toBe("v2");
    // 6 seconds to choose, 6 to begin the replacement, and 6 right before the stop.
    expect(ms).toBeLessThan(20_000);
    expect(logs()).toContainEqual(expect.objectContaining({ event: "ready", reason: "replace" }));
    await vi.advanceTimersByTimeAsync(12_000);
  });

  it("waits with stop-first until the standby can be reached", async () => {
    const app = versionedApp();
    app.onStandby = () => Promise.reject(new Error("x"));
    app.deploy({ updateOrder: "stop-first", revision: "v1" });
    const answer = app.fetch();
    await vi.advanceTimersByTimeAsync(3_500);
    expect(app.entry.count("start")).toBe(0);
    app.onStandby = undefined;
    expect((await settle(answer)).value.status).toBe(200);
  });

  it("does not ask the standby again right before the start when it cannot be reached", async () => {
    const app = versionedApp();
    app.onStandby = hang;
    app.deploy({ revision: "v1" });
    const { status, ms } = await ask(app);
    expect(status).toBe(200);
    // 6 seconds to choose, and 6 to begin the replacement.
    expect(ms).toBeGreaterThanOrEqual(12_000);
    expect(ms).toBeLessThan(12_400);
    await vi.advanceTimersByTimeAsync(6_000);
  });

  it("starts at most twice when the standby cannot be reached", async () => {
    const app = versionedApp();
    app.onStandby = () => Promise.reject(new Error("x"));
    app.entry.exits = [50, 50, 50, 50];
    app.deploy({ revision: "v1" });
    expect((await ask(app)).status).toBe(503);
    expect(app.entry.starts).toHaveLength(2);
    expect(reasons()).toContain("exited");
  });

  it("does not wait for an outdated container that cannot be stopped when the standby cannot be reached", async () => {
    const app = versionedApp();
    app.onStandby = () => Promise.reject(new Error("x"));
    app.entry.preset(IMAGE, { rev: "v1", at: "1" }, { readyMs: Infinity });
    app.entry.termMs = Infinity;
    app.entry.onDestroy = () => Promise.reject(new Error("x"));
    app.deploy({ revision: "v2", drainTimeoutMs: 1_000 });
    const { status, ms } = await ask(app);
    expect(status).toBe(503);
    expect(ms).toBeLessThan(2_000);
    expect(reasons()).toContain("destroy");
  });

  it("leaves the old container to the next review when the standby cannot be reached before the stop", async () => {
    const app = await setupV1();
    app.deploy({ revision: "v2" });
    let failures = 0;
    app.onStandby = async (request, deliver) => {
      const isRead = (await request.clone().text()).includes('"read"');
      // Between the switch and the stop.
      if (!isRead || !logs().some((l) => l.event === "switched")) return deliver();
      failures++;
      throw new Error("x");
    };
    expect((await traffic(app, 5_000)).at(-1)?.body).toBe("v2");
    expect(app.entry.count("signal:15")).toBe(0);
    expect(failures).toBe(1);
    expect(reasons()).toEqual(["unreachable"]);
    app.onStandby = undefined;
    await traffic(app, 30_000, 500);
    expect(app.running).toBe(1);
  });

  it("begins another round when the standby refuses a start", async () => {
    const app = await setupV1();
    app.deploy({ revision: "v2" });
    let refused = false;
    app.onStandby = async (request, deliver) => {
      if (refused || !(await request.clone().text()).includes('"start"')) return deliver();
      refused = true;
      return Response.json({ protocol: 1, sameVersion: false, result: "different_version" });
    };
    expect((await traffic(app, 2_000)).at(-1)?.body).toBe("v2");
    expect(reasons()).toEqual([]);
  });

  it("tells apart two entries that were created in the same millisecond", async () => {
    const app = await setupV1();
    const entries: unknown[] = [];
    app.onStandby = async (request, deliver) => {
      if (isControl(request)) entries.push((await request.clone().json<{ entry: unknown }>()).entry);
      return deliver();
    };
    const answers = [1, 2].map(() => {
      app.deploy({ revision: "v1" }, "entry");
      return app.fetch();
    });
    await settle(Promise.all(answers));
    expect(new Set(entries).size).toBe(2);
  });

  it("keeps an outdated container that became active while its image was not known", async () => {
    const app = versionedApp();
    app.entry.preset(IMAGE, { rev: "v1", at: "1" }, { imageMs: 2_000 });
    const startedAt = Date.now();
    app.entry.readiness = () => (Date.now() - startedAt < 2_000 ? hang() : sleep(50).then(() => new Response("ok")));
    app.standby.readyMs = 2_000;
    app.deploy({ revision: "v2" });
    const answers = await traffic(app, 10_000);
    expect(new Set(answers.map((a) => a.status))).toEqual(new Set([200]));
    expect(sequence(answers.map((a) => a.body))).toEqual(["v1", "v2"]);
    // None waits any more once the first one was answered at once.
    const first = answers.findIndex((a) => a.ms <= CHOICE_MS);
    expect(answers.slice(first).every((a) => a.ms <= CHOICE_MS)).toBe(true);
  });

  it("replaces an outdated container that only got its image while it was starting", async () => {
    const app = versionedApp();
    app.entry.preset(IMAGE, { rev: "v1", at: "1" }, { imageMs: 250, readyMs: 250 });
    app.deploy({ revision: "v2" });
    expect((await ask(app)).status).toBe(200);
    await traffic(app, 2_000);
    expect(app.entry.rev ?? app.standby.rev).toBe("v2");
    expect(logs()).toContainEqual(expect.objectContaining({ event: "ready", reason: "replace" }));
    expect(app.running).toBe(1);
  });

  // No container answers when the request chooses, so the replacement has to look for itself.
  it.each(places)("starts where no container answers when both are outdated: %s", async (ready) => {
    const app = versionedApp();
    const other = ready === "entry" ? "standby" : "entry";
    app[ready].preset(IMAGE, { rev: "v0", at: "1" });
    app[other].preset(IMAGE, { rev: "v1", at: "2" });
    let checks = 0;
    app[ready].readiness = () => (checks++ === 0 ? Promise.reject(new Error("x")) : new Response("ok"));
    app[other].readiness = () => (app[other].rev === "v2" ? new Response("ok") : Promise.reject(new Error("x")));
    app.deploy({ revision: "v2" });
    await ask(app);
    await vi.advanceTimersByTimeAsync(3_000);
    expect([app[ready].starts.length, app[other].starts.length]).toEqual([0, 1]);
    expect(app.running).toBe(1);
  });

  it.each(places)("starts in place of the older one when both are outdated and do not answer: %s", async (older) => {
    const app = versionedApp();
    const other = older === "entry" ? "standby" : "entry";
    app[older].preset(IMAGE, { rev: "v0", at: "999" });
    app[other].preset(IMAGE, { rev: "v1", at: "1000" });
    for (const container of [app.entry, app.standby]) {
      container.readiness = () => (container.rev === "v2" ? new Response("ok") : Promise.reject(new Error("x")));
    }
    app.deploy({ revision: "v2" });
    expect((await ask(app)).body).toBe("v2");
    await vi.advanceTimersByTimeAsync(1_000);
    expect([app[older].starts.length, app[other].starts.length]).toEqual([1, 0]);
  });

  it("keeps the active one of two that were started at the same time", async () => {
    const app = versionedApp();
    for (const container of [app.entry, app.standby]) container.preset(IMAGE, { at: "5" });
    let checks = 0;
    app.entry.readiness = () => (checks++ === 0 ? Promise.reject(new Error("x")) : new Response("ok"));
    app.deploy();
    await ask(app);
    await vi.advanceTimersByTimeAsync(1_000);
    expect([app.entry.running, app.standby.running]).toEqual([false, true]);
  });

  it("keeps a current container rather than one whose image is not known", async () => {
    const app = versionedApp();
    app.entry.preset(IMAGE, {}, { imageMs: Infinity, readyMs: Infinity });
    app.standby.preset(IMAGE, {}, { readyMs: 500 });
    app.deploy({ updateOrder: "stop-first" });
    expect((await ask(app)).ms).toBeLessThan(1_500);
    await vi.advanceTimersByTimeAsync(1_000);
    expect([app.entry.running, app.standby.running]).toEqual([false, true]);
    expect(app.standby.starts).toHaveLength(0);
  });

  it("tells the standby which container to stop", async () => {
    const app = versionedApp();
    app.standby.preset(IMAGE, { rev: "v1", at: "1" });
    app.onStandby = async (request, deliver) => {
      // Another instance replaces it at the last moment.
      if ((await request.clone().text()).includes('"stop"')) app.standby.preset(IMAGE, { rev: "v2", at: "9" });
      return deliver();
    };
    app.deploy({ revision: "v2" });
    await traffic(app, 1_000);
    expect(app.standby.rev).toBe("v2");
    expect(app.standby.count("signal:15")).toBe(0);
  });

  it("fails after one start in the standby whose answer is lost", async () => {
    const app = await setupV1();
    let starts = 0;
    app.onStandby = async (request, deliver) => {
      if (!(await request.clone().text()).includes('"op":"start"')) return deliver();
      starts++;
      throw new Error("x");
    };
    app.deploy({ revision: "v2" });
    await traffic(app, 2_000);
    expect(starts).toBe(1);
    expect(events()).toEqual([["failed", "unreachable"]]);
  });

  it("gives the standby the time for a start that fails and a stop", async () => {
    const app = await setupV1();
    app.standby.readyMs = Infinity;
    app.standby.termMs = Infinity;
    app.deploy({ revision: "v2", startupTimeoutMs: 1_000, drainTimeoutMs: 30_000 });
    await ask(app);
    await vi.advanceTimersByTimeAsync(32_000);
    expect(reasons()).toEqual(["not_ready"]);
  });

  it("begins another round when the standby refuses a stop", async () => {
    const app = await setupV1();
    app.deploy({ revision: "v2" });
    await traffic(app, 2_000);
    vi.mocked(console.log).mockClear();
    app.deploy({ revision: "v3" });
    let stops = 0;
    app.onStandby = async (request, deliver) => {
      const refused = (await request.clone().text()).includes('"stop"');
      if (refused) stops++;
      return refused ? Response.json({ protocol: 1, sameVersion: false, result: "different_version" }) : deliver();
    };
    expect((await traffic(app, 2_000)).at(-1)?.body).toBe("v3");
    expect(stops).toBe(4);
    expect(reasons()).toEqual(["stale"]);
  });

  it("does not understand an answer without a result", async () => {
    const app = await setupV1();
    app.deploy({ revision: "v2" });
    app.onStandby = () => Promise.resolve(Response.json({ protocol: 1, sameVersion: true }));
    expect((await traffic(app, 1_000)).every((a) => a.body === "v1")).toBe(true);
    expect(new Set(reasons())).toEqual(new Set(["misconfigured"]));
  });

  it("starts nothing in the entry with stop-first when the container of a stale standby started last", async () => {
    const app = versionedApp();
    const startOptions = () => sleep(300).then(() => ({ enableInternet: true }));
    app.deploy({ updateOrder: "stop-first", revision: "v1" });
    app.deploy({ updateOrder: "stop-first", revision: "v2", startOptions }, "entry");
    const answer = app.fetch();
    await vi.advanceTimersByTimeAsync(100);
    app.standby.preset(IMAGE, { rev: "v1", at: "1" });
    const { value } = await settle(answer);
    expect([value.status, await value.text()]).toEqual([200, "v1"]);
    expect(app.entry.count("start")).toBe(0);
    expect(app.maxRunning).toBe(1);
  });

  it("joins a container that inspect() reports before running does", async () => {
    const app = versionedApp();
    app.entry.startError = (container) => {
      container.startError = undefined;
      container.preset(IMAGE, { at: "1" });
      container.hiddenFromRunning = true;
      setTimeout(() => (container.hiddenFromRunning = false), 50);
      throw new Error("already running");
    };
    app.deploy();
    const { status, ms } = await ask(app);
    expect(status).toBe(200);
    expect(ms).toBeLessThan(150);
    expect(app.entry.starts).toHaveLength(0);
  });

  it("calls the standby again after one call threw", async () => {
    const app = await setupV1();
    app.deploy({ revision: "v2" });
    app.onStandby = () => Promise.reject(new Error("x"));
    await traffic(app, 500);
    app.onStandby = undefined;
    expect((await traffic(app, 32_000, 500)).at(-1)?.body).toBe("v2");
  });
});
