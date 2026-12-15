import { z } from "zod";

// Fonte unica de verdade dos contratos.
// Valida em runtime (Fastify) E gera o OpenAPI, via fastify-type-provider-zod.

export const healthResponse = z.object({
  status: z.literal("ok"),
  uptime: z.number().describe("Segundos desde o boot"),
  db: z.enum(["up", "down"]),
  timestamp: z.iso.datetime(),
});
export type HealthResponse = z.infer<typeof healthResponse>;

export const roleSchema = z.enum(["owner", "admin", "member"]);
export type Role = z.infer<typeof roleSchema>;

export const userPublic = z.object({
  id: z.string(),
  name: z.string(),
  email: z.email(),
  emailVerified: z.boolean(),
  image: z.string().nullable(),
  createdAt: z.iso.datetime(),
});

export const organizationPublic = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  logo: z.string().nullable(),
});

export const meResponse = z.object({
  user: userPublic,
  /** null quando o usuario ainda nao tem organizacao (pos sign-up). */
  organization: organizationPublic.nullable(),
  role: roleSchema.nullable(),
  organizations: z.array(organizationPublic.extend({ role: roleSchema })),
});
export type MeResponse = z.infer<typeof meResponse>;

// --- Canario -------------------------------------------------------------
// Note o que NAO existe aqui: organizationId. Ele nunca entra pelo contrato,
// porque nunca vem do cliente — sai da sessao. Se voce se pegar adicionando
// organizationId a um schema de request, pare.

export const noteCreate = z.object({
  title: z.string().min(1, "Titulo e obrigatorio").max(200),
  content: z.string().max(10_000).default(""),
});
export type NoteCreate = z.infer<typeof noteCreate>;

export const noteUpdate = noteCreate.partial();

export const noteParams = z.object({
  id: z.string().min(1),
});

export const notePublic = z.object({
  id: z.string(),
  title: z.string(),
  content: z.string(),
  createdByUserId: z.string(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type NotePublic = z.infer<typeof notePublic>;

export const noteList = z.object({
  data: z.array(notePublic),
  total: z.number(),
});

export const errorResponse = z.object({
  error: z.string(),
  message: z.string(),
  issues: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
});
export type ErrorResponse = z.infer<typeof errorResponse>;
