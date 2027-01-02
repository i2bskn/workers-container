# Changelog

This project follows [Semantic Versioning](https://semver.org/). See [Versioning](README.md#versioning) for what counts as a breaking change.

## 0.1.0-beta.2

### Breaking changes

- The `namespace` option is required. Pass the binding of the Durable Object class itself.
- By default, the new container now starts and becomes ready before the old one stops (`updateOrder: "start-first"`), so two containers run during a replacement. To keep the previous order, which never runs two on purpose, set `updateOrder: "stop-first"`.

Before:

```ts
private readonly container = createContainerHandler(this.ctx, {
  image: this.ctx.container!.images.api,
  port: 8080,
  // ...
});
```

After:

```ts
private readonly container = createContainerHandler(this.ctx, {
  image: this.ctx.container!.images.api,
  namespace: this.env.API, // The binding of this class itself
  updateOrder: "stop-first", // Only to keep stopping the old container first
  port: 8080,
  // ...
});
```

The library now also calls a second Durable Object of the class, so check your class and your Worker before upgrading:

- `fetch()` of the class must pass every request on unchanged. With routing or authentication in it, the old container may never be replaced. Move them to the Worker.
- Do not use `retryable()` with the `fetch()` of the Durable Object.
- Options must not be derived from `ctx.id` or `ctx.storage`, because both Durable Objects must have the same options and these values differ between them.
- Names of Durable Objects that come from outside must not begin with `standby:`.

See [Upgrading from 0.1.0-beta.1](README.md#upgrading-from-010-beta1).

### Fixed

- A deployment during a replacement could stop the new container.

## 0.1.0-beta.1

The first beta: starting the container, waiting until it is ready, forwarding requests, and replacing the container when the image or the configuration changes.
