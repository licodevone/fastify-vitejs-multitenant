import fp from "fastify-plugin";
import swagger from "@fastify/swagger";
import scalar from "@scalar/fastify-api-reference";
import { jsonSchemaTransform } from "fastify-type-provider-zod";
import type { FastifyInstance } from "fastify";
import { auth } from "../lib/auth.js";
import { env } from "../env.js";

export default fp(async (app: FastifyInstance) => {
  // Documentacao so fora de producao. Em producao, ou remova, ou ponha atras
  // de auth.
  if (env.NODE_ENV === "production") return;

  await app.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: {
        title: "projeto-multitenant API",
        description:
          "MVP. Rotas de negocio sob /api/v1. Autenticacao sob /api/auth/* " +
          "(documentada na aba Auth, gerada pelo Better-Auth).",
        version: "1.0.0",
      },
      servers: [{ url: `http://localhost:${env.BACKEND_PORT}` }],
      tags: [
        { name: "health", description: "Saude do servico" },
        { name: "auth", description: "Sessao, usuario e organizacao ativa" },
        { name: "notes", description: "Canario — prova do isolamento por tenant" },
      ],
    },
    // Traduz os schemas Zod das rotas em JSON Schema para o OpenAPI.
    // Sem isto o Zod valida mas nao documenta, e voce escreve o schema 2x.
    transform: jsonSchemaTransform,
  });

  // O @fastify/swagger v9 so decora app.swagger(); nao serve a rota HTTP.
  // Sem esta linha, /openapi.json da 404 — e o Scalar (source "API") e o
  // script gen:api-types apontam justamente para ela.
  app.get("/openapi.json", { schema: { hide: true } }, async () => app.swagger());

  // Spec das rotas /api/auth/*, gerada pelo Better-Auth.
  // Requer o plugin openAPI() em lib/auth.ts — sem ele, generateOpenAPISchema
  // nem existe no tipo.
  app.get("/openapi-auth.json", { schema: { hide: true } }, async () => {
    return auth.api.generateOpenAPISchema();
  });

  await app.register(scalar, {
    routePrefix: "/docs",
    configuration: {
      // Duas sources: um /docs so, duas abas.
      sources: [
        { url: "/openapi.json", title: "API", default: true },
        { url: "/openapi-auth.json", title: "Auth" },
      ],
    },
  });
}, { name: "swagger", dependencies: ["auth"] });
