import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { fromNodeHeaders } from "better-auth/node";
import { auth } from "../lib/auth.js";
import type { Session } from "../lib/auth.js";
import { HttpError, type Role } from "../lib/tenant.js";
import { meResponse, errorResponse } from "../schemas/index.js";

export const meRoutes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    "/me",
    {
      schema: {
        tags: ["auth"],
        summary: "Usuario, organizacao ativa e papel",
        description:
          "Protegida. `organization` vem null logo apos o sign-up, antes de o " +
          "usuario criar a primeira organizacao.",
        response: { 200: meResponse, 401: errorResponse },
      },
    },
    async (request) => {
      const session = (await auth.api.getSession({
        headers: fromNodeHeaders(request.headers),
      })) as Session | null;

      if (!session) {
        throw new HttpError("Autenticacao necessaria.", 401, "Unauthorized");
      }

      // Nao usa getTenantContext: esta rota precisa responder tambem para o
      // usuario recem-criado, que ainda nao tem organizacao. E a unica rota
      // do projeto que tolera tenant ausente.
      const memberships = await app.prisma.member.findMany({
        where: { userId: session.user.id },
        select: {
          role: true,
          organization: { select: { id: true, name: true, slug: true, logo: true } },
        },
        orderBy: { createdAt: "asc" },
      });

      const activeId = session.session.activeOrganizationId;
      const active = memberships.find((m) => m.organization.id === activeId) ?? null;

      return {
        user: {
          id: session.user.id,
          name: session.user.name,
          email: session.user.email,
          emailVerified: session.user.emailVerified,
          image: session.user.image ?? null,
          createdAt: new Date(session.user.createdAt).toISOString(),
        },
        organization: active
          ? {
              id: active.organization.id,
              name: active.organization.name,
              slug: active.organization.slug,
              logo: active.organization.logo ?? null,
            }
          : null,
        role: active ? (active.role as Role) : null,
        organizations: memberships.map((m) => ({
          id: m.organization.id,
          name: m.organization.name,
          slug: m.organization.slug,
          logo: m.organization.logo ?? null,
          role: m.role as Role,
        })),
      };
    },
  );
};
