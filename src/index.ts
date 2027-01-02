/** The members of DurableObjectState that the handler uses. Members may be added; a DurableObjectState always fits. */
export interface ContainerContext {
  readonly id: { readonly name?: string; toString(): string };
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

/** The members of DurableObjectNamespace that the handler uses. Members may be added; a DurableObjectNamespace always fits. */
export interface ContainerNamespace {
  getByName(name: string): { fetch(request: Request): Promise<Response> };
}

/** Returned by createContainerHandler(). Not meant to be implemented by applications; methods may be added. */
export interface ContainerHandler {
  /**
   * Forwards the request to a container that can answer, and waits for one if there is none. A replacement goes on next
   * to the requests. Never throws, and never sends a request to the application twice.
   */
  fetch(request: Request): Promise<Response>;
}

export interface ContainerHandlerOptions {
  /** The image to run: ctx.container.images.<name>. */
  image: string;
  /**
   * The binding of this Durable Object class itself. The handler uses it to call a second Durable Object of the class.
   * If the Worker calls env.API.jurisdiction("eu"), pass the same here.
   */
  namespace: ContainerNamespace;
  /**
   * "start-first" (default) switches to the new container once it is ready, and then stops the old one. "stop-first"
   * stops the old one before it starts the new one, for containers that must not run at the same time.
   */
  updateOrder?: "start-first" | "stop-first";
  /** The HTTP port the container listens on. 1 to 65_535. */
  port: number;
  /** Answers 2xx once the server accepts requests. It must not check external services such as a database. */
  readinessPath: string;
  /** Values for start(). A function is called only before a start, and with "stop-first" before the old container stops. */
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
  /**
   * How long to wait after SIGTERM before the container is destroyed. 0 to 60_000, default 10_000. Also limits the wait
   * before SIGTERM for requests that have no response headers yet.
   */
  drainTimeoutMs?: number;
}

export interface ContainerStartOptions {
  /** Whether the container can reach the Internet. Required here because the platform default is false. */
  enableInternet: boolean;
  instance?: string | { vcpu: number; memoryMib: number; diskMb: number };
  env?: Record<string, string>;
  entrypoint?: string[];
}

type Settings = Required<Omit<ContainerHandlerOptions, "revision">> & { revision: string | undefined };
type Outdated = "image" | "revision";
type State = Outdated | "current" | "unknown" | "stopped";
type Place = "entry" | "standby";
type StartFailure = "start_options" | "start_rejected" | "exited" | "not_ready" | "destroy";
type StartResult = "ok" | "outdated" | "different_version" | "unreachable" | "misconfigured" | StartFailure;
/** Whether the standby runs the same options as the entry, or why that is not known. */
type Version = "same" | "stale" | "unreachable" | "misconfigured";
type Failure = StartFailure | "still_outdated" | Exclude<Version, "same">;

interface Found {
  running: boolean;
  /** Empty while the container is starting, and undefined when inspect() failed. */
  image?: string;
  rev?: string;
  /** When the container was started. null without the label, and undefined while the image is not known. */
  at?: string | null;
  ready?: boolean;
  /** Whether readinessPath answered 2xx. An outdated container can be ready without it. */
  succeeded?: boolean;
}

/** Let the entry prevent a step. They return the version of the standby that prevents it, or undefined to go on. */
interface StartChecks {
  beforeStart(): Promise<Version | undefined>;
  beforeStop(): Promise<Version | undefined>;
}

/** What startOptions gave. */
interface Resolved {
  value: ContainerStartOptions;
}

interface StartReport {
  result: StartResult;
  /** Whether start() was called. */
  started: boolean;
  found?: Found;
  /** With different_version, the version that prevented the step. */
  version?: Version;
}

interface Waited {
  waited: "ready" | "exited" | "not_ready" | "outdated";
  known?: Found["at"];
  outdated?: Found;
}

interface StandbyReply extends Found {
  result: string;
  started?: boolean;
}

type StandbyState =
  | { version: "same"; reply: StandbyReply }
  // Without a reply, the standby did not tell about its container.
  | { version: Exclude<Version, "same">; reply?: StandbyReply };

const SIGTERM = 15;
const CONTROL_HEADER = "X-Container-Control";
const PROTOCOL = 1;
const STANDBY_PREFIX = "standby:";
const POLL_INTERVAL_MS = 100;
/** One platform call or startOptions() call. A promise that never settles must not block every later request. */
const CALL_TIMEOUT_MS = 5_000;
/** Longer than an inspect() in the standby, so that one that hangs there does not make the standby unreachable. */
const READ_TIMEOUT_MS = 6_000;
const PROBE_TIMEOUT_MS = 1_000;
const DEADLINE_MARGIN_MS = 10_000;
/** How often a request that waits looks for a container that can answer. */
const WAIT_INTERVAL_MS = 1_000;
/** How long the active container is used without looking at both containers again: another instance may have replaced it. */
const REVIEW_INTERVAL_MS = 30_000;
/** The standby usually runs the same code within seconds, and an older one may start its container late. */
const EARLY_REVIEW_INTERVAL_MS = 5_000;
/** How often it is logged that nothing can be done yet while the reason stays the same. */
const LOG_INTERVAL_MS = 5_000;
const PLACES: readonly Place[] = ["entry", "standby"];
const MAX_STARTS = 2;
const MAX_REDOS = 3;

export function createContainerHandler(ctx: ContainerContext, options: ContainerHandlerOptions): ContainerHandler {
  if (!ctx.container) throw new TypeError("ctx.container is missing: no container is configured for this class");
  const { image, namespace, port, readinessPath, startOptions, revision, updateOrder = "start-first" } = options;
  const { inactivityTimeoutMs = 600_000, startupTimeoutMs = 30_000, drainTimeoutMs = 10_000 } = options;
  const timeouts = { inactivityTimeoutMs, startupTimeoutMs, drainTimeoutMs };
  const settings = { image, namespace, port, readinessPath, startOptions, revision, updateOrder, ...timeouts };
  assertValid(settings);

  const own = ownContainer(ctx.container, settings);
  if (own.isRunning()) void ctx.blockConcurrencyWhile(own.applyInactivityTimeout);
  const isStandby = /^standby:[0-9a-f]{64}$/.test(ctx.id.name ?? "");
  return { fetch: isStandby ? standbyFetch(own, settings) : entryFetch(ctx.id.toString(), own, settings) };
}

type OwnContainer = ReturnType<typeof ownContainer>;

/** The operations on the container of this Durable Object, for the entry and the standby alike. */
function ownContainer(container: ContainerLike, settings: Settings) {
  const { image, port, readinessPath, startOptions, revision, startupTimeoutMs, drainTimeoutMs } = settings;
  // A function, so that a check is not assumed to hold after an await.
  const isRunning = () => container.running;
  let stopping = false;
  let timesReady = 0;

  return { isRunning, inspect, read, resolveOptions, start, stop, forward, applyInactivityTimeout };

  async function inspect(timeoutMs = CALL_TIMEOUT_MS): Promise<Found> {
    if (!isRunning()) return { running: false };
    const result = await limit(() => container.inspect(), timeoutMs);
    if (!isRunning() || result?.value === null) return { running: false };
    if (!result) return { running: true };
    const { image: found, labels } = result.value;
    // The labels are not documented for a container that is starting, so they are not trusted yet.
    return found === ""
      ? { running: true, image: found }
      : { running: true, image: found, rev: labels?.rev, at: labels?.at ?? null };
  }

  /** Inspects the container and, at the same time, asks it once whether it is ready. */
  async function read(): Promise<Found> {
    const [found, status] = await Promise.all([inspect(), isRunning() ? probe(PROBE_TIMEOUT_MS) : undefined]);
    const succeeded = isSuccess(status);
    // An outdated container may not know the current readinessPath, so any answer shows that it accepts requests.
    const answers = isOutdated(stateOf(found, settings)) ? status !== undefined : succeeded;
    const ready = found.running && answers && !stopping;
    if (ready) timesReady++;
    return { ...found, ready, succeeded };
  }

  function resolveOptions(): Promise<Resolved | undefined> {
    return limit(() => (typeof startOptions === "function" ? startOptions() : startOptions));
  }

  /**
   * Starts the container unless it is running, and waits until it is ready. One that does not become ready is stopped.
   * One that another instance put in place meanwhile is left alone.
   */
  async function start(reason: "cold" | "replace", checks?: StartChecks, options?: Resolved): Promise<StartReport> {
    let started = false;
    let startedAt: number | undefined;
    let { at } = await inspect();
    if (!isRunning()) {
      const resolved = options ?? (await resolveOptions());
      if (!resolved) return { result: "start_options", started };
      const version = await checks?.beforeStart();
      if (version) return { result: "different_version", started, version };
      // Another instance of this Durable Object may have started it in the meantime.
      if (!isRunning()) {
        started = true;
        const now = Date.now();
        try {
          launch(resolved.value, now);
          startedAt = now;
          at = String(now);
        } catch {
          if (!isRunning() && !(await limit(() => container.inspect()))?.value) {
            return { result: "start_rejected", started };
          }
        }
      }
      await applyInactivityTimeout();
    }

    const { waited, known, outdated } = await waitUntilReady(at);
    const readyAt = Date.now();
    if (waited === "exited") return { result: waited, started };
    if (waited === "not_ready") return { started, ...(await giveUp(at, known, checks)) };
    const found = outdated ?? (await inspect());
    const state = stateOf(found, settings);
    if (state === "stopped") return { result: "exited", started };
    if (isOutdated(state)) return { result: isReplaced(found, at, known) ? "exited" : "outdated", started, found };
    if (startedAt !== undefined && !isOther(found, at)) log("ready", { durationMs: readyAt - startedAt, reason });
    return { result: "ok", started, found };
  }

  /** Stops a container that did not become ready. */
  async function giveUp(
    at: Found["at"],
    known: Found["at"],
    checks?: StartChecks,
  ): Promise<Omit<StartReport, "started">> {
    // From here on, read() must not report it as ready.
    stopping = true;
    try {
      const found = await inspect();
      if (!found.running || isReplaced(found, at, known)) return { result: "exited" };
      const version = await checks?.beforeStop();
      if (version) return { result: "different_version", version };
      return { result: (await stop(known === undefined ? found.at : known, "not_ready")) ? "not_ready" : "destroy" };
    } finally {
      stopping = false;
    }
  }

  function launch({ enableInternet, instance, env, entrypoint }: ContainerStartOptions, now: number): void {
    const labels = { ...(revision !== undefined && { rev: revision }), at: String(now) };
    container.start({ image, labels, enableInternet, instance, env, entrypoint });
  }

  /**
   * Ends early for an outdated container, and with "exited" when another one was put in place. known is the start time
   * that inspect() reported, which is returned as last read.
   */
  async function waitUntilReady(at: Found["at"]): Promise<Waited> {
    let known: Found["at"];
    const since = Date.now();
    const until = since + startupTimeoutMs;
    // A request sent right after start() can hang, so the first ones are given up early.
    const shortUntil = since + Math.min(2_000, startupTimeoutMs / 2);
    const timesReadyBefore = timesReady;
    for (;;) {
      if (!isRunning()) return { waited: "exited" };
      // read() found it ready in the meantime, so it may already receive requests and must not be stopped.
      if (timesReady > timesReadyBefore) return { waited: "ready", known };
      const now = Date.now();
      if (now >= until) return { waited: "not_ready", known };
      const timeoutMs = Math.min(now < shortUntil ? 200 : 1_000, until - now);
      const inspecting = inspect(timeoutMs);
      if (isSuccess(await probe(timeoutMs))) return { waited: "ready", known };
      const found = await inspecting;
      if (isReplaced(found, at, known)) return { waited: "exited" };
      if (found.at !== undefined) known = found.at;
      if (isOutdated(stateOf(found, settings))) return { waited: "outdated", known, outdated: found };
      const left = until - Date.now();
      if (left > 0) await sleep(Math.min(POLL_INTERVAL_MS, left));
    }
  }

  /** Returns the status that readinessPath answers, or undefined without an answer. */
  async function probe(timeoutMs: number): Promise<number | undefined> {
    const controller = new AbortController();
    const init = { method: "GET", redirect: "manual", signal: controller.signal } as const;
    const url = `http://container${readinessPath}`;
    const result = await limit(() => container.getTcpPort(port).fetch(url, init), timeoutMs);
    // Ends the request on a timeout, and discards the body otherwise.
    controller.abort();
    return result?.value.status;
  }

  /**
   * Sends SIGTERM, waits for drainTimeoutMs, then destroys the container. Returns false if it could not be destroyed.
   * at identifies the container, and is undefined if it could not be read.
   * Another instance may put a new container in place meanwhile, so the identity is checked before every step.
   */
  async function stop(at: Found["at"], fallbackReason?: "not_ready"): Promise<boolean> {
    const found = await inspect();
    if (!isTarget(found, at)) return true;
    const state = stateOf(found, settings);
    const reason = isOutdated(state) ? state : fallbackReason;
    const startedAt = Date.now();
    stopping = true;
    try {
      try {
        container.signal(SIGTERM);
      } catch {
        // It may have stopped just before the signal.
      }
      const left = () => startedAt + drainTimeoutMs - Date.now();
      let forced = true;
      while (forced && left() > 0) {
        await sleep(Math.min(POLL_INTERVAL_MS, left()));
        forced = isTarget(await inspect(Math.min(CALL_TIMEOUT_MS, left())), at);
      }
      forced &&= isTarget(await inspect(), at);
      if (forced && !(await limit(() => container.destroy()))) return false;
      log("stopped", { durationMs: Date.now() - startedAt, reason, ...(forced && { forced }) });
      return true;
    } finally {
      stopping = false;
    }
  }

  async function applyInactivityTimeout(): Promise<void> {
    const applied = await limit(() => container.setInactivityTimeout(settings.inactivityTimeoutMs));
    if (!applied) log("inactivity_timeout_failed");
  }

  /** Returns undefined if the request failed before the response headers. It is not sent again. */
  async function forward(request: Request): Promise<Response | undefined> {
    const startedAt = Date.now();
    try {
      const { protocol, host } = new URL(request.url);
      // Only the scheme changes. The host stays, because applications may route by it.
      const forwarded = new Request(request.url.replace(/^https:/i, "http:"), request);
      forwarded.headers.set("X-Forwarded-Proto", protocol.slice(0, -1));
      forwarded.headers.set("X-Forwarded-Host", host);
      forwarded.headers.delete(CONTROL_HEADER);
      return withoutControlHeader(await container.getTcpPort(port).fetch(forwarded, { redirect: "manual" }));
    } catch {
      // A disconnected client says nothing about the container.
      if (!request.signal.aborted) log("forward_failed", { durationMs: Date.now() - startedAt });
      return undefined;
    }
  }
}

/**
 * The standby only does what an entry tells it. It starts and stops only for an entry that runs the same version, but
 * it answers a read and forwards a request for any.
 */
function standbyFetch(own: OwnContainer, settings: Settings): ContainerHandler["fetch"] {
  let lastOperation: Promise<unknown> = Promise.resolve();
  let pendingStart: Promise<object> | undefined;
  /** The entry that was created last. An older one may go on after its Durable Object was recreated. */
  let latestEntry = 0;

  return async (request) => {
    if (request.headers.get(CONTROL_HEADER) === "control") return Response.json(await control(request));
    const failed = { [CONTROL_HEADER]: "failed" };
    // It never starts a container here: a request left over from an older entry must not bring one back.
    if (!own.isRunning()) return notDelivered(failed);
    return (await own.forward(request)) ?? errorResponse(502, "unknown", failed);
  };

  async function control(request: Request): Promise<object> {
    const message = parseObject((await limit(() => request.text()))?.value);
    const { image, revision } = settings;
    const entry = typeof message?.entry === "number" ? message.entry : 0;
    latestEntry = Math.max(latestEntry, entry);
    const sameOptions = message?.protocol === PROTOCOL && message.image === image && message.revision === revision;
    const sameVersion = sameOptions && entry === latestEntry;
    return { protocol: PROTOCOL, sameVersion, ...(await operate(message ?? {}, sameVersion)) };
  }

  async function operate(message: Record<string, unknown>, sameVersion: boolean): Promise<object> {
    if (message.op === "read")
      return { result: "ok", ...(await (message.probe === true ? own.read() : own.inspect())) };
    if (sameVersion && message.op === "start") return (pendingStart ??= enqueueStart());
    if (sameVersion && message.op === "stop") {
      // A start that comes after this stop must not share the result of one that came before it.
      pendingStart = undefined;
      const at = message.at as Found["at"];
      return enqueue(async () => ({ result: (await own.stop(at)) ? "ok" : "destroy" }));
    }
    return { result: "different_version" };
  }

  function enqueueStart(): Promise<object> {
    const shared: Promise<object> = enqueue(async () => {
      if (isOutdated(stateOf(await own.inspect(), settings))) return { result: "outdated", started: false };
      const { result, started, found } = await own.start("replace");
      return { result, started, at: found?.at };
    }).finally(() => {
      if (pendingStart === shared) pendingStart = undefined;
    });
    return shared;
  }

  function enqueue(operation: () => Promise<object>): Promise<object> {
    const result = lastOperation.then(operation);
    lastOperation = result.catch(() => undefined);
    return result;
  }
}

/** The container that receives the requests. at is undefined until it can be read. */
interface Active {
  place: Place;
  at?: string | null;
}

interface Containers {
  entry: Found;
  standby: StandbyState;
}

/** One replacement. */
interface Run {
  readonly startedAt: number;
  /** Whether no container was active when it began. */
  readonly cold: boolean;
  starts: number;
  lastLoss: "exited" | "still_outdated";
  /** Whether it found or stopped an outdated container. */
  replacing: boolean;
}

/**
 * How a round of a replacement ended. "idle" means that nothing could be done now, which is not a failure. "retry"
 * starts another round within MAX_STARTS, and "redo" one within MAX_REDOS. A reason is logged at the end.
 */
interface Round {
  next: "done" | "idle" | "failed" | "retry" | "redo";
  reason?: Failure;
}

type Outcome = "done" | "idle" | "failed";

/** The entry decides which container receives requests, and starts and stops both. */
function entryFetch(id: string, own: OwnContainer, settings: Settings): ContainerHandler["fetch"] {
  const { image, revision, namespace, updateOrder, startupTimeoutMs, drainTimeoutMs } = settings;
  const startFirst = updateOrder === "start-first";
  /** When this entry was created. The random part tells apart two that were created in the same millisecond. */
  const entryId = Date.now() + Math.random();
  /** Kept in memory only, and chosen again from the state of the containers after the Durable Object is recreated. */
  let active: Active | undefined;
  let chosen = deferred();
  let reviewAt = 0;
  /** As last read by anyone. Only for the time of the next review. */
  let lastVersion: Version = "same";
  /** The last one logged by logWaiting(). Selections and replacements can follow one another as fast as requests come in. */
  let lastLogged: { reason: Failure; at: number } | undefined;
  /** Whether the last replacement started a container with stop-first, which must not run next to another one for long. */
  let startedAlone = false;
  let selection: Promise<void> | undefined;
  /** The replacement that is running. With an active container, it is also the review of both. */
  let work: Promise<Outcome> | undefined;
  /** Requests that wait for the response headers. */
  const waiting: Record<Place, number> = { entry: 0, standby: 0 };
  const stops: Record<Place, { count: number; inProgress: boolean }> = {
    entry: { count: 0, inProgress: false },
    standby: { count: 0, inProgress: false },
  };

  return async (request) => {
    const deadline = Date.now() + drainTimeoutMs + startupTimeoutMs + DEADLINE_MARGIN_MS;
    // The second time is for a request that the standby returned because its container had stopped.
    for (let attempt = 1; attempt <= 2; attempt++) {
      const target = getActive() ?? (await waitForActive(deadline));
      if (!target) break;
      if (Date.now() >= reviewAt) void replace();
      const response = await send(target, request);
      if (response) return response;
      // The body has been consumed.
      if (request.body) break;
    }
    return notDelivered();
  };

  // ---- Requests

  function getActive(): Active | undefined {
    if (active?.place === "entry" && !own.isRunning()) active = undefined;
    return active;
  }

  function activate(next: Active): void {
    active = next;
    scheduleReview();
    chosen.resolve();
    chosen = deferred();
  }

  function scheduleReview(): void {
    const early = lastVersion === "stale" || startedAlone;
    reviewAt = Date.now() + (early ? EARLY_REVIEW_INTERVAL_MS : REVIEW_INTERVAL_MS);
  }

  async function waitForActive(deadline: number): Promise<Active | undefined> {
    const left = () => deadline - Date.now();
    // Kept across the turns, so that a failure during a selection is not missed.
    let joined: Promise<Outcome> | undefined;
    while (left() > 0) {
      await limit(selectOrWait, left());
      if (getActive()) return active;
      const turnEnd = Math.min(Date.now() + WAIT_INTERVAL_MS, deadline);
      const current = (joined ??= replace());
      const outcome = (await limit(() => Promise.race([current, chosen.promise]), turnEnd - Date.now()))?.value;
      if (getActive()) return active;
      if (outcome === "failed") {
        await limit(selectOrWait, left());
        return getActive();
      }
      // Nothing can be done yet. The state can change at any time, so it is read again in the next turn.
      if (outcome === "idle") await limit(() => chosen.promise, turnEnd - Date.now());
      if (outcome) joined = undefined;
    }
    return getActive();
  }

  /** A replacement can finish while the selection still waits for an answer. */
  function selectOrWait(): Promise<void> {
    return Promise.race([select(), chosen.promise]);
  }

  /** Returns undefined if the request did not reach the application. */
  async function send(target: Active, request: Request): Promise<Response | undefined> {
    waiting[target.place]++;
    try {
      const response = await (target.place === "entry" ? own.forward(request) : forwardToStandby(request));
      const failed = !response || response.headers.get(CONTROL_HEADER) === "failed";
      if (!failed) return response;
      // A request sent before a switch says nothing about the container that is active now.
      const isActive = active?.place === target.place && active.at === target.at;
      if (isActive && !request.signal.aborted) active = undefined;
      if (response?.status !== 503) return errorResponse(502, "unknown");
      return undefined;
    } finally {
      waiting[target.place]--;
    }
  }

  async function forwardToStandby(request: Request): Promise<Response | undefined> {
    const startedAt = Date.now();
    try {
      const forwarded = new Request(request, { redirect: "manual" });
      // Overwrites what the client sent.
      forwarded.headers.set(CONTROL_HEADER, "forward");
      return await standbyStub().fetch(forwarded);
    } catch {
      if (!request.signal.aborted) log("forward_failed", { durationMs: Date.now() - startedAt });
      return undefined;
    }
  }

  // ---- The standby

  /** A new stub for each call: one that threw can stay broken. */
  function standbyStub() {
    return namespace.getByName(STANDBY_PREFIX + id);
  }

  async function callStandby(op: "read" | "start" | "stop", fields: object, timeoutMs: number): Promise<StandbyState> {
    const body = JSON.stringify({ protocol: PROTOCOL, entry: entryId, op, image, revision, ...fields });
    const init = { method: "POST", headers: { [CONTROL_HEADER]: "control" }, body };
    const text = await limit(
      async () => (await standbyStub().fetch(new Request("http://standby/", init))).text(),
      timeoutMs,
    );
    const state: StandbyState = text ? parseReply(text.value, op) : { version: "unreachable" };
    lastVersion = state.version;
    return state;
  }

  function readStandby(probe: boolean): Promise<StandbyState> {
    return callStandby("read", { probe }, READ_TIMEOUT_MS);
  }

  async function startStandby(): Promise<StartReport> {
    const { version, reply } = await callStandby("start", {}, startupTimeoutMs + drainTimeoutMs + 20_000);
    if (version === "stale") return { result: "different_version", started: false, version };
    if (version !== "same") return { result: version, started: false };
    return { result: reply.result as StartResult, started: reply.started ?? false, found: reply };
  }

  // ---- Choosing the active container

  function select(): Promise<void> {
    return (selection ??= selectOnce().finally(() => (selection = undefined)));
  }

  /** Chooses a container that can answer now. Runs during a replacement too, so that a lost one is made up for. */
  async function selectOnce(): Promise<void> {
    const startedAt = Date.now();
    const stopsBefore = { entry: stops.entry.count, standby: stops.standby.count };
    const canUse = (place: Place, found: Found | undefined) =>
      found?.ready === true && !stops[place].inProgress && stops[place].count === stopsBefore[place];
    const reading = readStandby(true);
    let entry = await own.read();

    const choose = ({ version, reply }: StandbyState) =>
      PLACES.map((place) => ({ place, found: place === "entry" ? entry : reply }))
        .filter(({ place, found }) => canUse(place, found))
        .map(({ place, found = entry }) => ({ place, found, rank: rankOf(found) }))
        // With stop-first, an outdated container only answers while it can be neither stopped nor replaced.
        .filter(({ rank }) => rank < 2 || startFirst || version !== "same")
        .sort((a, b) => a.rank - b.rank || startTime(b.found) - startTime(a.found))[0];
    const finish = async (mayActivate: boolean) => {
      const standby = await reading;
      const { version } = standby;
      if (version !== "same") logWaiting(version, startedAt);
      if (mayActivate) {
        let best = choose(standby);
        if (best?.place === "entry") {
          // Another entry may have begun to stop it while the standby was answering.
          entry = await own.read();
          best = choose(standby);
        }
        if (best && !getActive()) activate({ place: best.place, at: best.found.at });
      }
      if (version === "stale") scheduleReview();
      if (needsReplacement({ entry, standby })) void replace();
    };

    if (rankOf(entry) === 0 && canUse("entry", entry) && own.isRunning() && !getActive()) {
      activate({ place: "entry", at: entry.at });
      void finish(false);
    } else {
      await finish(true);
    }
  }

  function logWaiting(reason: Failure, startedAt: number): void {
    const now = Date.now();
    if (lastLogged?.reason === reason && now - lastLogged.at < LOG_INTERVAL_MS) return;
    lastLogged = { reason, at: now };
    log("failed", { durationMs: now - startedAt, reason });
  }

  /** The order in which containers are preferred. An outdated one that answers an error may never have started well. */
  function rankOf(found: Found): number {
    const state = stateOf(found, settings);
    if (isOutdated(state)) return found.succeeded ? 2 : 3;
    return state === "current" ? 0 : 1;
  }

  function needsReplacement({ entry, standby }: Containers): boolean {
    const target = getActive();
    if (!target) return false;
    const [found, other] = target.place === "entry" ? [entry, standby.reply] : [standby.reply, entry];
    return (found !== undefined && isOutdated(stateOf(found, settings))) || other?.running === true;
  }

  // ---- Replacement. Only one runs at a time.

  function replace(): Promise<Outcome> {
    return (work ??= runReplacement().finally(() => {
      work = undefined;
      scheduleReview();
    }));
  }

  /** Reads both containers, and forgets the active one if it stopped or is another container now. */
  async function readContainers(): Promise<Containers> {
    const before = getActive();
    const [entry, standby] = await Promise.all([own.inspect(), readStandby(false)]);
    const found = before?.place === "entry" ? entry : standby.reply;
    if (before && before === active && found) {
      if (!isTarget(found, before.at)) active = undefined;
      else if (found.at !== undefined) before.at = found.at;
    }
    return { entry, standby };
  }

  async function runReplacement(): Promise<Outcome> {
    const run: Run = {
      startedAt: Date.now(),
      cold: !getActive(),
      starts: 0,
      lastLoss: "exited",
      replacing: false,
    };
    startedAlone = false;
    for (let redos = 0; ;) {
      const { next, reason } = await replaceOnce(run);
      if (next === "retry" || (next === "redo" && ++redos <= MAX_REDOS)) continue;
      if (reason && next === "idle") logWaiting(reason, run.startedAt);
      else if (reason) log("failed", { durationMs: Date.now() - run.startedAt, reason });
      return next === "redo" ? "failed" : next;
    }
  }

  async function replaceOnce(run: Run): Promise<Round> {
    const { entry, standby } = await readContainers();
    if (standby.version === "same") return replaceTogether(run, { entry, standby: standby.reply });
    if (getActive()) return { next: "idle", reason: standby.version };
    return replaceAlone(run, entry, standby);
  }

  /** The standby runs the same version, so both containers can be used. */
  async function replaceTogether(run: Run, found: Record<Place, Found>): Promise<Round> {
    run.replacing ||= PLACES.some((place) => isOutdated(stateOf(found[place], settings)));
    const kept = chooseKept(found);
    const place = kept ?? (startFirst ? await chooseFree(found) : "entry");
    const other = otherPlace(place);
    if (kept && getActive()?.place === kept) return stopOther(other, found[other]);

    let options: Resolved | undefined;
    if (!startFirst && !kept && run.starts < MAX_STARTS) {
      // Before the stop, so that a slow function does not add to the time without a container.
      options = await own.resolveOptions();
      if (!options) return { next: "failed", reason: "start_options" };
    }
    const inTheWay = PLACES.filter((p) => p !== kept && (p === place || !startFirst));
    const stopped = await stopAt(inTheWay, found, true);
    if (stopped) return stopped;
    if (!kept && run.starts >= MAX_STARTS) return { next: "failed", reason: run.lastLoss };
    const ended = await startAt(run, place, true, options);
    if (ended) return ended;
    return startFirst ? stopOther(other, found[other]) : { next: "done" };
  }

  /** The standby is unreachable or runs another version, and no container answers. Only the entry can be used. */
  async function replaceAlone(run: Run, entry: Found, { version, reply }: StandbyState): Promise<Round> {
    const mayStart = startFirst
      ? !entry.running || version !== "stale"
      : version === "stale" && !entry.running && reply?.running === false;
    if (!mayStart) return { next: "idle", reason: reasonOf(version) };
    if (isOutdated(stateOf(entry, settings))) {
      run.replacing = true;
      const stopped = await stopAt(["entry"], { entry }, false);
      if (stopped) return stopped;
    }
    // A newer entry may have just stopped the container to start its own, and comes first if this one waits a little.
    if (!startFirst) await sleep(2 * POLL_INTERVAL_MS);
    if (!own.isRunning() && run.starts >= MAX_STARTS) return { next: "failed", reason: run.lastLoss };
    return (await startAt(run, "entry", false)) ?? { next: "done" };
  }

  /** The container that stays: one that is not outdated, the latest if there are two. */
  function chooseKept(found: Record<Place, Found>): Place | undefined {
    const places = PLACES.filter((place) => ["current", "unknown"].includes(stateOf(found[place], settings)));
    return places.sort(
      (a, b) =>
        rankOf(found[a]) - rankOf(found[b]) ||
        startTime(found[b]) - startTime(found[a]) ||
        Number(active?.place === b) - Number(active?.place === a),
    )[0];
  }

  /** Where to start the new container while the other one goes on answering. */
  async function chooseFree(found: Record<Place, Found>): Promise<Place> {
    if (!found.entry.running) return "entry";
    if (!found.standby.running) return "standby";
    if (!getActive()) {
      const [entry, { reply }] = await Promise.all([own.read(), readStandby(true)]);
      if (!getActive()) {
        if (entry.ready !== (reply?.ready ?? false)) return entry.ready ? "standby" : "entry";
        return startTime(found.entry) <= startTime(found.standby) ? "entry" : "standby";
      }
    }
    return getActive()?.place === "entry" ? "standby" : "entry";
  }

  /** Brings up the container at the place and makes it active. Returns a round if that did not work. */
  async function startAt(run: Run, place: Place, together: boolean, options?: Resolved): Promise<Round | undefined> {
    const { result, started, found, version } = await (place === "standby"
      ? startStandby()
      : own.start(run.replacing ? "replace" : "cold", startChecks(together), options));
    if (started) run.starts++;
    const again = started ? "retry" : "redo";
    switch (result) {
      case "ok":
        startedAlone = started && !startFirst;
        activate({ place, at: found?.at });
        log("switched", {
          durationMs: Date.now() - run.startedAt,
          reason: run.cold ? "cold" : "replace",
          to: place,
        });
        return undefined;
      case "exited":
        run.lastLoss = result;
        await sleep(POLL_INTERVAL_MS);
        return { next: again, reason: result };
      case "outdated":
        run.lastLoss = "still_outdated";
        run.replacing = true;
        // A selection may have made it active, and then it goes on answering until there is another one.
        // With stop-first, the next round stops it, once it has the options for the next start.
        if (place === "standby" || getActive()?.place === place || !found || (together && !startFirst)) {
          return { next: "redo", reason: "still_outdated" };
        }
        return (await stopAt([place], { [place]: found }, together)) ?? { next: again, reason: "still_outdated" };
      case "different_version":
        return { next: "redo", reason: reasonOf(version ?? "same") };
      case "not_ready":
        // Alone, a container that was already running is replaced right away.
        return !together && !started ? { next: "redo", reason: result } : { next: "failed", reason: result };
      default:
        return { next: "failed", reason: result };
    }
  }

  function startChecks(together: boolean): StartChecks {
    return {
      async beforeStart() {
        if (!together && startFirst) return undefined;
        const { version, reply } = await readStandby(false);
        if (together && version !== "same") return version;
        return startFirst || reply?.running === false ? undefined : version;
      },
      beforeStop: () => checkBeforeStop(together),
    };
  }

  /**
   * This instance may be left over from an older version, and the container may belong to the next one. Returns the
   * version of the standby if the container of the entry must not be stopped. An unknown one only prevents it if the
   * replacement relies on the standby.
   */
  async function checkBeforeStop(together: boolean): Promise<Version | undefined> {
    const { version } = await readStandby(false);
    return version === "stale" || (together && version !== "same") ? version : undefined;
  }

  /** Stops what runs at the places, at the same time. Returns a round if that did not work. */
  async function stopAt(
    places: Place[],
    found: Partial<Record<Place, Found>>,
    together: boolean,
  ): Promise<Round | undefined> {
    const reasons = await Promise.all(places.map((place) => stopOne(place, found[place], together)));
    if (reasons.includes("destroy")) return { next: "failed", reason: "destroy" };
    const reason = reasons.find((r) => r !== undefined);
    return reason && { next: "redo", reason };
  }

  /** The last step: the switch is done, so a failure here is left to the next review. */
  async function stopOther(place: Place, found: Found): Promise<Round> {
    const reason = await stopOne(place, found, true);
    return { next: reason && reason !== "destroy" && place === "standby" ? "redo" : "done", reason };
  }

  /** Returns why the container could not be stopped: "destroy", or the version of the standby that prevented it. */
  async function stopOne(place: Place, found: Found | undefined, together: boolean): Promise<Failure | undefined> {
    if (!found?.running) return undefined;
    stops[place].count++;
    stops[place].inProgress = true;
    if (active?.place === place) active = undefined;
    try {
      // A request that arrives just before the container exits would fail.
      const until = Date.now() + drainTimeoutMs;
      while (waiting[place] > 0 && Date.now() < until) await sleep(Math.min(POLL_INTERVAL_MS, until - Date.now()));
      if (place === "entry") {
        const version = await checkBeforeStop(together);
        if (version) return reasonOf(version);
        return (await own.stop(found.at)) ? undefined : "destroy";
      }
      const { version, reply } = await callStandby("stop", { at: found.at }, drainTimeoutMs + 15_000);
      if (version === "stale") return version;
      return reply?.result === "ok" ? undefined : "destroy";
    } finally {
      // A selection that began during the stop may hold an answer of the standby from before its container stopped.
      if (place === "standby") stops.standby.count++;
      stops[place].inProgress = false;
    }
  }
}

function stateOf(found: Found, { image, revision }: Settings): State {
  if (!found.running) return "stopped";
  if (!found.image) return "unknown";
  if (found.image !== image) return "image";
  return revision === undefined || found.rev === revision ? "current" : "revision";
}

function isOutdated(state: State): state is Outdated {
  return state === "image" || state === "revision";
}

/**
 * Whether it is still the container that was started at that time. undefined stands for one whose start time could not be
 * read. The caller must not have seen it stopped since. While another one is starting, its start time is not known.
 */
function isTarget(found: Found, at: Found["at"]): boolean {
  return found.running && (at === undefined || found.image === undefined || found.at === at);
}

/**
 * Whether both start times are known and differ. A container that is starting does not count as another one: it can be
 * the expected one, stuck in its start, which has to be stopped.
 */
function isOther(found: Found, at: Found["at"]): boolean {
  return typeof at === "string" && typeof found.at === "string" && at !== found.at;
}

/** Whether another container is in place of the one started at that time. known is what was read about it before. */
function isReplaced(found: Found, at: Found["at"], known: Found["at"]): boolean {
  return isOther(found, at) || (known !== undefined && found.image !== undefined && found.at !== known);
}

function startTime({ at }: Found): number {
  return Number(at ?? 0) || 0;
}

function otherPlace(place: Place): Place {
  return place === "entry" ? "standby" : "entry";
}

/** With the same version on both sides, the containers were still not as expected. */
function reasonOf(version: Version): Failure {
  return version === "same" ? "still_outdated" : version;
}

function isSuccess(status: number | undefined): boolean {
  return status !== undefined && status >= 200 && status < 300;
}

function parseReply(text: string, op: string): StandbyState {
  const reply = parseObject(text);
  if (typeof reply?.protocol !== "number") return { version: "misconfigured" };
  const isComplete = typeof reply.result === "string" && (op !== "read" || typeof reply.running === "boolean");
  const usable = isComplete ? (reply as unknown as StandbyReply) : undefined;
  if (reply.protocol !== PROTOCOL || reply.sameVersion === false) return { version: "stale", reply: usable };
  return reply.sameVersion === true && usable ? { version: "same", reply: usable } : { version: "misconfigured" };
}

function parseObject(text: string | undefined): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text ?? "");
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** Copies the response only if needed, because the headers of a fetched response cannot be changed. */
function withoutControlHeader(response: Response): Response {
  if (!response.headers.has(CONTROL_HEADER)) return response;
  const copy = new Response(response.body, response);
  copy.headers.delete(CONTROL_HEADER);
  return copy;
}

function assertValid(settings: Settings): void {
  const { image, readinessPath, revision, updateOrder } = settings;
  // Wrangler does not check types, so a missing binding has to be reported here.
  const namespace = settings.namespace as Partial<ContainerNamespace> | undefined;
  if (!image) throw new TypeError("image must not be empty: check the image name in ctx.container.images");
  if (typeof namespace?.getByName !== "function") {
    throw new TypeError("namespace must be the binding of this Durable Object class, such as this.env.API");
  }
  if (!["start-first", "stop-first"].includes(updateOrder)) {
    throw new TypeError('updateOrder must be "start-first" or "stop-first"');
  }
  if (!readinessPath.startsWith("/")) throw new TypeError('readinessPath must start with "/"');
  if (revision !== undefined && !isValidRevision(revision)) {
    throw new TypeError("revision must be 1 to 64 bytes in UTF-8 without control characters");
  }
  assertInteger("port", settings.port, 1, 65_535);
  assertInteger("inactivityTimeoutMs", settings.inactivityTimeoutMs, 1_000, 21_600_000);
  assertInteger("startupTimeoutMs", settings.startupTimeoutMs, 1_000, 120_000);
  assertInteger("drainTimeoutMs", settings.drainTimeoutMs, 0, 60_000);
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

function notDelivered(headers?: Record<string, string>): Response {
  return errorResponse(503, "not-delivered", { "Retry-After": "5", ...headers });
}

function log(event: string, fields?: Record<string, unknown>): void {
  console.log(JSON.stringify({ event, ...fields }));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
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
