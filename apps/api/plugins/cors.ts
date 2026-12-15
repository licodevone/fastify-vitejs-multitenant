import fp from "fastify-plugin";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import type { FastifyInstance } from "fastify";
import { env } from "../env.js";

export default fp(async (app: FastifyInstance) => {
  await app.register(helmet, {
    // O Scalar em /docs precisa carregar script e style inline.
    contentSecurityPolicy: false,
  });

  await app.register(cors, {
    // Nunca "*". Com credentials: true, "*" e rejeitado pelo browser
    // e o cookie de sessao nunca chega.
    origin: env.CORS_ORIGIN,
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  });

  await app.register(rateLimit, {
    max: 100,
    timeWindow: "1 minute",
  });
}, { name: "cors" });
