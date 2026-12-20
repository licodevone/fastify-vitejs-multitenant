import { importBankStatement, listBankStatementEntries } from '../bank/index.mjs';
import { convertFx, createFxQuote, listFxQuotes, reviewFxQuote } from '../fx/index.mjs';
import { actOnRegulatoryChange, createRegulatoryChange, getRegulatoryChange, listRegulatoryChanges } from '../regulatory/index.mjs';
import { idempotentMutation } from './store.mjs';

export function registerReviewRoutes(app, pool, { requireActor, bodyObject, idempotencyKey }) {
  function mutate(request, actor, intent, execute) {
    return idempotentMutation(pool, actor, idempotencyKey(request), intent, execute);
  }

  app.get('/api/bank/statements', async request => ({
    entries: await listBankStatementEntries(pool, requireActor(request), { accountCode: request.query.accountCode }),
  }));
  app.post('/api/bank/statements', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const imported = await mutate(request, actor, { module: 'bank', payload }, client => importBankStatement(client, actor, payload));
    return reply.code(201).send({ imported });
  });

  app.get('/api/fx/quotes', async request => {
    const { baseCurrency, quoteCurrency, rateDate, source, cursor } = request.query;
    return listFxQuotes(pool, requireActor(request), { baseCurrency, quoteCurrency, rateDate, source, cursor });
  });
  app.post('/api/fx/quotes', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const quote = await mutate(request, actor, { module: 'fx', action: 'create', payload }, client => createFxQuote(client, actor, payload));
    return reply.code(201).send({ quote });
  });
  app.post('/api/fx/quotes/:id/review', async request => {
    const actor = requireActor(request);
    const { id } = request.params;
    const { decision, reason } = bodyObject(request);
    const quote = await mutate(request, actor, { module: 'fx', id, decision, reason }, client => reviewFxQuote(client, actor, id, { decision, reason }));
    return { quote };
  });
  app.post('/api/fx/conversions', async request => ({ conversion: await convertFx(pool, requireActor(request), bodyObject(request)) }));

  app.get('/api/regulatory/changes', async request => ({ changes: await listRegulatoryChanges(pool, requireActor(request)) }));
  app.get('/api/regulatory/changes/:id', async request => ({ change: await getRegulatoryChange(pool, requireActor(request), request.params.id) }));
  app.post('/api/regulatory/changes', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const change = await mutate(request, actor, { module: 'regulatory', action: 'create', payload },
      client => createRegulatoryChange(client, actor, payload));
    return reply.code(201).send({ change });
  });
  app.post('/api/regulatory/changes/:id/actions/:action', async request => {
    const actor = requireActor(request);
    const { id, action } = request.params;
    const payload = bodyObject(request);
    const change = await mutate(request, actor, { module: 'regulatory', id, action, payload },
      client => actOnRegulatoryChange(client, actor, id, action, payload));
    return { change };
  });
}
