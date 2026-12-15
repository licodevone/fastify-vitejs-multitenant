import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { healthResponse } from "../schemas/index.js";

export const healthRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    "/health",
    {
      schema: {
        tags: ["health"],
        summary: "Saude do servico e do banco",
        response: {
          200: healthResponse,
        },
      },
    },
    async () => {
      let db: "up" | "down" = "down";
      try {
        await app.prisma.$queryRaw`SELECT 1`;
        db = "up";
      } catch {
        db = "down";
      }

      return {
        status: "ok" as const,
        uptime: Math.round(process.uptime()),
        db,
        timestamp: new Date().toISOString(),
      };
    },
  );
};
