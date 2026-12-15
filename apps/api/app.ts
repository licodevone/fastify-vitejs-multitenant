import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";

import { env } from "./env.js";
import prismaPlugin from "./plugins/prisma.js";
import corsPlugin from "./plugins/cors.js";
import authPlugin from "./plugins/auth.js";
import swaggerPlugin from "./plugins/swagger.js";
import errorHandlerPlugin from "./plugins/error-handler.js";
import { healthRoutes } from "./routes/health.js";
import { meRoutes } from "./routes/me.js";
import { noteRoutes } from "./routes/notes.js";

/**
 * Monta a aplicacao SEM chamar listen().
 *
 * E o que torna o app testavel: `app.inject()` roda os handlers de verdade
 * sem abrir porta. server.ts e quem faz o listen.
 */
export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: env.LOG_LEVEL,
      ...(env.NODE_ENV === "development"
        ? {
            transport: {
              target: "pino-pretty",
              options: { translateTime: "HH:MM:ss", ignore: "pid,hostname" },
            },
          }
        : {}),
    },
  }).withTypeProvider<ZodTypeProvider>();

  // Zod passa a ser o validador e o serializador de toda rota.
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await app.register(errorHandlerPlugin);
  await app.register(prismaPlugin);

  // Ordem importa: CORS antes do auth, senao o preflight do cookie falha.
  await app.register(corsPlugin);
  await app.register(authPlugin);
  await app.register(swaggerPlugin);

  await app.register(
    async (api) => {
      await api.register(healthRoutes);
      await api.register(meRoutes);
      await api.register(noteRoutes);
    },
    { prefix: "/api/v1" },
  );

  return app;
}
