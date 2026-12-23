import { OpenApiGeneratorV3 } from "@asteasolutions/zod-to-openapi";
import { registry } from "./zod.js";

let cached: ReturnType<OpenApiGeneratorV3["generateDocument"]> | null = null;

/** Built once from everything the modules registered (call after all routers are imported). */
export function openApiDocument() {
  cached ??= new OpenApiGeneratorV3(registry.definitions).generateDocument({
    openapi: "3.0.3",
    info: {
      title: "Tomato Live API",
      version: "1.0.0",
      description:
        "Order dispatch and live tracking backend. All errors use one format: " +
        '`{"error":{"code","message","details","request_id"}}`. Authenticate with `Authorization: Bearer <JWT>`.',
    },
    servers: [{ url: "/" }],
  });
  return cached;
}
