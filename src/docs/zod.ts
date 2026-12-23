import { extendZodWithOpenApi, OpenAPIRegistry } from "@asteasolutions/zod-to-openapi";
import { z } from "zod";

// Adds .openapi() to zod schemas so one schema both validates requests and documents them at /docs.
extendZodWithOpenApi(z);

export { z };

/** Every module registers its routes here; src/docs/openapi.ts turns this into the OpenAPI document. */
export const registry = new OpenAPIRegistry();

export const bearerAuth = registry.registerComponent("securitySchemes", "bearerAuth", {
  type: "http",
  scheme: "bearer",
  bearerFormat: "JWT",
});

export const ErrorSchema = z
  .object({
    error: z.object({
      code: z.string().openapi({ example: "INVALID_TRANSITION" }),
      message: z.string(),
      details: z.unknown().optional(),
      request_id: z.string().optional(),
    }),
  })
  .openapi("Error");

/** Helper: standard error responses for a route's docs. */
export function errorResponses(...codes: number[]) {
  const descriptions: Record<number, string> = {
    400: "Validation error",
    401: "Missing or invalid token",
    403: "Wrong role or not your resource",
    404: "Not found",
    409: "Conflict (illegal transition, expired offer, duplicate...)",
    422: "Unprocessable",
    429: "Rate limited",
  };
  return Object.fromEntries(
    codes.map((c) => [c, { description: descriptions[c] ?? "Error", content: { "application/json": { schema: ErrorSchema } } }]),
  );
}
