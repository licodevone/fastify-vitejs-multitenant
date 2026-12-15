import type { FastifyRequest } from "fastify";
import { fromNodeHeaders } from "better-auth/node";
import { auth } from "./auth.js";
import type { Session } from "./auth.js";

export type Role = "owner" | "admin" | "member";

export class HttpError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    name: string,
  ) {
    super(message);
    this.name = name;
  }
}

export interface TenantContext {
  session: Session;
  userId: string;
  /** Organizacao ativa. Sempre da sessao. */
  organizationId: string;
  role: Role;
}

/**
 * Resolve o contexto do tenant a partir da SESSAO.
 *
 * ============================ A regra do projeto ===========================
 * `organizationId` sai daqui. Sempre. Nunca de request.params, nunca de
 * request.body, nunca de um header.
 *
 * Um `where: { id: params.id }` sem organizationId, ou um
 * `where: { organizationId: params.orgId }`, e vazamento entre clientes: o
 * usuario passa o id da org alheia e le o dado dela. E a falha mais cara que
 * este modelo permite, e ela e silenciosa — nada quebra, o dado so vaza.
 * ===========================================================================
 */
export async function getTenantContext(request: FastifyRequest): Promise<TenantContext> {
  const session = (await auth.api.getSession({
    headers: fromNodeHeaders(request.headers),
  })) as Session | null;

  if (!session) {
    throw new HttpError("Autenticacao necessaria.", 401, "Unauthorized");
  }

  const organizationId = session.session.activeOrganizationId;

  if (!organizationId) {
    throw new HttpError(
      "Nenhuma organizacao ativa. Crie uma ou selecione uma antes de continuar.",
      403,
      "NoActiveOrganization",
    );
  }

  // Confere a associacao no banco a cada request. A sessao diz qual org o
  // usuario escolheu; so o banco diz se ele ainda pode. Sessao vive 7 dias —
  // tempo de sobra para alguem ser removido da org e continuar com um cookie
  // valido apontando para ela.
  const member = await request.server.prisma.member.findUnique({
    where: {
      organizationId_userId: { organizationId, userId: session.user.id },
    },
    select: { role: true },
  });

  if (!member) {
    throw new HttpError(
      "Voce nao e membro desta organizacao.",
      403,
      "NotAMember",
    );
  }

  return {
    session,
    userId: session.user.id,
    organizationId,
    role: member.role as Role,
  };
}

/** Atalho quando so o tenant importa. */
export async function getTenantId(request: FastifyRequest): Promise<string> {
  const { organizationId } = await getTenantContext(request);
  return organizationId;
}

// ===========================================================================
// Permissoes
//
// Matriz explicita, escrita a mao de proposito.
//
// O Better-Auth tem um sistema de access control completo (createAccessControl
// + statements) que voce provavelmente vai querer quando a matriz crescer.
// Para um MVP, um objeto legivel que cabe na tela vale mais: da para testar,
// da para revisar num diff, e nao ha API de terceiro entre voce e a regra.
// ===========================================================================

export type Permission =
  | "note:create"
  | "note:read"
  | "note:update"
  | "note:delete"
  | "org:invite"
  | "org:manage";

const MATRIX: Record<Role, readonly Permission[]> = {
  owner: ["note:create", "note:read", "note:update", "note:delete", "org:invite", "org:manage"],
  admin: ["note:create", "note:read", "note:update", "note:delete", "org:invite"],
  member: ["note:read", "note:create"],
} as const;

export function can(role: Role, permission: Permission): boolean {
  return MATRIX[role].includes(permission);
}

export function requirePermission(ctx: TenantContext, permission: Permission): void {
  if (!can(ctx.role, permission)) {
    throw new HttpError(
      `Seu papel (${ctx.role}) nao permite ${permission}.`,
      403,
      "Forbidden",
    );
  }
}
