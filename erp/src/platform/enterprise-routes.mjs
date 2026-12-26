import { createControlCheck, exportControlCheckDossier, exportControlCheckQueue, listControlCheckQueue, listControlChecks, reviewControlCheck } from '../governance/control-effectiveness.mjs';
import { createControlTestSchedule, exportControlTestScheduleDossier, exportControlTestSchedules, exportOverdueControlTestSchedules, listControlTestSchedules, listOverdueControlTestSchedules,
  reviewControlTestSchedule } from '../governance/control-test-schedules.mjs';
import { createControlTestRecurrence, exportControlTestRecurrences, generateBranchRecurringControlTests, generateRecurringControlTest, generateRecurringControlTestBatch,
  listControlTestRecurrences, previewBranchRecurringControlTests, previewRecurringControlTestBatch,
  reviewControlTestRecurrence } from '../governance/control-test-recurrences.mjs';
import { applyRiskAction, createRisk, exportRisk, exportRisks, getRisk, listRisks } from '../governance/index.mjs';
import { changeHrAssignment, compareHrStaffing, createHrCollaborator, createHrPosition, createHrTeam, exportHrCollaborator, exportHrPositions, exportHrStaffingSummary,
  getHrStaffingSummary, listHrPositions, listHrRegistry, listHrStaffingHistory, listHrStaffingMovements } from '../hr/index.mjs';
import { actOnTransportRecord, createTransportRecord, exportTransportRecordRegistry, getTransportRecord, listEligibleShipments,
  listTransportCarriers, listTransportRecords } from '../transport/index.mjs';
import { exportCarrierPerformance, getCarrierPerformance, getCarrierPerformanceDispatches } from '../transport/carrier-performance.mjs';
import { exportTransportLoadDeadlines, getTransportLoadDeadlineEvidence, listTransportLoadDeadlines } from '../transport/load-deadlines.mjs';
import { idempotentMutation, transaction } from './store.mjs';

export function registerEnterpriseRoutes(app, pool, { requireActor, bodyObject, idempotencyKey }) {
  function mutate(request, actor, intent, execute) {
    return idempotentMutation(pool, actor, idempotencyKey(request), intent, execute);
  }

  app.get('/api/hr/registry', async request => listHrRegistry(pool, requireActor(request), request.query));
  app.get('/api/hr/collaborators/:id/export', async (request, reply) => {
    const report = await exportHrCollaborator(pool, requireActor(request), request.params.id);
    return reply.header('Content-Disposition', 'attachment; filename="dossie-atribuicoes-rh.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/hr/positions', async request => listHrPositions(pool, requireActor(request), { teamId: request.query.teamId }));
  app.get('/api/hr/positions/export', async (request, reply) => {
    const report = await exportHrPositions(pool, requireActor(request), { teamId: request.query.teamId });
    return reply.header('Content-Disposition', 'attachment; filename="posicoes-rh.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/hr/staffing-summary', async request => getHrStaffingSummary(pool, requireActor(request), request.query));
  app.get('/api/hr/staffing-summary/export', async (request, reply) => {
    const report = await exportHrStaffingSummary(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="atribuicoes-por-equipe.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/hr/staffing-movements', async (request, reply) => {
    const report = await listHrStaffingMovements(pool, requireActor(request), request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="movimentacoes-lotacao.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/hr/staffing-history', async (request, reply) => {
    const report = await listHrStaffingHistory(pool, requireActor(request), request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="historico-lotacao.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/hr/staffing-comparison', async (request, reply) => {
    const report = await compareHrStaffing(pool, requireActor(request), request.query);
    if (request.query.download === '1') reply.header('Content-Disposition', 'attachment; filename="comparacao-lotacao-equipes.json"');
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  for (const [segment, field, create] of [
    ['teams', 'team', createHrTeam], ['positions', 'position', createHrPosition], ['collaborators', 'collaborator', createHrCollaborator],
  ]) {
    app.post(`/api/hr/${segment}`, async (request, reply) => {
      const actor = requireActor(request);
      const payload = bodyObject(request);
      const record = await mutate(request, actor, { module: 'hr', segment, payload }, client => create(client, actor, payload));
      return reply.code(201).send({ [field]: record });
    });
  }
  app.post('/api/hr/collaborators/:id/actions/:action', async request => {
    const actor = requireActor(request);
    const { id, action } = request.params;
    const payload = bodyObject(request);
    const collaborator = await mutate(request, actor, { module: 'hr', id, action, payload },
      client => changeHrAssignment(client, actor, id, action, payload));
    return { collaborator };
  });

  app.get('/api/transport/eligible-shipments', async request => ({ shipments: await listEligibleShipments(pool, requireActor(request)) }));
  app.get('/api/transport/carriers', async request => ({
    carriers: await listTransportCarriers(pool, requireActor(request), { search: request.query.search }),
  }));
  app.get('/api/transport/records', async request => ({
    records: await listTransportRecords(pool, requireActor(request), { status: request.query.status }),
  }));
  app.get('/api/transport/records/export', async (request, reply) => {
    const report = await exportTransportRecordRegistry(pool, requireActor(request), { status: request.query.status });
    return reply.header('Content-Disposition', 'attachment; filename="registros-transporte.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/transport/carrier-performance', async request => getCarrierPerformance(pool, requireActor(request), request.query));
  app.get('/api/transport/carrier-performance/export', async (request, reply) => {
    const report = await exportCarrierPerformance(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="desempenho-transportadoras.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  const carrierDispatchPath = '/api/transport/carrier-performance/:carrierId/dispatches';
  app.get(carrierDispatchPath, async (request, reply) => {
    const report = await getCarrierPerformanceDispatches(pool, requireActor(request), request.params.carrierId, request.query);
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get(`${carrierDispatchPath}/export`, async (request, reply) => {
    const report = await getCarrierPerformanceDispatches(pool, requireActor(request), request.params.carrierId, request.query);
    return reply.header('Content-Disposition', 'attachment; filename="despachos-transportadora.json"')
      .header('Cache-Control', 'private, no-store').send({ schemaVersion: 1, ...report });
  });
  app.get('/api/transport/load-deadlines', async request => listTransportLoadDeadlines(pool, requireActor(request), request.query));
  app.get('/api/transport/load-deadlines/export', async (request, reply) => {
    const report = await exportTransportLoadDeadlines(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="fila-prazos-cargas.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/transport/load-deadlines/:id', async (request, reply) => {
    const report = await getTransportLoadDeadlineEvidence(pool, requireActor(request), request.params.id, request.query);
    if (request.query.download === '1') {
      reply.header('Content-Disposition', 'attachment; filename="prazos-embarques-carga.json"');
    }
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/transport/records/:id', async request => ({ record: await getTransportRecord(pool, requireActor(request), request.params.id) }));
  app.post('/api/transport/records', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const record = await mutate(request, actor, { module: 'transport', action: 'create', payload },
      client => createTransportRecord(client, actor, payload));
    return reply.code(201).send({ record });
  });
  app.post('/api/transport/records/:id/actions/:action', async request => {
    const actor = requireActor(request);
    const { id, action } = request.params;
    const payload = bodyObject(request);
    const record = await mutate(request, actor, { module: 'transport', id, action, payload },
      client => actOnTransportRecord(client, actor, id, action, payload));
    return { record };
  });

  app.get('/api/governance/risks', async request => listRisks(pool, requireActor(request), request.query));
  app.get('/api/governance/risks/export', async (request, reply) => {
    const report = await exportRisks(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="registro-riscos.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/governance/control-check-queue', async request => listControlCheckQueue(pool, requireActor(request), request.query));
  app.get('/api/governance/control-check-queue/export', async (request, reply) => {
    const report = await exportControlCheckQueue(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="fila-verificacoes-controle.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/governance/control-test-schedules', async request => listControlTestSchedules(pool, requireActor(request), request.query));
  app.get('/api/governance/control-test-schedules/export', async (request, reply) => {
    const report = await exportControlTestSchedules(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="programacao-testes-controle.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/governance/control-test-schedules/overdue', async request => listOverdueControlTestSchedules(pool, requireActor(request), request.query));
  app.get('/api/governance/control-test-schedules/overdue/export', async (request, reply) => {
    const report = await exportOverdueControlTestSchedules(pool, requireActor(request), request.query);
    return reply.header('Content-Disposition', 'attachment; filename="fila-testes-controles-atrasados.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  app.get('/api/governance/control-test-recurrences', async request => listControlTestRecurrences(pool, requireActor(request), {
    status: request.query.status,
  }));
  app.get('/api/governance/control-test-recurrences/export', async (request, reply) => {
    const report = await exportControlTestRecurrences(pool, requireActor(request), { status: request.query.status });
    return reply.header('Content-Disposition', 'attachment; filename="recorrencias-testes-controle.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  const branchBatchPath = '/api/governance/control-test-recurrences/branch-batch';
  app.get(branchBatchPath, async (request, reply) => {
    const actor = requireActor(request);
    const report = await previewBranchRecurringControlTests(pool, actor, request.query);
    if (request.query.download === '1') {
      reply.header('Content-Disposition', 'attachment; filename="previa-recorrencias-testes.json"');
      return reply.header('Cache-Control', 'private, no-store').send({ schemaVersion: 1, ...report });
    }
    return reply.header('Cache-Control', 'private, no-store').send(report);
  });
  app.post(branchBatchPath, async request => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    return mutate(request, actor, { module: 'control-test-recurrences', action: 'generate-branch-batch', payload },
      client => generateBranchRecurringControlTests(client, actor, payload));
  });
  app.get('/api/governance/risks/:id', async request => ({ risk: await getRisk(pool, requireActor(request), request.params.id) }));
  app.get('/api/governance/risks/:id/export', async (request, reply) => {
    const report = await exportRisk(pool, requireActor(request), request.params.id);
    return reply.header('Content-Disposition', 'attachment; filename="dossie-risco.json"')
      .header('Cache-Control', 'private, no-store').send(report);
  });
  const controlPath = '/api/governance/risks/:id/control-checks';
  app.get(controlPath, async request => listControlChecks(pool, requireActor(request), request.params.id, {
    period: request.query.period, status: request.query.status,
  }));
  app.get(`${controlPath}/:checkId/export`, async (request, reply) => {
    const actor = requireActor(request);
    const { id, checkId } = request.params;
    const dossier = await transaction(pool, client => exportControlCheckDossier(client, actor, id, checkId), { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="dossie-teste-controle.json"')
      .header('Cache-Control', 'private, no-store').send(dossier);
  });
  app.post(controlPath, async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const check = await mutate(request, actor, { module: 'control-effectiveness', action: 'create', id, payload },
      client => createControlCheck(client, actor, id, payload));
    return reply.code(201).send({ check });
  });
  app.post(`${controlPath}/:checkId/review`, async request => {
    const actor = requireActor(request);
    const { id, checkId } = request.params;
    const payload = bodyObject(request);
    const check = await mutate(request, actor, { module: 'control-effectiveness', action: 'review', id, checkId, payload },
      client => reviewControlCheck(client, actor, id, checkId, payload));
    return { check };
  });
  const schedulePath = '/api/governance/risks/:id/control-test-schedules';
  app.get(`${schedulePath}/:scheduleId/export`, async (request, reply) => {
    const actor = requireActor(request);
    const { id, scheduleId } = request.params;
    const dossier = await transaction(pool, client => exportControlTestScheduleDossier(client, actor, id, scheduleId), { consistentSnapshot: true });
    return reply.header('Content-Disposition', 'attachment; filename="dossie-programacao-teste-controle.json"')
      .header('Cache-Control', 'private, no-store').send(dossier);
  });
  app.post(schedulePath, async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const schedule = await mutate(request, actor, { module: 'control-test-schedules', action: 'create', id, payload },
      client => createControlTestSchedule(client, actor, id, payload));
    return reply.code(201).send({ schedule });
  });
  app.post(`${schedulePath}/:scheduleId/review`, async request => {
    const actor = requireActor(request);
    const { id, scheduleId } = request.params;
    const payload = bodyObject(request);
    const schedule = await mutate(request, actor, { module: 'control-test-schedules', action: 'review', id, scheduleId, payload },
      client => reviewControlTestSchedule(client, actor, id, scheduleId, payload));
    return { schedule };
  });
  const recurrencePath = '/api/governance/risks/:id/control-test-recurrences';
  app.post(recurrencePath, async (request, reply) => {
    const actor = requireActor(request);
    const { id } = request.params;
    const payload = bodyObject(request);
    const recurrence = await mutate(request, actor, { module: 'control-test-recurrences', action: 'create', id, payload },
      client => createControlTestRecurrence(client, actor, id, payload));
    return reply.code(201).send({ recurrence });
  });
  app.post(`${recurrencePath}/:recurrenceId/review`, async request => {
    const actor = requireActor(request);
    const { id, recurrenceId } = request.params;
    const payload = bodyObject(request);
    const recurrence = await mutate(request, actor, { module: 'control-test-recurrences', action: 'review', id, recurrenceId, payload },
      client => reviewControlTestRecurrence(client, actor, id, recurrenceId, payload));
    return { recurrence };
  });
  app.post(`${recurrencePath}/:recurrenceId/generate`, async request => {
    const actor = requireActor(request);
    const { id, recurrenceId } = request.params;
    const payload = bodyObject(request);
    return mutate(request, actor, { module: 'control-test-recurrences', action: 'generate', id, recurrenceId, payload },
      client => generateRecurringControlTest(client, actor, id, recurrenceId, payload));
  });
  const recurrenceBatchPath = `${recurrencePath}/:recurrenceId/batch`;
  app.get(recurrenceBatchPath, async request => {
    const { id, recurrenceId } = request.params;
    return previewRecurringControlTestBatch(pool, requireActor(request), id, recurrenceId, request.query);
  });
  app.post(recurrenceBatchPath, async request => {
    const actor = requireActor(request);
    const { id, recurrenceId } = request.params;
    const payload = bodyObject(request);
    return mutate(request, actor, { module: 'control-test-recurrences', action: 'generate-batch', id, recurrenceId, payload },
      client => generateRecurringControlTestBatch(client, actor, id, recurrenceId, payload));
  });
  app.post('/api/governance/risks', async (request, reply) => {
    const actor = requireActor(request);
    const payload = bodyObject(request);
    const risk = await mutate(request, actor, { module: 'risks', action: 'create', payload }, client => createRisk(client, actor, payload));
    return reply.code(201).send({ risk });
  });
  app.post('/api/governance/risks/:id/actions/:action', async request => {
    const actor = requireActor(request);
    const { id, action } = request.params;
    const payload = bodyObject(request);
    const risk = await mutate(request, actor, { module: 'risks', id, action, payload }, client => applyRiskAction(client, actor, id, action, payload));
    return { risk };
  });
}
