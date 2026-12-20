import { actOnOpeningStockBatch, createOpeningStockBatch, listOpeningStockBatches, previewOpeningStock } from '../opening-stock/index.mjs';
import { actOnOpeningBalance, createOpeningBalance, listOpeningBalances } from '../accounting-opening/index.mjs';
import { applyPayrollAction, createPayrollCategory, createPayrollInput, getPayrollInput, listPayrollAssignments, listPayrollCategories, listPayrollInputs, previewPayrollMonth } from '../payroll/index.mjs';
import { compareMaterialPolicy, listMaterialPolicies, saveMaterialPolicy } from '../planning/policies.mjs';
import { createTransportFiscalPreview, getTransportFiscalPreview, listTransportFiscalPreviews, listTransportFiscalSources, reviewTransportFiscalPreview } from '../transport-fiscal/index.mjs';
import { idempotentMutation } from './store.mjs';

export function registerMigrationPilotRoutes(app, pool, { requireActor, bodyObject, idempotencyKey }) {
  function mutate(request, actor, intent, execute) {
    return idempotentMutation(pool, actor, idempotencyKey(request), intent, execute);
  }

  app.get('/api/accounting/opening-balances', async request => ({
    batches: await listOpeningBalances(pool, requireActor(request)),
  }));
  app.post('/api/accounting/opening-balances', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const batch = await mutate(request, actor, { module: 'accounting-opening', action: 'create', payload },
      client => createOpeningBalance(client, actor, payload));
    return reply.code(201).send({ batch });
  });
  app.post('/api/accounting/opening-balances/:id/actions/:action', async request => {
    const actor = requireActor(request);
    const { id, action } = request.params;
    const payload = bodyObject(request);
    const batch = await mutate(request, actor, { module: 'accounting-opening', id, action, payload },
      client => actOnOpeningBalance(client, actor, id, action, payload));
    return { batch };
  });

  app.get('/api/planning/policies', async request => {
    const { sku, prefix, cursor, limit } = request.query;
    return listMaterialPolicies(pool, requireActor(request), { sku, prefix, cursor, limit });
  });
  app.get('/api/planning/policies/compare', async request => {
    const { sku, from, to } = request.query;
    return compareMaterialPolicy(pool, requireActor(request), { sku, from, to });
  });
  app.post('/api/planning/policies', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const policy = await mutate(request, actor, { module: 'planning-policy', payload },
      client => saveMaterialPolicy(client, actor, payload));
    return reply.code(201).send({ policy });
  });

  app.get('/api/stock/opening-batches', async request => ({ batches: await listOpeningStockBatches(pool, requireActor(request)) }));
  app.post('/api/stock/opening-batches/preview', async request => ({
    preview: await previewOpeningStock(pool, requireActor(request), bodyObject(request)),
  }));
  app.post('/api/stock/opening-batches', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const batch = await mutate(request, actor, { module: 'opening-stock', action: 'create', payload },
      client => createOpeningStockBatch(client, actor, payload));
    return reply.code(201).send({ batch });
  });
  app.post('/api/stock/opening-batches/:id/actions/:action', async request => {
    const actor = requireActor(request);
    const { id, action } = request.params;
    const { reason } = bodyObject(request);
    const batch = await mutate(request, actor, { module: 'opening-stock', id, action, reason },
      client => actOnOpeningStockBatch(client, actor, id, action, { reason }));
    return { batch };
  });

  app.get('/api/payroll/categories', async request => listPayrollCategories(pool, requireActor(request, { payroll: true })));
  app.get('/api/payroll/assignments', async request => listPayrollAssignments(pool, requireActor(request, { payroll: true }), { period: request.query.period, cursor: request.query.cursor }));
  app.get('/api/payroll/inputs', async request => listPayrollInputs(pool, requireActor(request, { payroll: true }), { period: request.query.period, cursor: request.query.cursor }));
  app.get('/api/payroll/inputs/:id', async request => ({ input: await getPayrollInput(pool, requireActor(request, { payroll: true }), request.params.id) }));
  app.get('/api/payroll/preview', async request => ({ preview: await previewPayrollMonth(pool, requireActor(request, { payroll: true }), { period: request.query.period }) }));
  for (const [segment, key, create] of [['categories', 'category', createPayrollCategory], ['inputs', 'input', createPayrollInput]]) {
    app.post(`/api/payroll/${segment}`, async (request, reply) => {
      const actor = requireActor(request, { payroll: true });
      const payload = bodyObject(request);
      const record = await mutate(request, actor, { module: 'payroll', segment, payload }, client => create(client, actor, payload));
      return reply.code(201).send({ [key]: record });
    });
  }
  app.post('/api/payroll/inputs/:id/actions/:action', async request => {
    const actor = requireActor(request, { payroll: true });
    const { id, action } = request.params;
    const payload = bodyObject(request);
    const input = await mutate(request, actor, { module: 'payroll', id, action, payload }, client => applyPayrollAction(client, actor, id, action, payload));
    return { input };
  });

  app.get('/api/fiscal/transport/sources', async request => ({ sources: await listTransportFiscalSources(pool, requireActor(request)) }));
  app.get('/api/fiscal/transport/previews', async request => ({
    previews: await listTransportFiscalPreviews(pool, requireActor(request), { transportId: request.query.transportId }),
  }));
  app.get('/api/fiscal/transport/previews/:id', async request => ({ preview: await getTransportFiscalPreview(pool, requireActor(request), request.params.id) }));
  app.post('/api/fiscal/transport/previews', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const preview = await mutate(request, actor, { module: 'transport-fiscal', action: 'create', payload },
      client => createTransportFiscalPreview(client, actor, payload));
    return reply.code(201).send({ preview });
  });
  app.post('/api/fiscal/transport/previews/:id/review', async request => {
    const actor = requireActor(request);
    const { id } = request.params;
    const { decision, reason } = bodyObject(request);
    const preview = await mutate(request, actor, { module: 'transport-fiscal', id, decision, reason },
      client => reviewTransportFiscalPreview(client, actor, id, { decision, reason }));
    return { preview };
  });
}
