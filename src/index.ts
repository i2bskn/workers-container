/** The members of DurableObjectState that the handler uses. Members may be added; a DurableObjectState always fits. */
export interface ContainerContext {
  readonly container?: ContainerLike;
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
}

interface ContainerLike {
  readonly running: boolean;
  start(options: PlatformStartOptions): void;
  inspect(): Promise<{ image: string; labels?: Record<string, string> } | null>;
  signal(signal: number): void;
  destroy(): Promise<void>;
  getTcpPort(port: number): { fetch(request: Request | string, init?: RequestInit): Promise<Response> };
  setInactivityTimeout(durationMs: number): Promise<void>;
}

interface PlatformStartOptions extends ContainerStartOptions {
  image: string;
  labels?: Record<string, string>;
  // The platform types list the known instance names. Accepting any keeps DurableObjectState assignable while
  // ContainerStartOptions takes names that are added later.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  instance?: any;
}

/** Returned by createContainerHandler(). Not meant to be implemented by applications; methods may be added. */
export interface ContainerHandler {
  /** Forwards the request to the container, starting or replacing it first if needed. Never throws and never retries. */
  fetch(request: Request): Promise<Response>;
}

export interface ContainerHandlerOptions {
  /** The image to run: ctx.container.images.<name>. */
  image: string;
  /** The HTTP port the container listens on. 1 to 65_535. */
  port: number;
  /** Answers 2xx once the server accepts requests. It must not check external services such as a database. */
  readinessPath: string;
  /** Values for start(). A function is called only when the container is about to start. */
  startOptions: ContainerStartOptions | (() => ContainerStartOptions | Promise<ContainerStartOptions>);
  /**
   * Replaces the container when this value changes, even if the image is the same. 1 to 64 bytes in UTF-8, without
   * control characters. When omitted, only the image is compared.
   */
  revision?: string;
  /** How long the container outlives the last use of the Durable Object. 1_000 to 21_600_000, default 600_000. */
  inactivityTimeoutMs?: number;
  /** How long to wait for readinessPath to answer 2xx. 1_000 to 120_000, default 30_000. */
  startupTimeoutMs?: number;
  /** How long to wait after SIGTERM before the container is destroyed. 0 to 60_000, default 10_000. */
  drainTimeoutMs?: number;
}

export interface ContainerStartOptions {
  /** Whether the container can reach the Internet. Required here because the platform default is false. */
  enableInternet: boolean;
  instance?: string | { vcpu: number; memoryMib: number; diskMb: number };
  env?: Record<string, string>;
  entrypoint?: string[];
}

type Outdated = "image" | "revision";
type Inspection = Outdated | "current" | "starting" | "stopped" | "unknown";
type Failure = "start_options" | "start_rejected" | "exited" | "not_ready" | "destroy" | "deadline" | "still_outdated";

const SIGTERM = 15;
const POLL_INTERVAL_MS = 100;
/** One platform call or startOptions() call. A promise that never settles must not block every later request. */
const CALL_TIMEOUT_MS = 5_000;
const DEADLINE_MARGIN_MS = 10_000;
/** How long a verified container is used without inspecting it again: another instance may have replaced it. */
const VERIFIED_TTL_MS = 30_000;
const MAX_STARTS = 2;

export function createContainerHandler(ctx: ContainerContext, options: ContainerHandlerOptions): ContainerHandler {
  if (!ctx.container) throw new TypeError("ctx.container is missing: no container is configured for this class");
  const container = ctx.container;
  const { image, port, readinessPath, startOptions, revision } = options;
  const { inactivityTimeoutMs = 600_000, startupTimeoutMs = 30_000, drainTimeoutMs = 10_000 } = options;
  if (!image) throw new TypeError("image must not be empty: check the image name in ctx.container.images");
  if (!readinessPath.startsWith("/")) throw new TypeError('readinessPath must start with "/"');
  if (revision !== undefined && !isValidRevision(revision)) {
    throw new TypeError("revision must be 1 to 64 bytes in UTF-8 without control characters");
  }
  assertInteger("port", port, 1, 65_535);
  assertInteger("inactivityTimeoutMs", inactivityTimeoutMs, 1_000, 21_600_000);
  assertInteger("startupTimeoutMs", startupTimeoutMs, 1_000, 120_000);
  assertInteger("drainTimeoutMs", drainTimeoutMs, 0, 60_000);

  // A function, so that a check is not assumed to hold after an await.
  const isRunning = () => container.running;
  /** When the container was last known to be ready and up to date. Kept in memory only. */
  let verifiedAt: number | undefined;
  let forwardFailures = 0;
  let preparation: Promise<boolean> | undefined;

  if (isRunning()) void ctx.blockConcurrencyWhile(applyInactivityTimeout);

  return {
    async fetch(request) {
      if (!isRunning()) verifiedAt = undefined;
      if (verifiedAt === undefined || Date.now() - verifiedAt >= VERIFIED_TTL_MS) {
        preparation ??= prepare().finally(() => (preparation = undefined));
        if (!(await preparation)) return errorResponse(503, "not-delivered", { "Retry-After": "5" });
      }
      return forward(request);
    },
  };

  async function prepare(): Promise<boolean> {
    const startedAt = Date.now();
    const failure = await ensureReady(startedAt + drainTimeoutMs + startupTimeoutMs + DEADLINE_MARGIN_MS);
    if (failure) log("failed", { durationMs: Date.now() - startedAt, reason: failure });
    return !failure;
  }

  /** Returns undefined once the container can take requests, or the reason why it cannot. */
  async function ensureReady(deadline: number): Promise<Failure | undefined> {
    let starts = 0;
    let startReason: "cold" | "replace" = "cold";
    let lostTo: Failure = "exited";
    for (;;) {
      if (Date.now() >= deadline) return "deadline";
      if (isRunning()) {
        const found = await inspect();
        if (isOutdated(found)) {
          if (!(await stop(found))) return "destroy";
          startReason = "replace";
          lostTo = "still_outdated";
        } else if (verifiedAt !== undefined) {
          if (found === "current") verifiedAt = Date.now();
          if (found === "current" || found === "unknown") return undefined;
          verifiedAt = undefined;
        }
      }

      let startedAt: number | undefined;
      if (!isRunning()) {
        verifiedAt = undefined;
        if (Date.now() >= deadline) return "deadline";
        if (starts >= MAX_STARTS) return lostTo;
        const resolved = await limit(() => (typeof startOptions === "function" ? startOptions() : startOptions));
        if (!resolved) return "start_options";
        // Another instance of this Durable Object may have started it in the meantime.
        if (!isRunning()) {
          startedAt = Date.now();
          try {
            start(resolved.value);
            starts++;
          } catch {
            if (!isRunning()) return "start_rejected";
            startedAt = undefined;
          }
        }
        await applyInactivityTimeout();
      }

      const failuresBefore = forwardFailures;
      const waited = await waitUntilReady(deadline);
      if (waited === "deadline") return waited;
      if (waited === "not_ready") return (await stop(waited)) ? waited : "destroy";
      const readyAt = Date.now();
      const found = waited === "stopped" ? waited : await inspect();
      if (isOutdated(found)) {
        if (!(await stop(found))) return "destroy";
        startReason = "replace";
        lostTo = "still_outdated";
      } else if (found === "stopped") {
        lostTo = "exited";
        await sleep(POLL_INTERVAL_MS);
      } else {
        // A request that failed in the meantime asks for another readiness check.
        if (found === "current" && forwardFailures === failuresBefore) verifiedAt = Date.now();
        if (startedAt !== undefined) log("ready", { durationMs: readyAt - startedAt, reason: startReason });
        return undefined;
      }
    }
  }

  function start({ enableInternet, instance, env, entrypoint }: ContainerStartOptions): void {
    const labels = revision === undefined ? undefined : { rev: revision };
    container.start({ image, labels, enableInternet, instance, env, entrypoint });
  }

  async function inspect(): Promise<Inspection> {
    const result = await limit(() => container.inspect());
    if (!isRunning() || result?.value === null) return "stopped";
    if (!result) return "unknown";
    // The image is empty while the container is starting, so it cannot be compared yet.
    if (result.value.image === "") return "starting";
    if (result.value.image !== image) return "image";
    return revision === undefined || result.value.labels?.rev === revision ? "current" : "revision";
  }

  async function waitUntilReady(deadline: number): Promise<"ready" | "stopped" | "not_ready" | "deadline"> {
    const since = Date.now();
    const until = Math.min(since + startupTimeoutMs, deadline);
    // A request sent right after start() can hang, so the first ones are given up early.
    const shortUntil = since + Math.min(2_000, startupTimeoutMs / 2);
    for (;;) {
      if (!isRunning()) return "stopped";
      const now = Date.now();
      if (now >= until) return until < since + startupTimeoutMs ? "deadline" : "not_ready";
      if (await probe(Math.min(now < shortUntil ? 200 : 1_000, until - now))) return "ready";
      const left = until - Date.now();
      if (left > 0) await sleep(Math.min(POLL_INTERVAL_MS, left));
    }
  }

  async function probe(timeoutMs: number): Promise<boolean> {
    const controller = new AbortController();
    const init = { method: "GET", redirect: "manual", signal: controller.signal } as const;
    const url = `http://container${readinessPath}`;
    const result = await limit(() => container.getTcpPort(port).fetch(url, init), timeoutMs);
    // Ends the request on a timeout, and discards the body otherwise.
    controller.abort();
    return result?.value.ok ?? false;
  }

  /** Sends SIGTERM, waits for drainTimeoutMs, then destroys the container. Returns false if it could not be destroyed. */
  async function stop(reason: Outdated | "not_ready"): Promise<boolean> {
    verifiedAt = undefined;
    const startedAt = Date.now();
    try {
      container.signal(SIGTERM);
    } catch {
      // It may have stopped just before the signal.
    }
    for (let left = drainTimeoutMs; isRunning() && left > 0; left = startedAt + drainTimeoutMs - Date.now()) {
      await sleep(Math.min(POLL_INTERVAL_MS, left));
    }
    const forced = isRunning();
    if (forced && !(await limit(() => container.destroy()))) return false;
    log("stopped", { durationMs: Date.now() - startedAt, reason, ...(forced && { forced }) });
    return true;
  }

  async function applyInactivityTimeout(): Promise<void> {
    const applied = await limit(() => container.setInactivityTimeout(inactivityTimeoutMs));
    if (!applied) log("inactivity_timeout_failed");
  }

  async function forward(request: Request): Promise<Response> {
    const startedAt = Date.now();
    try {
      const { protocol, host } = new URL(request.url);
      // Only the scheme changes. The host stays, because applications may route by it.
      const forwarded = new Request(request.url.replace(/^https:/i, "http:"), request);
      forwarded.headers.set("X-Forwarded-Proto", protocol.slice(0, -1));
      forwarded.headers.set("X-Forwarded-Host", host);
      return await container.getTcpPort(port).fetch(forwarded, { redirect: "manual" });
    } catch {
      // The container may have processed the request, so it is not sent again. A disconnected client says nothing
      // about the container.
      if (!request.signal.aborted) {
        verifiedAt = undefined;
        forwardFailures++;
        log("forward_failed", { durationMs: Date.now() - startedAt });
      }
      return errorResponse(502, "unknown");
    }
  }
}

function isOutdated(found: Inspection): found is Outdated {
  return found === "image" || found === "revision";
}

function isValidRevision(revision: string): boolean {
  const bytes = new TextEncoder().encode(revision).length;
  return bytes >= 1 && bytes <= 64 && !/[\p{Cc}\p{Cs}]/u.test(revision);
}

function assertInteger(name: string, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer from ${String(min)} to ${String(max)}`);
  }
}

function errorResponse(status: 502 | 503, delivery: "unknown" | "not-delivered", headers?: HeadersInit): Response {
  const response = new Response(status === 502 ? "Bad Gateway" : "Service Unavailable", { status, headers });
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("X-Container-Delivery", delivery);
  return response;
}

function log(event: string, fields?: Record<string, unknown>): void {
  console.log(JSON.stringify({ event, ...fields }));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Calls fn and waits up to timeoutMs. Returns undefined if it throws, rejects, or takes longer. */
async function limit<T>(fn: () => T | Promise<T>, timeoutMs = CALL_TIMEOUT_MS): Promise<{ value: T } | undefined> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      resolve(undefined);
    }, timeoutMs);
  });
  try {
    return await Promise.race([(async () => ({ value: await fn() }))(), timeout]);
  } catch {
    return undefined;
  } finally {
    // A pending timer would keep the Durable Object in memory.
    clearTimeout(timer);
  }
}
