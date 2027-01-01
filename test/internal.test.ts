/** Behavior that may change without notice. The promised behavior is in test/contract.test.ts. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createContainerHandler, type ContainerHandlerOptions } from "../src/index.js";
import { FakeContainer, IMAGE, OLD_IMAGE, baseOptions, fakeContext, get, hang, logs, settle } from "./fake.js";

function setup(options: Partial<ContainerHandlerOptions> = {}, prepare?: (container: FakeContainer) => void) {
  const container = new FakeContainer();
  prepare?.(container);
  const { ctx, blocked } = fakeContext(container);
  return { container, blocked, handler: createContainerHandler(ctx, { ...baseOptions, ...options }) };
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  const timers = vi.getTimerCount();
  vi.useRealTimers();
  vi.restoreAllMocks();
  expect(timers).toBe(0);
});

describe("start", () => {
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
      c.exits = [50];
      c.readyMs = 0;
      c.readiness = () => new Response(null, { status: c.starts.length === 2 ? 200 : 503 });
    });
    expect((await settle(handler.fetch(get()))).ms).toBe(200);
  });

  it("treats null from inspect() as stopped", async () => {
    const { container, handler } = setup({}, (c) => {
      vi.spyOn(c, "inspect").mockResolvedValueOnce(null);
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
    expect(logs()).toEqual([]);
  });

  it("starts again when the container stops during the last inspect()", async () => {
    const { container, handler } = setup({}, (c) => {
      c.exits = [350];
      const inspect = c.inspect.bind(c);
      vi.spyOn(c, "inspect").mockImplementationOnce(async () => {
        const info = await inspect();
        await new Promise((resolve) => setTimeout(resolve, 200));
        return info;
      });
    });
    expect((await settle(handler.fetch(get()))).value.status).toBe(200);
    expect(container.count("start")).toBe(2);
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
    const cold = setup();
    await settle(cold.handler.fetch(get()));
    expect(logs()).toEqual([{ event: "ready", durationMs: 300, reason: "cold" }]);

    vi.mocked(console.log).mockClear();
    const replaced = setup({}, (c) => {
      c.preset(OLD_IMAGE);
    });
    await settle(replaced.handler.fetch(get()));
    expect(logs()).toEqual([
      { event: "stopped", durationMs: 200, reason: "image" },
      { event: "ready", durationMs: 300, reason: "replace" },
    ]);
  });
});

describe("verification", () => {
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

  it("forwards without verifying when the image stays empty", async () => {
    const { container, handler } = setup({}, (c) => {
      c.imageMs = Infinity;
    });
    expect((await settle(handler.fetch(get()))).value.status).toBe(200);
    const inspections = container.count("inspect");
    expect((await settle(handler.fetch(get()))).value.status).toBe(200);
    expect(container.count("inspect")).toBeGreaterThan(inspections);
    expect(container.count("start")).toBe(1);
  });

  it("forgets a verified container that turns out to be starting, even if it is replaced again", async () => {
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
    expect((await settle(handler.fetch(get()))).value.status).toBe(200);
  });

  it("waits until ready when a verified container turns out to be starting", async () => {
    const { container, handler } = setup();
    await settle(handler.fetch(get()));
    await vi.advanceTimersByTimeAsync(30_000);
    container.preset(IMAGE, {}, { imageMs: 400, readyMs: 400 });
    const { value, ms } = await settle(handler.fetch(get()));
    expect(value.status).toBe(200);
    expect(ms).toBe(400);
  });

  it("returns to the new revision after 30 seconds when an old instance replaced the container", async () => {
    const container = new FakeContainer();
    const old = createContainerHandler(fakeContext(container).ctx, { ...baseOptions, revision: "v1" });
    const current = createContainerHandler(fakeContext(container).ctx, { ...baseOptions, revision: "v2" });
    await settle(current.fetch(get()));
    const verifiedAt = Date.now();
    await settle(old.fetch(get()));
    expect(container.starts.at(-1)?.labels).toEqual({ rev: "v1" });

    await vi.advanceTimersByTimeAsync(verifiedAt + 29_999 - Date.now());
    await settle(current.fetch(get()));
    expect(container.starts).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect((await settle(current.fetch(get()))).value.status).toBe(200);
    expect(container.starts).toHaveLength(3);
    expect(container.starts.at(-1)?.labels).toEqual({ rev: "v2" });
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

  it("checks readiness again when a request fails while the container is being verified", async () => {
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
    await vi.advanceTimersByTimeAsync(150); // In the inspect() after the readiness check.
    failSlow?.(new Error("reset"));
    expect((await settle(slow)).value.status).toBe(502);
    expect((await settle(next)).value.status).toBe(200);
    const probes = container.probes.length;
    await settle(handler.fetch(get()));
    expect(container.probes).toHaveLength(probes + 1);
  });

  it("checks readiness again when the deadline passed while a verified container was being replaced", async () => {
    const { container, handler } = setup({
      startupTimeoutMs: 8_000,
      drainTimeoutMs: 0,
      startOptions: () => new Promise((resolve) => setTimeout(resolve, 4_900, { enableInternet: true })),
    });
    await settle(handler.fetch(get()));
    await vi.advanceTimersByTimeAsync(30_000);
    container.preset(OLD_IMAGE);
    container.readyMs = 9_000;
    container.exits = [7_000];
    expect((await settle(handler.fetch(get()))).value.status).toBe(503);
    expect(container.running).toBe(true);
    expect((await settle(handler.fetch(get()))).value.status).toBe(200);
  });

  it("gives up as still_outdated when the started container never matches", async () => {
    const { container, handler } = setup({ revision: "v2" });
    vi.spyOn(container, "inspect").mockImplementation(() => Promise.resolve({ image: IMAGE, labels: {} }));
    expect((await settle(handler.fetch(get()))).value.status).toBe(503);
    expect(container.count("start")).toBe(2);
    expect(container.running).toBe(false);
    expect(logs().at(-1)).toMatchObject({ event: "failed", reason: "still_outdated" });
  });
});

describe("limits", () => {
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

  it("goes on when inspect() hangs or fails, and inspects again on the next request", async () => {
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
      expect((await settle(handler.fetch(get()))).value.status).toBe(200);
      expect(container.count("inspect")).toBeGreaterThan(inspections);
      expect(container.count("start")).toBe(1);
    }
  });

  it("keeps a verified container without extending it when inspect() fails", async () => {
    const { container, handler } = setup();
    await settle(handler.fetch(get()));
    const probes = container.probes.length;
    await vi.advanceTimersByTimeAsync(30_000);
    container.onInspect = () => Promise.reject(new Error("x"));
    const inspections = container.count("inspect");
    await settle(handler.fetch(get()));
    await settle(handler.fetch(get()));
    expect(container.count("inspect")).toBe(inspections + 2);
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
    expect(ms).toBe(5_000);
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

  it("fails when destroy() hangs, and tries again on the next request", async () => {
    const { container, handler } = setup({ drainTimeoutMs: 1_000 }, (c) => {
      c.preset(OLD_IMAGE);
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
      c.onDestroy = hang;
    });
    const { value, ms } = await settle(handler.fetch(get()));
    expect(value.status).toBe(503);
    expect(ms).toBe(6_300);
    expect(logs().at(-1)).toMatchObject({ event: "failed", reason: "destroy" });
  });

  it("uses short readiness requests for at most half of startupTimeoutMs", async () => {
    const { container, handler } = setup({ startupTimeoutMs: 2_000 }, (c) => {
      c.readyMs = 0;
      c.readiness = hang;
    });
    await settle(handler.fetch(get()));
    const startedAt = container.probes[0]?.at ?? 0;
    expect(container.probes.map((p) => p.at - startedAt)).toEqual([0, 300, 600, 900, 1_200]);
  });

  it("limits each readiness request to 200 ms at first and to 1 second later", async () => {
    const { container, handler } = setup({ startupTimeoutMs: 10_000 }, (c) => {
      c.readyMs = 0;
      c.readiness = hang;
    });
    const { ms } = await settle(handler.fetch(get()));
    expect(ms).toBe(10_000 + 200); // The stop takes 200 ms.
    expect(container.probes.every((p) => p.signal?.aborted)).toBe(true);
    const gaps = container.probes.slice(1).map((p, i) => p.at - (container.probes[i]?.at ?? 0));
    expect(gaps.slice(0, 7)).toEqual([300, 300, 300, 300, 300, 300, 300]);
    expect(new Set(gaps.slice(7))).toEqual(new Set([1_100]));
    expect(logs()[0]).toEqual({ event: "stopped", durationMs: 200, reason: "not_ready" });
  });

  it("leaves the container running at the deadline, and the next request goes on waiting", async () => {
    // The deadline is 8 + 3 + 10 seconds. The first container exits at 11.9, and the second one starts at about 17.
    const { container, handler } = setup(
      {
        startupTimeoutMs: 8_000,
        drainTimeoutMs: 3_000,
        startOptions: () => new Promise((resolve) => setTimeout(resolve, 4_900, { enableInternet: true })),
      },
      (c) => {
        c.readyMs = 9_000;
        c.exits = [7_000];
        c.readiness = hang;
      },
    );
    const { value, ms } = await settle(handler.fetch(get()));
    expect(value.status).toBe(503);
    expect(ms).toBe(21_000);
    expect(logs()).toEqual([{ event: "failed", durationMs: 21_000, reason: "deadline" }]);
    expect(container.running).toBe(true);
    expect(container.count("signal:15")).toBe(0);

    container.readiness = () => new Response("ok");
    expect((await settle(handler.fetch(get()))).value.status).toBe(200);
    expect(container.count("start")).toBe(2);
  });

  it("succeeds after the deadline when the last inspect() hangs", async () => {
    // The deadline is 8 + 0 + 10 seconds. The second container is ready at about 17.8.
    const { container, handler } = setup(
      {
        startupTimeoutMs: 8_000,
        drainTimeoutMs: 0,
        startOptions: () => new Promise((resolve) => setTimeout(resolve, 4_900, { enableInternet: true })),
      },
      (c) => {
        c.readyMs = 1_000;
        c.exits = [7_000];
        c.onInspect = hang;
        c.readiness = () => new Response(null, { status: c.starts.length === 2 ? 200 : 503 });
      },
    );
    const { value, ms } = await settle(handler.fetch(get()));
    expect(value.status).toBe(200);
    expect(ms).toBeGreaterThan(18_000);
    expect(container.count("start")).toBe(2);
  });

  it("does not start a container after a stop that passed the deadline", async () => {
    // The deadline is 1 + 0 + 10 seconds.
    const { container, handler } = setup({ startupTimeoutMs: 1_000, drainTimeoutMs: 0 }, (c) => {
      c.preset(IMAGE, {}, { readyMs: Infinity });
      c.termMs = Infinity;
      const destroy = c.destroy.bind(c);
      vi.spyOn(c, "destroy").mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 4_900));
        await destroy();
      });
      const inspect = c.inspect.bind(c);
      vi.spyOn(c, "inspect").mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 4_900));
        return inspect();
      });
    });
    setTimeout(() => {
      container.exit();
    }, 5_420);
    setTimeout(() => {
      container.preset(OLD_IMAGE);
    }, 5_550);
    const { value, ms } = await settle(handler.fetch(get()));
    expect(value.status).toBe(503);
    expect(ms).toBeGreaterThan(11_000);
    expect(container.count("start")).toBe(0);
    expect(logs().at(-1)).toMatchObject({ event: "failed", reason: "deadline" });
  });

  it("finishes a stop that passes the deadline before it fails", async () => {
    // The deadline is 1 + 20 + 10 seconds. The image is known to be outdated at 26.4 seconds, and the stop takes 5.9.
    const { container, handler } = setup({ startupTimeoutMs: 20_000, drainTimeoutMs: 1_000 }, (c) => {
      c.preset(OLD_IMAGE, {}, { imageMs: 21_500, readyMs: 21_500 });
      c.termMs = Infinity;
      const destroy = c.destroy.bind(c);
      vi.spyOn(c, "destroy").mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 4_900));
        await destroy();
      });
    });
    vi.spyOn(container, "inspect").mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 4_900));
      return { image: Date.now() < 1_800_000_000_000 + 21_500 ? "" : OLD_IMAGE, labels: {} };
    });
    const { value, ms } = await settle(handler.fetch(get()));
    expect(value.status).toBe(503);
    expect(ms).toBeGreaterThan(31_000);
    expect(container.running).toBe(false);
    expect(container.count("start")).toBe(0);
    expect(logs().map((l) => [l.event, l.reason])).toEqual([
      ["stopped", "image"],
      ["failed", "deadline"],
    ]);
  });
});

it("logs every event, with forced for a container that had to be destroyed", async () => {
  const replaced = setup({ drainTimeoutMs: 1_000 }, (c) => {
    c.preset(OLD_IMAGE);
    c.termMs = Infinity;
    c.onSetInactivityTimeout = () => Promise.reject(new Error("x"));
    c.app = () => Promise.reject(new Error("x"));
  });
  await settle(replaced.handler.fetch(get()));
  expect(logs()).toEqual([
    { event: "inactivity_timeout_failed" },
    { event: "stopped", durationMs: 1_000, reason: "image", forced: true },
    { event: "inactivity_timeout_failed" },
    { event: "ready", durationMs: 300, reason: "replace" },
    { event: "forward_failed", durationMs: 0 },
  ]);
});

describe("logs", () => {
  const reasons = () => logs().map((l) => [l.event, l.reason]);

  it("does not report ready for a container that another instance started", async () => {
    const { handler } = setup({}, (c) => {
      c.startError = () => {
        c.preset(IMAGE);
      };
    });
    await settle(handler.fetch(get()));
    expect(logs()).toEqual([]);
  });

  it("reports replace when the second check finds an outdated container", async () => {
    const { handler } = setup({}, (c) => {
      c.preset(OLD_IMAGE, {}, { imageMs: 250, readyMs: 250 });
    });
    await settle(handler.fetch(get()));
    expect(reasons()).toEqual([
      ["stopped", "image"],
      ["ready", "replace"],
    ]);
  });

  it("reports destroy when a container that is not ready cannot be destroyed", async () => {
    const { handler } = setup({ startupTimeoutMs: 1_000, drainTimeoutMs: 0 }, (c) => {
      c.readyMs = Infinity;
      c.onDestroy = hang;
    });
    await settle(handler.fetch(get()));
    expect(reasons()).toEqual([["failed", "destroy"]]);
  });

  it("reports exited when the new container stops twice after a replacement", async () => {
    const { handler } = setup({}, (c) => {
      c.preset(OLD_IMAGE);
      c.exits = [50, 50];
    });
    await settle(handler.fetch(get()));
    expect(reasons()).toEqual([
      ["stopped", "image"],
      ["failed", "exited"],
    ]);
  });

  it("does not count the last inspect() in the duration of ready", async () => {
    const { handler } = setup({}, (c) => {
      c.onInspect = hang;
    });
    await settle(handler.fetch(get()));
    expect(logs()).toEqual([{ event: "ready", durationMs: 300, reason: "cold" }]);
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
    expect(reasons()).toEqual([["ready", "cold"]]);
  });
});

it("never calls monitor()", async () => {
  // ctx.waitUntil() is covered by fakeContext(), which throws on members other than those the handler may use.
  const { container, handler } = setup({}, (c) => {
    c.preset(OLD_IMAGE);
    c.exits = [50];
  });
  await settle(handler.fetch(get()));
  container.exit();
  await settle(handler.fetch(get()));
  expect(container.monitor).not.toHaveBeenCalled();
});
