import { DurableObject } from "cloudflare:workers";
import { createContainerHandler } from "@i2bskn/workers-container";

interface Env {
  API: DurableObjectNamespace<Api>;
  CF_VERSION_METADATA: WorkerVersionMetadata;
}

export class Api extends DurableObject<Env> {
  private readonly container = createContainerHandler(this.ctx, {
    image: this.ctx.container!.images.api,
    namespace: this.env.API,
    port: 8080,
    readinessPath: "/health",
    revision: this.env.CF_VERSION_METADATA.id,
    startOptions: () => ({
      instance: "basic",
      enableInternet: false,
      env: { APP_VERSION: this.env.CF_VERSION_METADATA.id },
    }),
  });

  override fetch(request: Request): Promise<Response> {
    return this.container.fetch(request);
  }
}

export default {
  async fetch(request, env) {
    try {
      return await env.API.getByName("main").fetch(request);
    } catch {
      // For example, the Durable Object was reset. Whether the request was delivered is unknown.
      return new Response("Bad Gateway", { status: 502, headers: { "Cache-Control": "no-store" } });
    }
  },
} satisfies ExportedHandler<Env>;
