import fp from "fastify-plugin";
import type { FastifyInstance } from "fastify";
import { fromNodeHeaders } from "better-auth/node";
import { env } from "../env.js";
import { auth } from "../lib/auth.js";

declare module "fastify" {
  interface FastifyInstance {
    auth: typeof auth;
  }
}

export default fp(async (app: FastifyInstance) => {
  app.decorate("auth", auth);

  // NAO registre um content-type parser global aqui. O parser cru
  // ({ parseAs: "string" }) valia para TODAS as rotas, inclusive /api/v1/*,
  // e chegava uma string no validador Zod -> 400 "expected object, received
  // string". O handler abaixo ja aceita body como objeto (Fastify parseia o
  // JSON por padrao) e o reserializa para o Better-Auth. Ver JSON.stringify
  // no branch de body.

  // Catch-all do Better-Auth. Registrado DEPOIS do CORS (ver app.ts).
  //
  // Com o plugin de organizacao, este catch-all tambem serve:
  //   POST /api/auth/organization/create
  //   POST /api/auth/organization/set-active
  //   POST /api/auth/organization/invite-member
  //   POST /api/auth/organization/accept-invitation
  //   POST /api/auth/organization/remove-member
  //   POST /api/auth/organization/update-member-role
  //   GET  /api/auth/organization/list
  // E por isso que /api/v1 nao tem rota de organizacao — ja existe.
  app.route({
    method: ["GET", "POST"],
    url: "/api/auth/*",
    async handler(request, reply) {
      try {
        const url = new URL(request.url, env.BETTER_AUTH_URL);
        const req = new Request(url, {
          method: request.method,
          headers: fromNodeHeaders(request.headers),
          body:
            request.method === "GET" || request.body === undefined
              ? undefined
              : typeof request.body === "string"
                ? request.body
                : JSON.stringify(request.body),
        });

        const response = await auth.handler(req);

        reply.status(response.status);
        for (const [key, value] of response.headers.entries()) {
          reply.header(key, value);
        }
        reply.send(response.body ? await response.text() : null);
      } catch (error) {
        request.log.error({ err: error }, "falha no handler do better-auth");
        reply.status(500).send({ error: "AuthError", message: "Falha na autenticacao." });
      }
    },
  });
}, { name: "auth", dependencies: ["prisma", "cors"] });
