import { buildApp } from "./app.js";
import { env } from "./env.js";

const app = await buildApp();

// Graceful shutdown: fecha o Fastify (que dispara o onClose do prisma).
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    app.log.info(`${signal} recebido, encerrando...`);
    try {
      await app.close();
      process.exit(0);
    } catch (error) {
      app.log.error({ err: error }, "falha ao encerrar");
      process.exit(1);
    }
  });
}

try {
  await app.listen({ port: env.BACKEND_PORT, host: "0.0.0.0" });
  app.log.info(`Docs: http://localhost:${env.BACKEND_PORT}/docs`);
} catch (error) {
  app.log.error({ err: error }, "falha ao subir o servidor");
  process.exit(1);
}
