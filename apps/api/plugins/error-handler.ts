import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import { ZodError } from "zod";
import { hasZodFastifySchemaValidationErrors } from "fastify-type-provider-zod";
import { HttpError } from "../lib/tenant.js";
import { env } from "../env.js";

export default fp(async (app: FastifyInstance) => {
  app.setNotFoundHandler((request, reply) => {
    reply.status(404).send({
      error: "NotFound",
      message: `Rota ${request.method} ${request.url} nao existe.`,
    });
  });

  app.setErrorHandler((error, request, reply) => {
    if (hasZodFastifySchemaValidationErrors(error)) {
      return reply.status(400).send({
        error: "ValidationError",
        message: "Payload invalido.",
        issues: error.validation.map((issue) => ({
          path: issue.instancePath || issue.schemaPath,
          message: issue.message ?? "invalido",
        })),
      });
    }

    if (error instanceof ZodError) {
      return reply.status(400).send({
        error: "ValidationError",
        message: "Payload invalido.",
        issues: error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      });
    }

    if (error instanceof HttpError) {
      return reply.status(error.statusCode).send({
        error: error.name,
        message: error.message,
      });
    }

    // O type provider do Zod deixa `error` como unknown aqui; os branches
    // acima ja trataram os tipos conhecidos. Para o fallback, uma visao
    // estreita no formato FastifyError basta.
    const err = error as { statusCode?: number; name?: string; message?: string };
    const status = err.statusCode ?? 500;

    if (status >= 500) {
      request.log.error({ err: error }, "erro nao tratado");
    }

    reply.status(status).send({
      error: err.name || "InternalServerError",
      // Stack nunca vaza em producao.
      message:
        status >= 500 && env.NODE_ENV === "production"
          ? "Erro interno."
          : err.message,
    });
  });
}, { name: "error-handler" });
