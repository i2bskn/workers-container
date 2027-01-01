import { vi } from "vitest";
import type { ContainerContext, ContainerHandlerOptions } from "../src/index.js";

type Container = NonNullable<ContainerContext["container"]>;
type StartArgs = Parameters<Container["start"]>[0];

interface Instance {
  image: string;
  labels: Record<string, string>;
  startedAt: number;
  imageMs: number;
  readyMs: number;
}

export const IMAGE = "registry.example.test/api@sha256:new";
export const OLD_IMAGE = "registry.example.test/api@sha256:old";
export const READINESS_PATH = "/health";

/** Never settles, like a platform call that hangs. */
export const hang = (): Promise<never> => new Promise(() => undefined);

/**
 * A container as a state machine on the fake clock. Each knob applies to the next start() or call. `calls` records
 * the platform calls in order, and `probes` and `forwarded` the HTTP requests that reached the port.
 */
export class FakeContainer implements Container {
  /** From start() until inspect() reports the image. */
  imageMs = 50;
  /** From start() until the readiness path answers. */
  readyMs = 300;
  /** From SIGTERM until the process exits. Infinity ignores the signal. */
  termMs = 200;
  /** For each start(), when the process exits on its own. undefined keeps it running. */
  exits: (number | undefined)[] = [];
  startError: ((container: FakeContainer) => void) | undefined;
  onInspect: (() => Promise<never>) | undefined;
  onSetInactivityTimeout: (() => Promise<never>) | undefined;
  onDestroy: (() => Promise<never>) | undefined;
  signalError: Error | undefined;
  /** The readiness answer once the server listens. */
  readiness: () => Response | Promise<Response> = () => new Response("ok");
  app: (request: Request) => Response | Promise<Response> = () => new Response("app");

  readonly calls: string[] = [];
  readonly starts: StartArgs[] = [];
  readonly timeouts: number[] = [];
  readonly ports: number[] = [];
  readonly probes: {
    url: string;
    method: string;
    redirect: string | undefined;
    at: number;
    signal: AbortSignal | undefined;
  }[] = [];
  readonly forwarded: { request: Request; redirect: string | undefined }[] = [];
  readonly monitor = vi.fn();
  private instance: Instance | undefined;

  get running(): boolean {
    return this.instance !== undefined;
  }

  get image(): string | undefined {
    return this.instance?.image;
  }

  /** Puts a container in place as if it had been started earlier, without recording a start() call. */
  preset(
    image: string,
    labels: Record<string, string> = {},
    timing: { imageMs?: number; readyMs?: number } = {},
  ): void {
    this.instance = { image, labels, startedAt: Date.now(), imageMs: 0, readyMs: 0, ...timing };
  }

  exit(): void {
    this.instance = undefined;
  }

  start(options: StartArgs): void {
    this.calls.push("start");
    if (this.startError) {
      this.startError(this);
    }
    if (this.instance) throw new Error("start() cannot be called on a container that is already running.");
    this.starts.push(options);
    this.preset(options.image, options.labels, { imageMs: this.imageMs, readyMs: this.readyMs });
    this.exitLater(this.exits.shift());
  }

  inspect(): Promise<{ image: string; labels: Record<string, string> } | null> {
    this.calls.push("inspect");
    if (this.onInspect) return this.onInspect();
    if (!this.instance) return Promise.resolve(null);
    const { image, labels, startedAt, imageMs } = this.instance;
    return Promise.resolve({ image: Date.now() - startedAt < imageMs ? "" : image, labels });
  }

  signal(signal: number): void {
    this.calls.push(`signal:${String(signal)}`);
    if (this.signalError) throw this.signalError;
    if (!this.instance) throw new Error("signal() cannot be called on a container that is not running.");
    if (this.termMs !== Infinity) this.exitLater(this.termMs);
  }

  destroy(): Promise<void> {
    this.calls.push("destroy");
    if (this.onDestroy) return this.onDestroy();
    this.exit();
    return Promise.resolve();
  }

  setInactivityTimeout(durationMs: number): Promise<void> {
    this.calls.push("setInactivityTimeout");
    this.timeouts.push(durationMs);
    return this.onSetInactivityTimeout ? this.onSetInactivityTimeout() : Promise.resolve();
  }

  getTcpPort(port: number): { fetch(input: Request | string, init?: RequestInit): Promise<Response> } {
    this.ports.push(port);
    return {
      fetch: async (input, init) => {
        const probe = typeof input === "string";
        if (probe) {
          const { method = "GET", redirect, signal } = init ?? {};
          this.probes.push({ url: input, method, redirect, at: Date.now(), signal: signal ?? undefined });
        } else {
          this.forwarded.push({ request: input, redirect: init?.redirect });
        }
        if (!this.instance || Date.now() - this.instance.startedAt < this.instance.readyMs) {
          throw new Error("Container is not listening to port 8080");
        }
        return probe ? this.readiness() : this.app(input);
      },
    };
  }

  count(call: string): number {
    return this.calls.filter((c) => c === call).length;
  }

  private exitLater(ms: number | undefined): void {
    const instance = this.instance;
    if (ms === undefined) return;
    setTimeout(() => {
      if (this.instance === instance) this.instance = undefined;
    }, ms);
  }
}

/** Has only the members the handler may use: touching ctx.storage or ctx.waitUntil fails the test. */
export function fakeContext(container: FakeContainer) {
  const blocked: Promise<unknown>[] = [];
  const ctx: ContainerContext = {
    container,
    blockConcurrencyWhile(callback) {
      const result = callback();
      blocked.push(result);
      return result;
    },
  };
  const strict = new Proxy(ctx, {
    get(target, key, receiver): unknown {
      if (!(key in target)) throw new Error(`ctx.${String(key)} must not be used`);
      return Reflect.get(target, key, receiver);
    },
  });
  return { ctx: strict, blocked };
}

export const baseOptions: ContainerHandlerOptions = {
  image: IMAGE,
  port: 8080,
  readinessPath: READINESS_PATH,
  startOptions: { enableInternet: true },
};

export const get = (path = "/"): Request => new Request(`https://api.example.test${path}`);

/** Runs the fake clock until the promise settles, and returns its value and how long it took. */
export async function settle<T>(promise: Promise<T>, maxMs = 300_000): Promise<{ value: T; ms: number }> {
  const startedAt = Date.now();
  let done: { value: T; ms: number } | undefined;
  let failure: { error: unknown } | undefined;
  promise.then(
    (value) => (done = { value, ms: Date.now() - startedAt }),
    (error: unknown) => (failure = { error }),
  );
  for (let elapsed = 0; elapsed <= maxMs; elapsed += 10) {
    await vi.advanceTimersByTimeAsync(elapsed === 0 ? 0 : 10);
    if (failure) throw failure.error;
    if (done) return done;
  }
  throw new Error(`not settled within ${String(maxMs)} ms`);
}

/** The JSON lines written to the console since the spy was installed. */
export function logs(): Record<string, unknown>[] {
  return vi.mocked(console.log).mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
}
