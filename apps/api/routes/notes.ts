import { z } from "zod";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { getTenantContext, requirePermission, HttpError } from "../lib/tenant.js";
import {
  noteCreate,
  noteUpdate,
  noteParams,
  notePublic,
  noteList,
  errorResponse,
} from "../schemas/index.js";

/**
 * CANARIO.
 *
 * Nao e uma feature — e a prova de que o isolamento funciona, e o template
 * que voce copia para a primeira entidade de verdade.
 *
 * O padrao a copiar, em toda rota:
 *   1. const ctx = await getTenantContext(request)   <- tenant vem da SESSAO
 *   2. requirePermission(ctx, "...")
 *   3. TODO where inclui ctx.organizationId
 *
 * O passo 3 e o que importa. Repare no update e no delete: o where e
 * `{ id, organizationId }`, nunca so `{ id }`. Filtrar so por id significa
 * que qualquer usuario logado, de qualquer organizacao, edita o dado de
 * qualquer outra — basta adivinhar um id. Isto e um IDOR, e ele nao quebra
 * nada: o dado so vaza, em silencio.
 */
export const noteRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    "/notes",
    {
      schema: {
        tags: ["notes"],
        summary: "Lista as notas da organizacao ativa",
        response: { 200: noteList, 401: errorResponse, 403: errorResponse },
      },
    },
    async (request) => {
      const ctx = await getTenantContext(request);
      requirePermission(ctx, "note:read");

      const [data, total] = await Promise.all([
        app.prisma.note.findMany({
          where: { organizationId: ctx.organizationId },
          orderBy: { createdAt: "desc" },
          take: 100,
        }),
        app.prisma.note.count({
          where: { organizationId: ctx.organizationId },
        }),
      ]);

      return {
        data: data.map((n) => ({
          id: n.id,
          title: n.title,
          content: n.content,
          createdByUserId: n.createdByUserId,
          createdAt: n.createdAt.toISOString(),
          updatedAt: n.updatedAt.toISOString(),
        })),
        total,
      };
    },
  );

  app.post(
    "/notes",
    {
      schema: {
        tags: ["notes"],
        summary: "Cria uma nota na organizacao ativa",
        body: noteCreate,
        response: { 201: notePublic, 401: errorResponse, 403: errorResponse },
      },
    },
    async (request, reply) => {
      const ctx = await getTenantContext(request);
      requirePermission(ctx, "note:create");

      const note = await app.prisma.note.create({
        data: {
          ...request.body,
          // Da sessao. Nunca do body — repare que noteCreate nem aceita.
          organizationId: ctx.organizationId,
          createdByUserId: ctx.userId,
        },
      });

      reply.status(201);
      return {
        id: note.id,
        title: note.title,
        content: note.content,
        createdByUserId: note.createdByUserId,
        createdAt: note.createdAt.toISOString(),
        updatedAt: note.updatedAt.toISOString(),
      };
    },
  );

  app.patch(
    "/notes/:id",
    {
      schema: {
        tags: ["notes"],
        summary: "Atualiza uma nota da organizacao ativa",
        params: noteParams,
        body: noteUpdate,
        response: {
          200: notePublic,
          401: errorResponse,
          403: errorResponse,
          404: errorResponse,
        },
      },
    },
    async (request) => {
      const ctx = await getTenantContext(request);
      requirePermission(ctx, "note:update");

      // updateMany + where com tenant. `update` com where composto exigiria
      // um @@unique([id, organizationId]); updateMany aceita o filtro direto
      // e devolve a contagem, que e o que precisamos para o 404.
      const { count } = await app.prisma.note.updateMany({
        where: { id: request.params.id, organizationId: ctx.organizationId },
        data: request.body,
      });

      if (count === 0) {
        // 404, nao 403: revelar que o id existe em OUTRA organizacao ja e
        // vazamento de informacao. Para este usuario, o recurso nao existe.
        throw new HttpError("Nota nao encontrada.", 404, "NotFound");
      }

      const note = await app.prisma.note.findFirstOrThrow({
        where: { id: request.params.id, organizationId: ctx.organizationId },
      });

      return {
        id: note.id,
        title: note.title,
        content: note.content,
        createdByUserId: note.createdByUserId,
        createdAt: note.createdAt.toISOString(),
        updatedAt: note.updatedAt.toISOString(),
      };
    },
  );

  app.delete(
    "/notes/:id",
    {
      schema: {
        tags: ["notes"],
        summary: "Remove uma nota da organizacao ativa",
        params: noteParams,
        response: {
          204: z.null(),
          401: errorResponse,
          403: errorResponse,
          404: errorResponse,
        },
      },
    },
    async (request, reply) => {
      const ctx = await getTenantContext(request);
      requirePermission(ctx, "note:delete");

      const { count } = await app.prisma.note.deleteMany({
        where: { id: request.params.id, organizationId: ctx.organizationId },
      });

      if (count === 0) {
        throw new HttpError("Nota nao encontrada.", 404, "NotFound");
      }

      reply.status(204);
      return;
    },
  );
};
