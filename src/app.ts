import cors from "cors";
import express, { type Request, type Response } from "express";
import helmet from "helmet";
import { pinoHttp } from "pino-http";
import swaggerUi from "swagger-ui-express";
import { pool } from "./db/pool.js";
import { openApiDocument } from "./docs/openapi.js";
import { redis } from "./lib/redis.js";
import { errorHandler, notFoundHandler } from "./middleware/errorHandler.js";
import { requestId } from "./middleware/requestId.js";
import { authRouter } from "./modules/auth/auth.routes.js";
import { evalRouter } from "./modules/eval/eval.routes.js";
import { ordersRouter } from "./modules/orders/orders.routes.js";
import { ridersRouter } from "./modules/riders/riders.routes.js";
import { registerDispatchListeners } from "./modules/dispatch/background.js";
import { paymentsRouter } from "./modules/payments/payments.routes.js";
import { supportRouter } from "./modules/support/support.routes.js";
import { adminRouter } from "./modules/admin/admin.routes.js";
import { restaurantsRouter } from "./modules/restaurants/restaurants.routes.js";
import { trackingRouter } from "./modules/tracking/tracking.routes.js";
import { registerTrackingListeners } from "./modules/tracking/tracking.service.js";
import { logger } from "./utils/logger.js";

let listenersRegistered = false;

export function createApp() {
  if (!listenersRegistered) {
    registerDispatchListeners(); // READY -> dispatch queue
    registerTrackingListeners(); // status/assignment/payment -> Redis pub/sub -> SSE
    listenersRegistered = true;
  }
  const app = express();
  app.set("trust proxy", 1); // Render puts one proxy in front of us; needed for the real client IP.
  app.disable("x-powered-by");

  app.use(requestId);
  // Short request logs (method, path, status, time). Full headers would flood the logs:
  // 100 riders pinging every 5 s is 20 requests per second.
  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => (req as Request).requestId,
      autoLogging: { ignore: (req) => req.url === "/health" || req.method === "HEAD" },
      customLogLevel: (req, res, err) => {
        if (err || res.statusCode >= 500) return "error";
        if (res.statusCode >= 400) return "warn";
        // Rider pings and offer polling happen many times per second under load: log them only when they fail.
        if (/^\/api\/riders\/[^/]+\/(location|offers)$/.test(req.url?.split("?")[0] ?? "")) return "silent";
        return "info";
      },
      serializers: {
        req: (req: { id: string; method: string; url: string }) => ({ id: req.id, method: req.method, url: req.url.split("?")[0] }),
        res: (res: { statusCode: number }) => ({ status: res.statusCode }),
      },
    }),
  );
  app.use(helmet({ contentSecurityPolicy: false })); // API + Swagger UI; CSP off so /docs loads its inline assets
  app.use(cors());
  // JSON for every route EXCEPT the payment webhook, which reads the raw bytes itself to verify the signature.
  const jsonParser = express.json({ limit: "100kb" });
  app.use((req, res, next) => (req.path === "/api/payments/webhook" ? next() : jsonParser(req, res, next)));

  // Liveness: used by UptimeRobot. Deliberately touches NO database, so pings don't keep Neon awake
  // (Neon's free plan has a monthly compute budget; an always-awake database would use it up).
  app.get("/health", (_req, res) => res.json({ status: "ok", uptime_s: Math.round(process.uptime()) }));

  // Readiness: checks real dependencies. Use it by hand or in deploy checks, not every 5 minutes.
  app.get("/health/ready", async (_req: Request, res: Response) => {
    const [db, cache] = await Promise.allSettled([pool.query("SELECT 1"), redis.ping()]);
    const ok = db.status === "fulfilled" && cache.status === "fulfilled";
    res.status(ok ? 200 : 503).json({ status: ok ? "ok" : "degraded", db: db.status === "fulfilled" ? "ok" : "down", redis: cache.status === "fulfilled" ? "ok" : "down" });
  });

  app.use("/api/auth", authRouter);
  app.use("/api/orders", trackingRouter); // GET /api/orders/:id/track (SSE; accepts ?token=)
  app.use("/api/orders", ordersRouter);
  app.use("/api/payments", paymentsRouter);
  app.use("/api/support", supportRouter);
  app.use("/api/restaurants", restaurantsRouter);
  app.use("/api/admin", adminRouter);
  app.use("/api/riders", ridersRouter);
  app.use("/api/eval", evalRouter);

  // OpenAPI docs (built after all routers above have registered their paths)
  const doc = openApiDocument();
  app.get("/docs/openapi.json", (_req, res) => res.json(doc));
  app.use("/docs", swaggerUi.serve, swaggerUi.setup(doc, { customSiteTitle: "Tomato Live API" }));
  app.get("/", (_req, res) => res.redirect("/docs"));

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
