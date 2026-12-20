import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import Fastify from 'fastify';
import { parseNfePreview } from './fiscal/nfe.mjs';
import { CAPABILITIES, LocalizationRegistry, syntheticRules, isValidBrazilianCnpj } from './localization/index.mjs';
import { fail } from './platform/errors.mjs';
import { personas } from './platform/organization.mjs';
import { createPurchaseStore } from './platform/store.mjs';
import { listStock } from './platform/stock.mjs';
import { createSalesStore } from './platform/sales-store.mjs';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const keyPattern = /^[a-zA-Z0-9._:-]{1,128}$/;
const sessionAge = 8 * 60 * 60 * 1000;
const personaById = new Map(personas.map(persona => [persona.id, persona]));
const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
};
const actions = new Set(['submit', 'approve', 'reject', 'amend', 'receive', 'invoice', 'resolve', 'pay', 'reconcile', 'reverse', 'cancel']);
const salesActions = new Set(['confirm', 'allocate', 'ship', 'invoice', 'collect', 'return', 'refund', 'release', 'cancel']);

function bodyObject(request) {
  const value = request.body ?? {};
  if (value === null || Array.isArray(value) || typeof value !== 'object') fail(400, 'Envie um objeto JSON.', 'INVALID_BODY');
  return value;
}

function purchaseId(request) {
  const id = request.params.id;
  if (!uuid.test(id)) fail(404, 'Compra não encontrada.', 'PURCHASE_NOT_FOUND');
  return id;
}

function idempotencyKey(request) {
  const key = request.headers['idempotency-key'];
  if (typeof key !== 'string' || !keyPattern.test(key)) fail(400, 'Informe uma chave de idempotência válida.', 'INVALID_IDEMPOTENCY_KEY');
  return key;
}

export function buildApp({ pool, logger = false }) {
  const app = Fastify({ logger, bodyLimit: 65_536, requestTimeout: 15_000 });
  const purchases = createPurchaseStore(pool);
  const sales = createSalesStore(pool);
  const sessions = new Map();
  const localization = new LocalizationRegistry({ rules: syntheticRules });

  function readSession(request) {
    const token = /(?:^|;\s*)erp_demo=([0-9a-f-]+)/.exec(request.headers.cookie ?? '')?.[1];
    const session = sessions.get(token);
    if (session?.expires > Date.now()) return { token, actor: session.actor };
    sessions.delete(token);
    return {};
  }

  function requireActor(request) {
    const { actor } = readSession(request);
    if (!actor) fail(401, 'Inicie a sessão de demonstração.', 'SESSION_REQUIRED');
    return actor;
  }

  function createSession(request, reply, actor) {
    sessions.delete(readSession(request).token);
    const now = Date.now();
    for (const [token, session] of sessions) if (session.expires <= now) sessions.delete(token);
    if (sessions.size >= 1000) fail(503, 'Limite de sessões atingido.', 'SESSION_LIMIT');
    const token = randomUUID();
    sessions.set(token, { actor, expires: now + sessionAge });
    reply.header('Set-Cookie', `erp_demo=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${sessionAge / 1000}`);
    return actor;
  }

  app.addHook('onRequest', async (request, reply) => {
    reply.headers({
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    if (request.headers['sec-fetch-site'] === 'cross-site') fail(403, 'Acesso entre sites bloqueado.', 'ORIGIN_DENIED');
    const origin = request.headers.origin;
    if (request.method === 'POST' && origin && origin !== `http://${request.headers.host}`) {
      fail(403, 'Origem não autorizada.', 'ORIGIN_DENIED');
    }
  });

  app.setErrorHandler((error, request, reply) => {
    const status = Number.isInteger(error.statusCode) && error.statusCode >= 400 ? error.statusCode : 500;
    if (status >= 500) request.log.error({ err: error }, 'Falha interna no ERP');
    reply.code(status).send(status >= 500 ? { error: 'Não foi possível concluir a operação.' } : { error: error.message, code: error.code });
  });

  for (const [pathname, [filename, contentType]] of Object.entries(assets)) {
    app.get(pathname, async (_request, reply) => reply.type(contentType).send(await readFile(new URL(`../web/${filename}`, import.meta.url))));
  }

  app.get('/api/health', async () => {
    await pool.query('SELECT 1');
    return { status: 'ok', mode: 'demo' };
  });

  function sessionPayload(actor) { return { actor, personas, demo: true }; }

  app.get('/api/session', async (request, reply) => sessionPayload(readSession(request).actor ?? createSession(request, reply, personas[0])));

  app.post('/api/session', async (request, reply) => {
    const actor = personaById.get(bodyObject(request).personaId);
    if (!actor) fail(404, 'Perfil de demonstração não encontrado.', 'PERSONA_NOT_FOUND');
    return sessionPayload(createSession(request, reply, actor));
  });

  app.get('/api/purchases', async request => ({ purchases: await purchases.list(requireActor(request)) }));

  app.get('/api/stock', async request => ({ positions: await listStock(pool, requireActor(request)) }));

  app.get('/api/sales', async request => ({ orders: await sales.list(requireActor(request)) }));
  app.get('/api/sales/:id', async request => ({ order: await sales.get(requireActor(request), purchaseId(request)) }));
  app.post('/api/sales', async (request, reply) => {
    const order = await sales.mutate({ actor: requireActor(request), action: 'create', payload: bodyObject(request), key: idempotencyKey(request) });
    return reply.code(201).send({ order });
  });
  app.post('/api/sales/:id/actions/:action', async request => {
    const actor = requireActor(request);
    const { action } = request.params;
    if (!salesActions.has(action)) fail(404, 'Ação de venda não encontrada.', 'ACTION_NOT_FOUND');
    return { order: await sales.mutate({ actor, id: purchaseId(request), action, payload: bodyObject(request), key: idempotencyKey(request) }) };
  });

  app.post('/api/fiscal/nfe/preview', { bodyLimit: 1024 * 1024 }, async request => {
    const actor = requireActor(request);
    if (!['accounts', 'controller'].includes(actor.role)) fail(403, 'Perfil sem acesso à prévia fiscal.', 'FISCAL_ACCESS_DENIED');
    return { preview: parseNfePreview(bodyObject(request).xml) };
  });

  app.get('/api/purchases/:id', async request => ({ purchase: await purchases.get(requireActor(request), purchaseId(request)) }));

  app.post('/api/purchases', async (request, reply) => {
    const actor = requireActor(request);
    const purchase = await purchases.mutate({ actor, action: 'create', payload: bodyObject(request), key: idempotencyKey(request) });
    return reply.code(201).send({ purchase });
  });

  app.post('/api/purchases/:id/actions/:action', async request => {
    const actor = requireActor(request);
    const { action } = request.params;
    if (!actions.has(action)) fail(404, 'Ação não encontrada.', 'ACTION_NOT_FOUND');
    const purchase = await purchases.mutate({ actor, id: purchaseId(request), action, payload: bodyObject(request), key: idempotencyKey(request) });
    return { purchase };
  });

  app.get('/api/localization', async request => {
    requireActor(request);
    return { capabilities: CAPABILITIES, brazil: { cnpjValidation: true, fiscalIssuance: false, taxCalculation: false }, mode: 'demo' };
  });

  app.post('/api/localization/cnpj/validate', async request => {
    requireActor(request);
    return { valid: isValidBrazilianCnpj(bodyObject(request).cnpj) };
  });

  app.post('/api/localization/simulations', async (request, reply) => {
    const actor = requireActor(request);
    const { country, baseMinor } = bodyObject(request);
    if (typeof country !== 'string' || !/^[A-Z]{2}$/.test(country) || !Number.isSafeInteger(baseMinor) || baseMinor < 0) {
      fail(400, 'Informe o país e um valor em unidades monetárias mínimas.', 'INVALID_SIMULATION');
    }
    try {
      return await localization.execute({ country, jurisdictions: [country], operation: 'domesticGoodsPurchase',
        regime: 'standard', capability: 'taxDetermination', taxDate: new Date().toISOString().slice(0, 10),
        environment: 'sandbox', entityId: actor.companyId }, { baseMinor });
    } catch (error) {
      if (error.name !== 'LocalizationError') throw error;
      return reply.code(422).send({ error: error.message, code: error.code });
    }
  });

  return app;
}
