# @i2bskn/workers-container

Runs an HTTP container behind Cloudflare® Durable Objects™, using [Cloudflare Containers](https://developers.cloudflare.com/containers/) with the `durable_object` scheduling policy. It is a small helper that you call from your own Durable Object class. It:

1. starts the container,
2. waits until the server accepts requests,
3. forwards requests without changing the `Host`, and
4. after a deployment, starts a container with the new image or the new configuration, switches to it once it is ready, and then stops the old one.

One container runs normally, and two during a replacement. To stop the old one first instead, see [Order of a replacement](#order-of-a-replacement).

It has no runtime dependencies, writes nothing to the storage of the Durable Object, and is ESM only.

It does not split requests between versions, balance load across containers, or do periodic health checks, cron, or TCP. WebSocket responses are returned as they are, but are not tested.

## Status of Cloudflare Containers

According to the official documentation as of 2027-01-02, the [`default` scheduling policy](https://developers.cloudflare.com/containers/configuration/scheduling-policy/) and the [`Container` class](https://developers.cloudflare.com/containers/guides/migrate-to-durable-object-container-api/) of `@cloudflare/containers` are deprecated, and the `durable_object` scheduling policy is in public beta. This library works with the `durable_object` policy. During the beta, the required version of Wrangler can change to follow changes on the Cloudflare side.

## Requirements

- Wrangler 4.136.0 or later. `wrangler dev` also needs Docker.
- A compatibility date of 2026-11-17 or later, or the `enable_request_signal` compatibility flag. Without it, the library cannot tell a disconnected client from a failure of the container, and checks the container again after a disconnect.

## Install

```sh
npm install --save-exact @i2bskn/workers-container@beta
```

Pin the exact version during the beta: a range would also accept the next beta, which can contain breaking changes.

## Usage

### wrangler.jsonc

```jsonc
{
  "name": "my-api",
  "main": "src/index.ts",
  "compatibility_date": "2026-12-17",
  "workers_dev": false, // Serve only on the custom domain. Without this, workers.dev reaches it too
  "routes": [{ "pattern": "api.example.com", "custom_domain": true }],
  "triggers": { "crons": ["* * * * *"] }, // Only if you use scheduled() below
  "containers": [
    {
      "class_name": "Api",
      "scheduling_policy": "durable_object",
      "images": { "api": { "dockerfile": "./Dockerfile" } },
    },
  ],
  "durable_objects": {
    "bindings": [{ "name": "API", "class_name": "Api" }],
    // With the default (deferred), a running Durable Object can keep the old code for up to 5 minutes,
    // and the two Durable Objects can run different versions for longer
    "code_update_strategy": { "mode": "immediate" },
  },
  "exports": { "Api": { "type": "durable-object", "storage": "sqlite" } },
  "version_metadata": { "binding": "CF_VERSION_METADATA" },
}
```

`code_update_strategy` applies to every Durable Object class of the Worker. If you have objects that should not be interrupted, such as ones that hold WebSockets, put them in another Worker.

### Worker

```ts
import { DurableObject } from "cloudflare:workers";
import { createContainerHandler } from "@i2bskn/workers-container";

export class Api extends DurableObject<Env> {
  private readonly container = createContainerHandler(this.ctx, {
    image: this.ctx.container!.images.api,
    namespace: this.env.API, // The binding of this class itself
    port: 8080,
    readinessPath: "/health",
    revision: this.env.CF_VERSION_METADATA.id,
    startOptions: () => ({
      instance: "basic",
      enableInternet: true,
      env: {
        DATABASE_URL: this.env.DATABASE_URL,
        APP_VERSION: this.env.CF_VERSION_METADATA.id, // Returned by /health. See "Deploying"
      },
    }),
  });

  override fetch(request: Request): Promise<Response> {
    return this.container.fetch(request);
  }
}

async function callApi(request: Request, env: Env): Promise<Response> {
  try {
    return await env.API.getByName("main").fetch(request);
  } catch {
    // For example, the Durable Object was reset. Whether the request was delivered is unknown
    return new Response("Bad Gateway", { status: 502, headers: { "Cache-Control": "no-store" } });
  }
}

export default {
  fetch: (request, env) => callApi(request, env),

  async scheduled(_event, env) {
    const res = await callApi(
      new Request("https://api.example.com/jobs/tick", {
        method: "POST",
        headers: { Authorization: `Bearer ${env.JOB_TOKEN}` },
      }),
      env,
    );
    await res.body?.cancel();
    // Without this, a failed job is recorded as a success in the cron history
    if (!res.ok) throw new Error(`job failed: ${res.status}`);
  },
} satisfies ExportedHandler<Env>;
```

[`examples/go-api`](examples/go-api) is a complete example with a Go server.

### The second Durable Object

A Durable Object has one container. To run the old and the new one at the same time, the library calls a second Durable Object of the same class through `namespace`, named `standby:` and the ID of the first one. Requests still go to the one you call, which passes them on when the container in the second one is active. Because both run your class:

- Pass the request to `this.container.fetch(request)` unchanged. Routing or authentication inside the Durable Object would also block the internal calls, so write it in the Worker.
- Do not use `retryable()` with the `fetch()` of the Durable Object. A request could then be processed twice.
- Do not derive options from `ctx.id` or `ctx.storage`. They differ between the two, so the container would not be replaced, or would start with the wrong configuration.
- If you use the storage or alarms yourself, each of the two has its own.
- While requests come in, the library looks at both containers every 30 seconds, and every 5 seconds while the two run different versions or once after a start with `stop-first`. This wakes the second Durable Object even if its container is stopped, so the requests and the duration of your Durable Objects increase.
- If the name of the Durable Object comes from outside, reject names that begin with `standby:`.
- If the Worker calls `env.API.jurisdiction("eu")`, pass the same as `namespace`.

### Options

| Option                | Default         | Description                                                                                                                                                                                                                      |
| --------------------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `image`               | required        | `ctx.container.images.<name>`                                                                                                                                                                                                    |
| `namespace`           | required        | The binding of this Durable Object class itself, such as `this.env.API`                                                                                                                                                          |
| `updateOrder`         | `"start-first"` | `"start-first"` or `"stop-first"`. See [Order of a replacement](#order-of-a-replacement)                                                                                                                                         |
| `port`                | required        | The HTTP port the container listens on. 1 to 65,535                                                                                                                                                                              |
| `readinessPath`       | required        | Answers 2xx once the server accepts requests. Starts with `/`                                                                                                                                                                    |
| `startOptions`        | required        | `enableInternet` (required), `instance`, `env`, and `entrypoint` for `start()`. A function is called only before a start, and with `stop-first` before the old container stops, which then goes on running if the function fails |
| `revision`            | none            | Replaces the container when it changes, even if the image is the same. 1 to 64 bytes in UTF-8, without control characters                                                                                                        |
| `inactivityTimeoutMs` | 600,000         | How long the container outlives the last use of the Durable Object. 1,000 to 21,600,000                                                                                                                                          |
| `startupTimeoutMs`    | 30,000          | How long to wait for `readinessPath`. 1,000 to 120,000                                                                                                                                                                           |
| `drainTimeoutMs`      | 10,000          | How long to wait after SIGTERM before the container is destroyed, and before it for requests without response headers. 0 to 60,000                                                                                               |

An invalid value throws when the handler is created. Unknown options are ignored.

`enableInternet` is required because the platform default is `false`, which would leave the container unable to reach a database.

A deployment that changes `port` interrupts requests, because the old container is then called on the new port. `readinessPath` can change: any HTTP answer from an old container counts as ready.

### Order of a replacement

|                                 | `start-first` (default)                                                                                                                | `stop-first`                                                                                     |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Requests during a replacement   | The old version answers                                                                                                                | They wait until the old container has stopped and the new one is ready                           |
| A version that does not start   | The old version goes on answering. If its container stops, for example because it sleeps or the host restarts, 503 until you roll back | 503 until you roll back                                                                          |
| Containers at the same time     | Two during a replacement                                                                                                               | One                                                                                              |
| Memory and database connections | Those of two containers during a replacement                                                                                           | Those of one                                                                                     |
| Suited to                       | Most APIs                                                                                                                              | Schema changes that the old version cannot work with, and work that must run only once at a time |

You can change it with each deployment. The value of the newly deployed version applies.

- With `start-first`, the new version can begin a job before the old version has finished the previous one. For a job that runs every minute, prevent the overlap in the application, for example with a database lock, or use `stop-first`.
- With `start-first`, the switch happens as soon as the new container is ready, and the old one is then stopped. If the new version crashes after that, requests wait for it to start again, and the old version does not come back until you roll back.
- With `stop-first`, if no container runs and the second Durable Object cannot be reached, nothing starts until it can be, to avoid running two. Requests that wait too long get a 503.
- `stop-first` does not guarantee that two containers never overlap, for example because of code left in a previous Durable Object. The next look at both containers stops the extra one. If you need strict exclusion, implement it in the application.

### Why set `revision`

The image alone does not change when you change a secret or an environment variable, so a running container would keep the old values. With `CF_VERSION_METADATA.id`, every deployment replaces the container, including one that changes only the Worker. To avoid that, pass a string you choose, pass the same string as `APP_VERSION`, and make CI wait for that string (see [Deploying](#deploying)). Otherwise CI would roll back a deployment that works.

`code_update_strategy` applies to one deployment and does not carry over. `wrangler secret put` is a deployment of its own, so the change may take up to 5 minutes to apply (not verified). When it is urgent, use `wrangler versions secret put`, then `wrangler versions deploy <VERSION_ID>@100% --durable-objects-code-update-mode immediate`.

### Sleeping and staying awake

Without requests, the container stops after `inactivityTimeoutMs`, and the next request is a cold start. To keep it running, send a request from a Cron Trigger at a shorter interval. The limit is 6 hours, so no setting keeps it running forever without requests. It can still stop at times, for example for host maintenance, and the next request starts it again.

## What the container must do

- Listen on `0.0.0.0:<port>`.
- Answer `readinessPath` within 1 second, also under load, and without checking external services. If it checked the database, a short database outage would restart the container. A container that is answering is not stopped because this path is slow. But after a failed request, or when the Durable Object is recreated, one that stays slower than 1 second is not chosen, which leads to a restart or a 503. The `Host` of this request is `container`, so allow it on this path if you validate `Host`.
- On SIGTERM, stop accepting requests, finish the ones in progress, and exit. Allow less time than `drainTimeoutMs`, such as 8 seconds for the default of 10. In Go, use `signal.NotifyContext` and `http.Server.Shutdown`. If the server keeps accepting requests after SIGTERM, going back to the previous version within `drainTimeoutMs` of a switch can cause 502 responses and an interruption of several seconds.
- Authenticate internal paths such as jobs. Every path is reachable from outside. Blocking a path in the Worker is only a supplement, because encoded spellings can get around it.
- Read the client IP from `CF-Connecting-IP`. Do not trust `X-Forwarded-For`.
- Limit the processing time of each request. The library does not time out a forwarded request.
- Write to the database in transactions, so that a forced stop leaves no partial data.

## Forwarding

Only the scheme of the URL changes, to `http:`. The host, path, query, method, headers, and body stay as they are, except that `X-Forwarded-Proto` and `X-Forwarded-Host` are overwritten with the original scheme and host, and `X-Container-Control` is removed: the two Durable Objects use it between them. It is also removed from responses. Redirects of the application are returned to the client, and responses are not buffered.

## Errors

`fetch()` never throws and never sends a request to the application twice.

| Situation                                                                               | Response                                                  | Did it reach the application? | Safe to retry                     |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------- | ----------------------------- | --------------------------------- |
| No container can answer, and starting one failed                                        | 503, `X-Container-Delivery: not-delivered`, `Retry-After` | No                            | Yes                               |
| The connection broke before the response headers                                        | 502, `X-Container-Delivery: unknown`                      | Unknown                       | If idempotent                     |
| The call from the first Durable Object to the second one failed                         | 502, `X-Container-Delivery: unknown`                      | Unknown                       | If idempotent                     |
| The container in the second Durable Object had just stopped, and the request has a body | 503, `X-Container-Delivery: not-delivered`, `Retry-After` | No                            | Yes                               |
| The new version does not start, and the old container runs (`start-first`)              | The answer of the old version                             | Yes                           | Not needed                        |
| The connection broke in the response body                                               | The body is cut off                                       | Yes                           | If idempotent                     |
| The Durable Object was reset or overloaded, or the handler could not be created         | `stub.fetch()` throws in the Worker                       | Unknown                       | If idempotent                     |
| The application answered 4xx or 5xx                                                     | As it is, without `X-Container-Delivery`                  | Yes                           | Depends on the application        |
| The application does not answer                                                         | Waits                                                     | Yes                           | Limit the time in the application |

Do not retry on a 503 alone: only a 503 with `X-Container-Delivery: not-delivered` is known not to have reached the application.

A request waits for a container for at most `drainTimeoutMs + startupTimeoutMs + 10 seconds`, which is 50 seconds by default, and then gets a 503. The replacement goes on, and the next request waits for the rest of it.

### Logs

The library writes one line of JSON per event to the console: `ready`, `stopped`, `switched`, `failed`, `forward_failed`, and `inactivity_timeout_failed`, with `durationMs` and `reason` where they apply, `to` (`entry` for the Durable Object you call, `standby` for the second one) for `switched`, and `forced: true` if the container was destroyed. `failed` with `stale` means that the second Durable Object runs another version, `unreachable` that it did not answer, and `misconfigured` that its answer was not understood, for example because `namespace` is the binding of another class, or because your `fetch()` did not pass the internal call on. The lines contain no error messages, environment variables, URLs, or image names. For the cause of a failed start, see the logs of the container.

## Deploying

The replacement begins with the first request to the updated Durable Object. With `start-first`, the old version answers that request and the following ones until the switch, so a single 200 does not show that the deployment worked.

1. Return the version (`APP_VERSION`) from `readinessPath`.
2. In CI, repeat the request after the deployment until the new version is returned. Allow at least `startupTimeoutMs + 2 × drainTimeoutMs + 90 seconds`, which is 140 seconds by default, or 10 minutes for the first deployment, which can take minutes to prepare the image. Set the timeout of each request to at least `drainTimeoutMs + startupTimeoutMs + 20 seconds`, which is 60 seconds by default.
3. If the new version does not appear, run `wrangler rollback --durable-objects-code-update-mode immediate` and check in the same way.

With `start-first`, the old version goes on answering when the new one does not start. **The service looks healthy from outside**, so without this check you would not notice that the deployment failed. With `stop-first`, requests get a 503 until you roll back.

Old and new code overlap for a while, so prepare for it:

| Period                                                                         | What happens                                                                                                                                | What to do                                                                              |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| From a database schema change to the replacement                               | Old code runs on the new schema                                                                                                             | Add columns first, and remove them in the next deployment                               |
| From the new Worker to the updated Durable Object                              | The new Worker calls the old Durable Object and container                                                                                   | Keep the Worker and the application compatible by one version in both directions        |
| From the start of the new container to the stop of the old one (`start-first`) | Both use the database and other services                                                                                                    | Use a schema that works with both versions, and allow the connections of two containers |
| From SIGTERM to the exit                                                       | The old container finishes its requests                                                                                                     | Shut down gracefully                                                                    |
| During a gradual deployment                                                    | Each Durable Object runs either version. If the two differ, the replacement waits, and a container that hangs meanwhile may not be replaced | Deploy to 100% at once                                                                  |

## Adding, moving, and removing

The Durable Object class stays your own code, so adding the library, moving to something else, and removing it each change a few lines in the class. All of this is optional.

To add it to a class that already uses the `durable_object` policy, write `createContainerHandler(...)` and `fetch()` as above. If you set `revision`, the running container is replaced once, because it has no `rev` label. An application with the `default` policy cannot be switched by changing the setting: create another Durable Object class.

### Upgrading from 0.1.0-beta.1

The library now also calls a second Durable Object of your class. Check these first:

- `fetch()` of the class passes every request to `this.container.fetch(request)` unchanged. Move routing and authentication to the Worker. If they block the internal calls, **the old container goes on answering and is never replaced**, with `misconfigured` in the logs.
- The Worker does not use `retryable()` with the `fetch()` of the Durable Object.
- No option is derived from `ctx.id` or `ctx.storage`.
- If the name of the Durable Object comes from outside, names that begin with `standby:` are rejected.

Then add the `namespace` option. When the image or the `revision` changes, the running container is treated as the old one, and the first replacement already follows `updateOrder`. To run only one container at a time, also set `updateOrder: "stop-first"`.

Deploy to 100% at once and with `immediate`, both for the upgrade and for going back. If only one of the two Durable Objects runs `0.1.0-beta.1`, internal calls of the library reach your application. After going back, a container in the second Durable Object stays for a while without being used.

### Moving and removing

To move or remove it:

1. Deploy once with `updateOrder: "stop-first"` and a changed image or `revision`. Then only the Durable Object that you call has a container (`switched` with `"to":"entry"` in the logs). Without this step, the next request can be a cold start, and a container can stay in the second Durable Object for a while without being used. How long is not verified.
2. Check that what you move to starts the container, waits until it is ready, replaces it on image and configuration changes, keeps the `Host`, distinguishes failures that did not reach the application, and calls `setInactivityTimeout()` after a start and after the Durable Object is recreated. Add what is missing in your class, and update callers that read `X-Container-Delivery`.
3. Replace the lines in the class.
   - For a function or a component, replace `createContainerHandler(...)` and the body of `fetch()`.
   - For a base class, also replace `extends DurableObject`. Keep the class name. Changing only the base class [does not need a Durable Object migration](https://developers.cloudflare.com/containers/guides/migrate-to-durable-object-container-api/).
   - For a different scheduling policy, create another Durable Object class and switch the target of `getByName()`.
   - To keep the code yourself, copy [`src/index.ts`](src/index.ts) and keep the copyright notice.
4. Deploy, and check the version as in [Deploying](#deploying). The container keeps running across the change, so this also shows that no container with the old configuration is left.
5. Remove the dependency. There is no data to migrate.

To go back, revert the change and deploy. With `revision`, a container without the `rev` label is replaced once. Without it, and with the same image, the container started by the other code stays in use, so change the image or the `revision`. If the other code used the storage or alarms of the Durable Object, check whether they can stay or have to be removed first.

## Stability

| You can rely on                                                                                                              | Can change without notice                                                                                                                  |
| ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| The function name, its arguments, and `fetch()`                                                                              | Files and internal functions                                                                                                               |
| The name, type, unit, meaning, range, and default of each option, and that an invalid value throws on creation               | Check intervals, the timeout of each check, the 30 seconds between reviews, the 5-second limit on platform calls, and the number of starts |
| `fetch()` does not throw and does not retry                                                                                  | The text of 502 and 503 bodies                                                                                                             |
| When 502 and 503 are used, the values of `X-Container-Delivery`, `Cache-Control: no-store`, and that a 503 has `Retry-After` | The number of seconds in `Retry-After`                                                                                                     |
| The meaning of the two values of `updateOrder`, and the `standby:` prefix                                                    | The calls between the two Durable Objects, and the values of `X-Container-Control`                                                         |
| What forwarding changes and keeps                                                                                            | The events and fields of the logs. Pin the version if you monitor them                                                                     |
| The order of stopping (SIGTERM, `drainTimeoutMs`, destroy) and how `readinessPath` is called (GET, `Host: container`, 2xx)   |                                                                                                                                            |
| Nothing is written to the storage of the Durable Object by default                                                           |                                                                                                                                            |
| The labels `rev` (`revision`) and `at` (start time) are used                                                                 |                                                                                                                                            |
| The names of the exported types. `ContainerHandler`, `ContainerContext`, and `ContainerNamespace` can get more members       |                                                                                                                                            |

New options are always optional, and omitting them keeps the behavior as it was.

### Versioning

| Version           | Rule                                                                                    |
| ----------------- | --------------------------------------------------------------------------------------- |
| `0.1.0-beta.N`    | Anything can change                                                                     |
| `0.x`             | A breaking change raises the minor version. Additions and fixes raise the patch version |
| `1.0.0` and later | Semantic Versioning                                                                     |

A change that only follows the platform and needs nothing from you is not a breaking change. Requiring a newer Wrangler or compatibility date is. The [changelog](CHANGELOG.md) shows the code before and after each breaking change.

## Not verified yet

The following can only be checked in production and has not been verified:

- Whether requests are answered without an interruption during a replacement in production.
- Whether the `Host` also reaches the container unchanged in production. It does with `wrangler dev`.
- Whether a request being forwarded through the second Durable Object finishes when a deployment with `immediate` resets the Durable Objects.
- Whether code left in the old Durable Object can still control the container. The library assumes that it can. Before it starts or stops a container, it checks that the version is still the current one, which works only while the second Durable Object can be reached. It also looks at both containers on the first request after 30 seconds, so an old version may answer for up to 30 seconds.
- How far apart the two Durable Objects get the new code in a deployment with `immediate`. Until both have it, the running container goes on answering.
- Where the second Durable Object is placed, and how much time passing a request through it adds.
- How two containers during a replacement count toward the price and the limits of the account. Assume two.
- When a container left in the second Durable Object stops after the library was removed.
- How long it takes until a secret changed with `wrangler secret put` applies.
- How much time the checks add to the first request after the Durable Object hibernated.

## License

MIT

This is an unofficial project. Cloudflare® and Durable Objects™ are trademarks of Cloudflare, Inc. The project is not affiliated with or sponsored by Cloudflare.
