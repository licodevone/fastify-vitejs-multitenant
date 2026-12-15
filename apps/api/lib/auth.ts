import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { openAPI, organization } from "better-auth/plugins";
import { prisma } from "./prisma.js";
import { env } from "../env.js";

export const auth = betterAuth({
  database: prismaAdapter(prisma, { provider: "postgresql" }),

  secret: env.BETTER_AUTH_SECRET,
  baseURL: env.BETTER_AUTH_URL,
  trustedOrigins: [env.CORS_ORIGIN],

  emailAndPassword: {
    enabled: true,
    requireEmailVerification: false, // MVP: sem servidor de email
    minPasswordLength: 8,
  },

  session: {
    expiresIn: 60 * 60 * 24 * 7,
    updateAge: 60 * 60 * 24,
  },

  advanced: {
    // Cookies em localhost sao compartilhados entre portas.
    cookiePrefix: "vite-multitenant",
    defaultCookieAttributes: {
      sameSite: "lax",
      secure: env.NODE_ENV === "production",
      httpOnly: true,
    },
  },

  databaseHooks: {
    session: {
      create: {
        /**
         * Define a organizacao ativa no momento em que a sessao nasce.
         *
         * Sem isto, todo login gera uma sessao com activeOrganizationId null,
         * getTenantId() lanca 403 e o usuario cai numa tela de "escolha uma
         * organizacao" mesmo tendo uma so. Pega a primeira associacao dele.
         */
        before: async (session) => {
          const member = await prisma.member.findFirst({
            where: { userId: session.userId },
            orderBy: { createdAt: "asc" },
            select: { organizationId: true },
          });

          return {
            data: {
              ...session,
              activeOrganizationId: member?.organizationId ?? null,
            },
          };
        },
      },
    },
  },

  plugins: [
    /**
     * Multitenancy.
     *
     * Traz de graca, sob /api/auth/organization/*: criar org, listar,
     * definir org ativa, convidar, aceitar convite, remover membro, trocar
     * papel. Por isso /api/v1 nao tem rota de organizacao — nao precisa.
     *
     * Papeis embutidos: owner | admin | member.
     */
    organization({
      allowUserToCreateOrganization: true,
      organizationLimit: 5,
      membershipLimit: 100,
      creatorRole: "owner",
      invitationExpiresIn: 60 * 60 * 48, // 48h

      async sendInvitationEmail(data) {
        // MVP sem servidor de email: o link vai para o log.
        // Em producao, troque por um envio de verdade — convite que nao chega
        // e uma feature que nao existe.
        const url = `${env.CORS_ORIGIN}/accept-invitation/${data.id}`;
        console.log(`[convite] ${data.email} -> ${data.organization.name}: ${url}`);
      },
    }),

    openAPI({ disableDefaultReference: true }),
  ],
});

export type Session = typeof auth.$Infer.Session;
