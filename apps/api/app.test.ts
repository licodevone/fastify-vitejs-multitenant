import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.js";
import { prisma } from "./lib/prisma.js";

let app: FastifyInstance;

/** Cria um usuario, uma organizacao, e devolve o cookie de sessao dele. */
async function newTenant(label: string) {
  const email = `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@teste.local`;

  const signUp = await app.inject({
    method: "POST",
    url: "/api/auth/sign-up/email",
    payload: { name: `Usuario ${label}`, email, password: "senha-de-teste-123" },
  });
  expect(signUp.statusCode, `sign-up de ${label}: ${signUp.body}`).toBeLessThan(300);

  const cookie = signUp.headers["set-cookie"];
  const cookies = Array.isArray(cookie) ? cookie.join("; ") : String(cookie ?? "");
  expect(cookies, "sign-up deveria emitir cookie de sessao").toBeTruthy();

  const createOrg = await app.inject({
    method: "POST",
    url: "/api/auth/organization/create",
    headers: { cookie: cookies },
    payload: { name: `Org ${label}`, slug: `org-${label}-${Date.now()}` },
  });
  expect(createOrg.statusCode, `create org de ${label}: ${createOrg.body}`).toBeLessThan(300);

  const orgId = createOrg.json().id as string;

  // Sessao nasceu antes da org existir: activeOrganizationId veio null.
  await app.inject({
    method: "POST",
    url: "/api/auth/organization/set-active",
    headers: { cookie: cookies },
    payload: { organizationId: orgId },
  });

  return { email, cookies, orgId };
}

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
}, 30_000);

afterAll(async () => {
  await app.close();
});

describe("GET /api/v1/health", () => {
  it("responde 200 com o status do banco", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("ok");
    expect(res.json().db).toBe("up");
  });
});

describe("rotas protegidas sem sessao", () => {
  it("GET /api/v1/me responde 401", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/me" });
    expect(res.statusCode).toBe(401);
  });

  it("GET /api/v1/notes responde 401", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/notes" });
    expect(res.statusCode).toBe(401);
  });
});

// =========================================================================
// O teste que justifica o projeto inteiro.
//
// Se este arquivo so pudesse ter um bloco, seria este. Multitenancy que nao
// tem teste de isolamento nao e multitenancy — e uma esperanca.
// =========================================================================
describe("isolamento entre tenants", () => {
  let orgA: Awaited<ReturnType<typeof newTenant>>;
  let orgB: Awaited<ReturnType<typeof newTenant>>;
  let notaDeA: string;

  beforeAll(async () => {
    orgA = await newTenant("alfa");
    orgB = await newTenant("beta");

    const criada = await app.inject({
      method: "POST",
      url: "/api/v1/notes",
      headers: { cookie: orgA.cookies },
      payload: { title: "Segredo da Alfa", content: "nao pode vazar" },
    });
    expect(criada.statusCode).toBe(201);
    notaDeA = criada.json().id;
  }, 30_000);

  it("B nao ve a nota de A na listagem", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/notes",
      headers: { cookie: orgB.cookies },
    });
    expect(res.statusCode).toBe(200);
    const ids = res.json().data.map((n: { id: string }) => n.id);
    expect(ids).not.toContain(notaDeA);
    expect(res.json().total).toBe(0);
  });

  it("B nao edita a nota de A, mesmo sabendo o id (IDOR)", async () => {
    const res = await app.inject({
      method: "PATCH",
      url: `/api/v1/notes/${notaDeA}`,
      headers: { cookie: orgB.cookies },
      payload: { title: "invadido" },
    });
    // 404, nao 403: dizer "existe mas voce nao pode" ja vaza a existencia.
    expect(res.statusCode).toBe(404);

    const intacta = await prisma.note.findUniqueOrThrow({ where: { id: notaDeA } });
    expect(intacta.title).toBe("Segredo da Alfa");
  });

  it("B nao apaga a nota de A", async () => {
    const res = await app.inject({
      method: "DELETE",
      url: `/api/v1/notes/${notaDeA}`,
      headers: { cookie: orgB.cookies },
    });
    expect(res.statusCode).toBe(404);
    expect(await prisma.note.count({ where: { id: notaDeA } })).toBe(1);
  });

  it("A continua vendo a propria nota", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/notes",
      headers: { cookie: orgA.cookies },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.map((n: { id: string }) => n.id)).toContain(notaDeA);
  });

  it("/me devolve a organizacao ativa e o papel de criador", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { cookie: orgA.cookies },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().organization.id).toBe(orgA.orgId);
    expect(res.json().role).toBe("owner");
  });
});

describe("OpenAPI", () => {
  it("documenta as rotas de negocio", async () => {
    const res = await app.inject({ method: "GET", url: "/openapi.json" });
    expect(res.statusCode).toBe(200);
    const spec = res.json();
    expect(spec.paths["/api/v1/health"]).toBeDefined();
    expect(spec.paths["/api/v1/me"]).toBeDefined();
    expect(spec.paths["/api/v1/notes"]).toBeDefined();
  });

  it("nao aceita organizationId vindo do cliente", async () => {
    const spec = (await app.inject({ method: "GET", url: "/openapi.json" })).json();
    const body = JSON.stringify(spec.paths["/api/v1/notes"].post.requestBody);
    // Se organizationId aparecer no contrato de request, alguem quebrou a regra.
    expect(body).not.toContain("organizationId");
  });
});
