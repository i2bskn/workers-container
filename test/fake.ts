import { vi } from "vitest";
import {
  createContainerHandler,
  type ContainerContext,
  type ContainerHandler,
  type ContainerHandlerOptions,
} from "../src/index.js";

type Container = NonNullable<ContainerContext["container"]>;
type StartArgs = Parameters<Container["start"]>[0];

interface Instance {
  image: string;
  labels: Record<string, string>;
  startedAt: number;
  imageMs: number;
  readyMs: number;
  /** After SIGTERM, requests in progress finish but new ones are refused. */
  draining: boolean;
  /** Called when the process exits, which breaks the requests in progress. */
  onExit: Set<() => void>;
}

export type UpdateOrder = NonNullable<ContainerHandlerOptions["updateOrder"]>;
export const ORDERS: UpdateOrder[] = ["start-first", "stop-first"];
export const IMAGE = "registry.example.test/api@sha256:new";
export const OLD_IMAGE = "registry.example.test/api@sha256:old";
export const READINESS_PATH = "/health";

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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
  /** How long inspect() takes. It reports the state at its end. */
  inspectMs = 2;
  /** Whether new requests are accepted between SIGTERM and the exit. */
  acceptsAfterSigterm = false;
  /** Makes running false while inspect() still reports the container. */
  hiddenFromRunning = false;
  startError: ((container: FakeContainer) => void) | undefined;
  onInspect: (() => Promise<never>) | undefined;
  onSetInactivityTimeout: (() => Promise<never>) | undefined;
  onDestroy: (() => Promise<never>) | undefined;
  signalError: Error | undefined;
  /** The readiness answer once the server listens. */
  readiness: (url: string) => Response | Promise<Response> = () => new Response("ok");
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
  /** Called after the container started or exited. */
  onChange: (() => void) | undefined;
  private instance: Instance | undefined;

  get running(): boolean {
    return this.instance !== undefined && !this.hiddenFromRunning;
  }

  get image(): string | undefined {
    return this.instance?.image;
  }

  /** The revision label of the running container. */
  get rev(): string | undefined {
    return this.instance?.labels.rev;
  }

  /** Puts a container in place as if it had been started earlier, without recording a start() call. */
  preset(
    image: string,
    labels: Record<string, string> = {},
    timing: { imageMs?: number; readyMs?: number } = {},
  ): void {
    this.exit();
    const state = { draining: false, onExit: new Set<() => void>() };
    this.instance = { image, labels, startedAt: Date.now(), imageMs: 0, readyMs: 0, ...timing, ...state };
    this.onChange?.();
  }

  exit(): void {
    const exited = this.instance;
    this.instance = undefined;
    exited?.onExit.forEach((notify) => {
      notify();
    });
    this.onChange?.();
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

  async inspect(): Promise<{ image: string; labels: Record<string, string> } | null> {
    this.calls.push("inspect");
    if (this.onInspect) return this.onInspect();
    if (this.inspectMs > 0) await sleep(this.inspectMs);
    if (!this.instance) return null;
    const { image, labels, startedAt, imageMs } = this.instance;
    return { image: Date.now() - startedAt < imageMs ? "" : image, labels };
  }

  signal(signal: number): void {
    this.calls.push(`signal:${String(signal)}`);
    if (this.signalError) throw this.signalError;
    if (!this.instance) throw new Error("signal() cannot be called on a container that is not running.");
    if (this.termMs === Infinity) return;
    this.instance.draining = !this.acceptsAfterSigterm;
    this.exitLater(this.termMs);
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
        const instance = this.instance;
        if (!instance || instance.draining || Date.now() - instance.startedAt < instance.readyMs) {
          throw new Error("Container is not listening to port 8080");
        }
        return new Promise((resolve, reject) => {
          const onExit = () => {
            reject(new Error("Network connection lost."));
          };
          instance.onExit.add(onExit);
          const answer = async () => (probe ? this.readiness(input) : this.app(input));
          answer()
            .then(resolve, reject)
            .finally(() => instance.onExit.delete(onExit));
        });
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
      if (this.instance === instance) this.exit();
    }, ms);
  }
}

/** Has only the members the handler may use: touching ctx.storage or ctx.waitUntil fails the test. */
export function fakeContext(container: FakeContainer, id: ContainerContext["id"] = { toString: () => ENTRY_ID }) {
  const blocked: Promise<unknown>[] = [];
  const ctx: ContainerContext = {
    id,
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

const ENTRY_ID = "0123456789abcdef".repeat(4);
/** Each Durable Object has an ID of its own. */
const STANDBY_ID = "fedcba9876543210".repeat(4);
const STANDBY_NAME = `standby:${ENTRY_ID}`;

export const baseOptions: Omit<ContainerHandlerOptions, "namespace"> = {
  image: IMAGE,
  port: 8080,
  readinessPath: READINESS_PATH,
  startOptions: { enableInternet: true },
};

/**
 * Two Durable Objects of one class: the entry, and the standby that the handler of the entry calls through the
 * namespace. Each has its own container. A deployment replaces the handlers, and what the old ones still do goes on.
 */
export class FakeApp {
  readonly entry = new FakeContainer();
  readonly standby = new FakeContainer();
  /** What was passed to blockConcurrencyWhile(). */
  readonly blocked: Promise<unknown>[] = [];
  /** The most containers that ran at the same time. */
  maxRunning = 0;
  /** Replaces the calls to the standby. deliver() passes the request on. */
  onStandby: ((request: Request, deliver: () => Promise<Response>) => Promise<Response>) | undefined;
  /** Whether a deployment ends what the old handlers do, as when their Durable Objects are reset. */
  vanish = false;
  private readonly ends = new Map<string, () => void>();
  private created = 0;
  private entryHandler: ContainerHandler | undefined;
  private standbyHandler: ContainerHandler | undefined;

  readonly namespace: ContainerHandlerOptions["namespace"] = {
    getByName: (name) => {
      if (name !== STANDBY_NAME) throw new Error(`unexpected name: ${name}`);
      // As on the platform, a stub that threw once does not work any more.
      let broken = false;
      return {
        fetch: async (request) => {
          if (broken) throw new Error("the stub is broken");
          const deliver = () => this.callStandby(request);
          try {
            return await (this.onStandby ? this.onStandby(request, deliver) : deliver());
          } catch (error) {
            broken = true;
            throw error;
          }
        },
      };
    },
  };

  constructor() {
    for (const container of [this.entry, this.standby]) {
      container.onChange = () => (this.maxRunning = Math.max(this.maxRunning, this.running));
    }
  }

  get running(): number {
    return Number(this.entry.running) + Number(this.standby.running);
  }

  /** Recreates the handlers of both Durable Objects, or of one, and returns the one of the entry. */
  deploy(options: Partial<ContainerHandlerOptions> = {}, only?: "entry" | "standby"): ContainerHandler {
    const all = { ...baseOptions, namespace: this.namespace, ...options };
    if (only !== "standby") this.entryHandler = this.create(all, this.entry, "main", ENTRY_ID);
    if (only !== "entry") this.standbyHandler = this.create(all, this.standby, STANDBY_NAME, STANDBY_ID);
    if (!this.entryHandler) throw new Error("the entry is not deployed");
    return this.entryHandler;
  }

  /** Calls the handler of the entry that was deployed last. */
  fetch(request: Request = get()): Promise<Response> {
    if (!this.entryHandler) throw new Error("the entry is not deployed");
    return this.entryHandler.fetch(request);
  }

  /** Calls the standby directly, as the namespace does. */
  callStandby(request: Request): Promise<Response> {
    if (!this.standbyHandler) throw new Error("the standby is not deployed");
    return this.standbyHandler.fetch(request);
  }

  private create(
    options: ContainerHandlerOptions,
    container: FakeContainer,
    name: string,
    id: string,
  ): ContainerHandler {
    this.ends.get(name)?.();
    const life = this.vanish ? mortal(container, options.namespace) : undefined;
    if (life) this.ends.set(name, life.end);
    const { ctx, blocked } = fakeContext(life?.container ?? container, { name, toString: () => id });
    // Handlers that are created in the same millisecond keep their order.
    const random = vi.spyOn(Math, "random").mockReturnValue((this.created += 0.001));
    const handler = createContainerHandler(ctx, life ? { ...options, namespace: life.namespace } : options);
    random.mockRestore();
    this.blocked.push(...blocked);
    return life ? { fetch: (request) => Promise.race([handler.fetch(request), life.ended]) } : handler;
  }
}

/** What a handler can reach until end() is called. After that, its calls do nothing, and ended rejects. */
function mortal(container: FakeContainer, namespace: ContainerHandlerOptions["namespace"]) {
  let alive = true;
  let reject: (error: Error) => void = () => undefined;
  const ended = new Promise<never>((_resolve, fail) => (reject = fail));
  ended.catch(() => undefined);
  const silent: Record<string, unknown> = {
    running: false,
    start: () => undefined,
    signal: () => undefined,
    getTcpPort: () => ({ fetch: hang }),
  };
  return {
    container: new Proxy(container, {
      get(target, key) {
        if (!alive) return silent[String(key)] ?? hang;
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === "function" ? (value.bind(target) as unknown) : value;
      },
    }),
    namespace: { getByName: (name: string) => (alive ? namespace.getByName(name) : { fetch: hang }) },
    ended,
    end: () => {
      alive = false;
      reject(new Error("The Durable Object was reset."));
    },
  };
}

/** Sends an operation to the standby like the entry does, and returns the answer. */
export async function control(app: FakeApp, op: string, fields: object = {}): Promise<Record<string, unknown>> {
  const response = await app.callStandby(
    new Request("http://standby/", {
      method: "POST",
      headers: { "X-Container-Control": "control" },
      body: JSON.stringify({ protocol: 1, op, image: IMAGE, ...fields }),
    }),
  );
  return response.json();
}

/** Returns a function that deploys an app with these defaults. container is the one of the entry. */
export function setupWith(defaults: Partial<ContainerHandlerOptions>) {
  return (options: Partial<ContainerHandlerOptions> = {}, prepare?: (container: FakeContainer) => void) => {
    const app = new FakeApp();
    prepare?.(app.entry);
    const handler = app.deploy({ ...defaults, ...options });
    return { app, container: app.entry, standby: app.standby, blocked: app.blocked, handler };
  };
}

export const get = (path = "/"): Request => new Request(`https://api.example.test${path}`);

/** What a request may wait while the handler chooses between running containers, which takes an inspect(). */
export const CHOICE_MS = 10;

export const post = (path = "/"): Request =>
  new Request(`https://api.example.test${path}`, { method: "POST", body: "x" });

/** An app that answers with the revision of the container, or with its image if it has none. */
export function versionedApp(): FakeApp {
  const app = new FakeApp();
  for (const container of [app.entry, app.standby]) {
    container.app = () => new Response(container.rev ?? container.image);
  }
  return app;
}

export interface Answer {
  status: number;
  body: string;
  /** How long the client waited. */
  ms: number;
}

export async function ask(app: FakeApp, request?: Request): Promise<Answer> {
  const { value, ms } = await settle(app.fetch(request));
  return { status: value.status, body: await value.text(), ms };
}

/** Sends a request every few milliseconds, and returns the answers in the order of the requests. */
export async function traffic(app: FakeApp, durationMs: number, everyMs = 50): Promise<Answer[]> {
  const answers: Promise<Answer>[] = [];
  for (let elapsed = 0; elapsed < durationMs; elapsed += everyMs) {
    const startedAt = Date.now();
    const answer = app.fetch().then(async (response) => {
      const ms = Date.now() - startedAt;
      return { status: response.status, body: await response.text(), ms };
    });
    answers.push(answer);
    await vi.advanceTimersByTimeAsync(everyMs);
  }
  return (await settle(Promise.all(answers))).value;
}

/** The distinct values, without repeating neighbors: ["v1", "v2"] for a clean switch. */
export const sequence = (values: unknown[]): unknown[] =>
  values.filter((value, i) => i === 0 || value !== values[i - 1]);

/** Runs the fake clock until the promise settles, and returns its value and how long it took. */
export async function settle<T>(promise: Promise<T>, maxMs = 300_000): Promise<{ value: T; ms: number }> {
  const startedAt = Date.now();
  let done: { value: T; ms: number } | undefined;
  let failure: { error: unknown } | undefined;
  promise.then(
    (value) => (done = { value, ms: Date.now() - startedAt }),
    (error: unknown) => (failure = { error }),
  );
  while (Date.now() - startedAt <= maxMs) {
    await vi.advanceTimersByTimeAsync(0);
    if (failure) throw failure.error;
    if (done) return done;
    await vi.advanceTimersToNextTimerAsync();
  }
  throw new Error(`not settled within ${String(maxMs)} ms`);
}

/** The JSON lines written to the console since the spy was installed. */
export function logs(): Record<string, unknown>[] {
  return vi.mocked(console.log).mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
}
