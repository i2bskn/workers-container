# go-api

A Go server behind a Durable Object. It needs Docker.

In the root of the repository:

```sh
pnpm install
pnpm run build
pnpm --filter go-api run dev
```

Then:

```sh
curl http://localhost:8787/health
curl -H 'Host: tenant.example.com' 'http://localhost:8787/path?q=1'
```

The first request starts the container. The second one shows that the `Host` reaches the server unchanged.
