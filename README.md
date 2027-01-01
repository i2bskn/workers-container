# @i2bskn/workers-container

Runs an HTTP container behind Cloudflare® Durable Objects™, using [Cloudflare Containers](https://developers.cloudflare.com/containers/) with the `durable_object` scheduling policy. It is a small helper that you call from your own Durable Object class. It:

1. starts the container,
2. waits until the server accepts requests,
3. forwards requests without changing the `Host`, and
4. after a deployment, stops a container that runs the old image or the old configuration and starts the new one.

It has no runtime dependencies, writes nothing to the storage of the Durable Object, and is ESM only.

It does not do blue-green or zero-downtime replacement, load balancing across containers, periodic health checks, cron, or TCP. WebSocket responses are returned as they are, but are not tested.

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
    // With the default (deferred), a running Durable Object can keep the old code for up to 5 minutes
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

### Options

| Option                | Default  | Description                                                                                                                                    |
| --------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `image`               | required | `ctx.container.images.<name>`                                                                                                                  |
| `port`                | required | The HTTP port the container listens on. 1 to 65,535                                                                                            |
| `readinessPath`       | required | Answers 2xx once the server accepts requests. Starts with `/`                                                                                  |
| `startOptions`        | required | `enableInternet` (required), `instance`, `env`, and `entrypoint` for `start()`. A function is called only when the container is about to start |
| `revision`            | none     | Replaces the container when it changes, even if the image is the same. 1 to 64 bytes in UTF-8, without control characters                      |
| `inactivityTimeoutMs` | 600,000  | How long the container outlives the last use of the Durable Object. 1,000 to 21,600,000                                                        |
| `startupTimeoutMs`    | 30,000   | How long to wait for `readinessPath`. 1,000 to 120,000                                                                                         |
| `drainTimeoutMs`      | 10,000   | How long to wait after SIGTERM before the container is destroyed. 0 to 60,000                                                                  |

An invalid value throws when the handler is created. Unknown options are ignored.

`enableInternet` is required because the platform default is `false`, which would leave the container unable to reach a database.

### Why set `revision`

The image alone does not change when you change a secret or an environment variable, so a running container would keep the old values. With `CF_VERSION_METADATA.id`, every deployment replaces the container, including one that changes only the Worker. To avoid that, pass a string you choose, pass the same string as `APP_VERSION`, and make CI wait for that string (see [Deploying](#deploying)). Otherwise CI would roll back a deployment that works.

`code_update_strategy` applies to one deployment and does not carry over. `wrangler secret put` is a deployment of its own, so the change may take up to 5 minutes to apply (not verified). When it is urgent, use `wrangler versions secret put`, then `wrangler versions deploy <VERSION_ID>@100% --durable-objects-code-update-mode immediate`.

### Sleeping and staying awake

Without requests, the container stops after `inactivityTimeoutMs`, and the next request is a cold start. To keep it running, send a request from a Cron Trigger at a shorter interval. The limit is 6 hours, so no setting keeps it running forever without requests. It can still stop at times, for example for host maintenance, and the next request starts it again.

## What the container must do

- Listen on `0.0.0.0:<port>`.
- Answer `readinessPath` within 1 second, also under load, and without checking external services. If it checked the database, a short database outage would restart the container. The `Host` of this request is `container`, so allow it on this path if you validate `Host`.
- On SIGTERM, stop accepting requests, finish the ones in progress, and exit. Allow less time than `drainTimeoutMs`, such as 8 seconds for the default of 10. In Go, use `signal.NotifyContext` and `http.Server.Shutdown`.
- Authenticate internal paths such as jobs. Every path is reachable from outside. Blocking a path in the Worker is only a supplement, because encoded spellings can get around it.
- Read the client IP from `CF-Connecting-IP`. Do not trust `X-Forwarded-For`.
- Limit the processing time of each request. The library does not time out a forwarded request.
- Write to the database in transactions, so that a forced stop leaves no partial data.

## Forwarding

Only the scheme of the URL changes, to `http:`. The host, path, query, method, headers, and body stay as they are, except that `X-Forwarded-Proto` and `X-Forwarded-Host` are overwritten with the original scheme and host. Redirects of the application are returned to the client, and responses are not buffered.

## Errors

`fetch()` never throws and never sends a request twice.

| Situation                                                                       | Response                                                  | Did it reach the application? | Safe to retry                     |
| ------------------------------------------------------------------------------- | --------------------------------------------------------- | ----------------------------- | --------------------------------- |
| The start, readiness, or replacement failed                                     | 503, `X-Container-Delivery: not-delivered`, `Retry-After` | No                            | Yes                               |
| The connection broke before the response headers                                | 502, `X-Container-Delivery: unknown`                      | Unknown                       | If idempotent                     |
| The connection broke in the response body                                       | The body is cut off                                       | Yes                           | If idempotent                     |
| The Durable Object was reset or overloaded, or the handler could not be created | `stub.fetch()` throws in the Worker                       | Unknown                       | If idempotent                     |
| The application answered 4xx or 5xx                                             | As it is, without `X-Container-Delivery`                  | Yes                           | Depends on the application        |
| The application does not answer                                                 | Waits                                                     | Yes                           | Limit the time in the application |

Do not retry on a 503 alone: only a 503 with `X-Container-Delivery: not-delivered` is known not to have reached the application.

With the default options, a 503 usually comes within 50 seconds, and within about 70 seconds at worst, when platform calls are slow or a container also has to be stopped at the end.

### Logs

The library writes one line of JSON per event to the console: `ready`, `stopped`, `failed`, `forward_failed`, and `inactivity_timeout_failed`, with `durationMs` and `reason` where they apply, and `forced: true` if the container was destroyed. The lines contain no error messages, environment variables, URLs, or image names. For the cause of a failed start, see the logs of the container.

## Deploying

The replacement begins with the first request to the updated Durable Object. Right after a deployment, a request can still reach the old one, so a single 200 does not show that the deployment worked.

1. Return the version (`APP_VERSION`) from `readinessPath`.
2. In CI, repeat the request after the deployment until the new version is returned. Allow 2 minutes, or 10 for the first deployment, which can take minutes to prepare the image. Set the timeout of each request above `2 × drainTimeoutMs + startupTimeoutMs + 20 seconds`, which is 70 seconds by default.
3. If the new version does not appear, run `wrangler rollback --durable-objects-code-update-mode immediate` and check in the same way.

The old container stops before the new one starts. A version that cannot start therefore answers 503 until you roll back.

Old and new code overlap for a while, so prepare for it:

| Period                                            | What happens                                              | What to do                                                                       |
| ------------------------------------------------- | --------------------------------------------------------- | -------------------------------------------------------------------------------- |
| From a database schema change to the replacement  | Old code runs on the new schema                           | Add columns first, and remove them in the next deployment                        |
| From the new Worker to the updated Durable Object | The new Worker calls the old Durable Object and container | Keep the Worker and the application compatible by one version in both directions |
| From SIGTERM to the exit                          | The old container finishes its requests                   | Shut down gracefully                                                             |
| During a gradual deployment                       | Each Durable Object runs either version                   | Deploy to 100% at once                                                           |

## Adding, moving, and removing

The Durable Object class stays your own code, so adding the library, moving to something else, and removing it each change a few lines in the class. All of this is optional.

To add it to a class that already uses the `durable_object` policy, write `createContainerHandler(...)` and `fetch()` as above. If you set `revision`, the running container is replaced once, because it has no `rev` label. An application with the `default` policy cannot be switched by changing the setting: create another Durable Object class.

To move or remove it:

1. Check that what you move to starts the container, waits until it is ready, replaces it on image and configuration changes, keeps the `Host`, distinguishes failures that did not reach the application, and calls `setInactivityTimeout()` after a start and after the Durable Object is recreated. Add what is missing in your class, and update callers that read `X-Container-Delivery`.
2. Replace the lines in the class.
   - For a function or a component, replace `createContainerHandler(...)` and the body of `fetch()`.
   - For a base class, also replace `extends DurableObject`. Keep the class name. Changing only the base class [does not need a Durable Object migration](https://developers.cloudflare.com/containers/guides/migrate-to-durable-object-container-api/).
   - For a different scheduling policy, create another Durable Object class and switch the target of `getByName()`.
   - To keep the code yourself, copy [`src/index.ts`](src/index.ts) and keep the copyright notice.
3. Deploy, and check the version as in [Deploying](#deploying). The container keeps running across the change, so this also shows that no container with the old configuration is left.
4. Remove the dependency. There is no data to migrate.

To go back, revert the change and deploy. With `revision`, a container without the `rev` label is replaced once. Without it, and with the same image, the container started by the other code stays in use, so change the image or the `revision`. If the other code used the storage or alarms of the Durable Object, check whether they can stay or have to be removed first.

## Stability

| You can rely on                                                                                                              | Can change without notice                                                                                                                               |
| ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The function name, its arguments, and `fetch()`                                                                              | Files and internal functions                                                                                                                            |
| The name, type, unit, meaning, range, and default of each option, and that an invalid value throws on creation               | Check intervals, the timeout of each check, the 30 seconds for which a check is trusted, the 5-second limit on platform calls, and the number of starts |
| `fetch()` does not throw and does not retry                                                                                  | The text of 502 and 503 bodies                                                                                                                          |
| When 502 and 503 are used, the values of `X-Container-Delivery`, `Cache-Control: no-store`, and that a 503 has `Retry-After` | The number of seconds in `Retry-After`                                                                                                                  |
| What forwarding changes and keeps                                                                                            | The events and fields of the logs. Pin the version if you monitor them                                                                                  |
| The order of stopping (SIGTERM, `drainTimeoutMs`, destroy) and how `readinessPath` is called (GET, `Host: container`, 2xx)   |                                                                                                                                                         |
| Nothing is written to the storage of the Durable Object by default                                                           |                                                                                                                                                         |
| The `rev` label is used for `revision`                                                                                       |                                                                                                                                                         |
| The names of the exported types. `ContainerHandler` and `ContainerContext` can get more members                              |                                                                                                                                                         |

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

- Whether a request being forwarded finishes when a deployment with `immediate` resets the Durable Object.
- Whether code left in the old Durable Object can still control the container. The library assumes that it can: it checks again after each start and on the first request after 30 seconds, so an old version may answer for up to 30 seconds.
- How long it takes until a secret changed with `wrangler secret put` applies.
- How much time the checks add to the first request after the Durable Object hibernated.

## License

MIT

This is an unofficial project. Cloudflare® and Durable Objects™ are trademarks of Cloudflare, Inc. The project is not affiliated with or sponsored by Cloudflare.
