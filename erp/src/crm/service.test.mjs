import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { actOnServiceTicket, createServiceTicket, exportServiceSlaQueue, exportServiceTicketHistory, exportServiceTicketRegistry, getServiceTicket,
  listEligibleServiceSales, listServiceSlaQueue, listServiceTickets, readServiceSlaCycles } from './service.mjs';
import { createServiceLevelPolicy, exportServiceLevelPolicies, listServiceLevelPolicies } from './service-levels.mjs';
import { acknowledgeServiceEscalation, createServiceEscalation, exportServiceEscalationQueue, exportServiceTicketDossier, listServiceEscalationQueue, listServiceEscalations,
  summarizeServiceEscalationQueue } from './service-escalations.mjs';

const agent = { id: 'crm-agent', role: 'crm_agent', companyId: 'co', branchId: 'main' };
const manager = { ...agent, id: 'crm-manager', role: 'crm_manager' };
const testUrl = process.env.ERP_TEST_DATABASE_URL;

test('valida perfil, escopo e entrada de atendimento antes de persistir', async () => {
  const noDatabase = { query: async () => assert.fail('não deveria consultar o banco') };
  await assert.rejects(createServiceTicket(noDatabase, manager, {}), { code: 'CRM_SERVICE_ACCESS_DENIED' });
  await assert.rejects(listServiceTickets(noDatabase, agent, { status: 'INVALIDO' }), { code: 'CRM_SERVICE_INVALID_STATUS' });
  await assert.rejects(exportServiceTicketRegistry(noDatabase, agent, { status: 'INVALIDO' }), { code: 'CRM_SERVICE_INVALID_STATUS' });
  await assert.rejects(exportServiceTicketRegistry(noDatabase, manager, { partnerId: 'invalid' }), { code: 'CRM_SERVICE_INVALID_ID' });
  await assert.rejects(exportServiceTicketRegistry(noDatabase, { ...agent, role: 'customer_portal' }), { code: 'CRM_SERVICE_ACCESS_DENIED' });
  await assert.rejects(listEligibleServiceSales(noDatabase, agent, 'invalid'), { code: 'CRM_SERVICE_INVALID_ID' });
  await assert.rejects(actOnServiceTicket(noDatabase, agent, randomUUID(), 'start', { version: 0 }), { code: 'CRM_SERVICE_INVALID_INPUT' });
  await assert.rejects(listServiceSlaQueue(noDatabase, { ...agent, role: 'customer_portal' }), { code: 'CRM_SERVICE_ACCESS_DENIED' });
  await assert.rejects(listServiceSlaQueue(noDatabase, manager, { bucket: 'CLOSED' }), { code: 'CRM_SERVICE_INVALID_SLA_BUCKET' });
  await assert.rejects(listServiceSlaQueue(noDatabase, manager, { soonMinutes: 10081 }), { code: 'CRM_SERVICE_INVALID_SLA_HORIZON' });
  await assert.rejects(listServiceSlaQueue(noDatabase, manager, { partnerId: 'invalid' }), { code: 'CRM_SERVICE_INVALID_ID' });
  await assert.rejects(exportServiceSlaQueue(noDatabase, { ...agent, role: 'customer_portal' }), { code: 'CRM_SERVICE_ACCESS_DENIED' });
  await assert.rejects(exportServiceSlaQueue(noDatabase, manager, { bucket: 'CLOSED' }), { code: 'CRM_SERVICE_INVALID_SLA_BUCKET' });
  await assert.rejects(exportServiceSlaQueue(noDatabase, manager, { soonMinutes: 10081 }), { code: 'CRM_SERVICE_INVALID_SLA_HORIZON' });
  await assert.rejects(listServiceSlaQueue(noDatabase, manager, { cursor: 'invalido' }), { code: 'CRM_SERVICE_INVALID_SLA_CURSOR' });
  await assert.rejects(exportServiceTicketHistory(noDatabase, { ...agent, role: 'customer_portal' }, randomUUID()), { code: 'CRM_SERVICE_ACCESS_DENIED' });
  await assert.rejects(exportServiceTicketHistory(noDatabase, manager, 'invalid'), { code: 'CRM_SERVICE_INVALID_ID' });
  await assert.rejects(exportServiceTicketDossier(noDatabase, { ...agent, role: 'customer_portal' }, randomUUID()), { code: 'CRM_SERVICE_ACCESS_DENIED' });
  await assert.rejects(exportServiceTicketDossier(noDatabase, manager, 'invalid'), { code: 'CRM_SERVICE_INVALID_ID' });
  await assert.rejects(listServiceEscalationQueue(noDatabase, { ...agent, role: 'customer_portal' }), { code: 'CRM_ESCALATION_ACCESS_DENIED' });
  await assert.rejects(listServiceEscalationQueue(noDatabase, manager, { status: 'OPEN' }), { code: 'CRM_ESCALATION_INVALID_QUEUE_FILTER' });
  await assert.rejects(listServiceEscalationQueue(noDatabase, manager, { ownership: 'UNKNOWN' }), { code: 'CRM_ESCALATION_INVALID_QUEUE_FILTER' });
  await assert.rejects(exportServiceEscalationQueue(noDatabase, { ...agent, role: 'customer_portal' }), { code: 'CRM_ESCALATION_ACCESS_DENIED' });
  await assert.rejects(exportServiceEscalationQueue(noDatabase, manager, { status: 'OPEN' }), { code: 'CRM_ESCALATION_INVALID_QUEUE_FILTER' });
  await assert.rejects(summarizeServiceEscalationQueue(noDatabase, { ...agent, role: 'customer_portal' }), { code: 'CRM_ESCALATION_ACCESS_DENIED' });
  await assert.rejects(summarizeServiceEscalationQueue(noDatabase, manager, { status: 'OPEN' }), { code: 'CRM_ESCALATION_INVALID_QUEUE_FILTER' });
});

test('atendimento exige cliente ativo, isola filial e registra uma decisão concorrente', { skip: !testUrl }, async t => {
  const schema = 'erp_service_test_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Pool({ connectionString: testUrl });
  const db = new pg.Pool({ connectionString: testUrl, options: '-c search_path=' + schema });
  t.after(async () => {
    await db.end();
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
  });
  await admin.query('CREATE SCHEMA ' + schema);
  for (const file of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../accounting/004-accounting.sql',
    '../master-data/005-master-data.sql', '../bank/022-bank-statement.sql', '../bank/034-sale-bank-reconciliation.sql',
    './056-crm-service.sql', './057-crm-service-levels.sql', './093-crm-service-escalations.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('external','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG'), ('external','main','Externa','BR-SP')`);
  const [partnerId, otherPartner, externalPartner, sale, wrongBranchSale, cancelledSale, unrelatedSale] = Array.from({ length: 7 }, () => randomUUID());
  await db.query(`INSERT INTO erp_partner (id, company_id, name, tax_id, kind) VALUES
    ($1,'co','Cliente A','00000000000001','customer'), ($2,'co','Cliente B','00000000000002','customer'),
    ($3,'external','Cliente externo','00000000000003','customer')`, [partnerId, otherPartner, externalPartner]);
  const snapshot = (id, status = 'CONFIRMED') => ({ customerPartner: { id }, status, currency: 'BRL', totalMinor: 1000 });
  await db.query(`INSERT INTO erp_sales_order (id, company_id, branch_id, snapshot) VALUES
    ($1,'co','main',$2), ($3,'co','other',$2), ($4,'co','main',$5), ($6,'co','main',$7)`,
    [sale, snapshot(partnerId), wrongBranchSale, cancelledSale, snapshot(partnerId, 'CANCELLED'), unrelatedSale, snapshot(otherPartner)]);

  const open = (changes = {}) => transaction(db, client => createServiceTicket(client, agent,
    { partnerId, salesOrderId: sale, subject: 'Entrega incompleta', description: 'Conferir os itens da expedição.', ...changes }));
  await assert.rejects(open({ partnerId: externalPartner }), { code: 'CUSTOMER_NOT_FOUND' });
  for (const invalidSale of [wrongBranchSale, cancelledSale, unrelatedSale]) {
    await assert.rejects(open({ salesOrderId: invalidSale }), { code: 'CRM_SERVICE_SALE_INELIGIBLE' });
  }
  const { orders } = await listEligibleServiceSales(db, agent, partnerId);
  assert.deepEqual(orders.map(order => order.id), [sale]);
  const ticket = await open();
  const noOrderTicket = await open({ salesOrderId: undefined });
  assert.equal(noOrderTicket.salesOrderId, null);
  assert.equal(ticket.status, 'OPEN');
  assert.equal(ticket.partnerName, 'Cliente A');
  assert.equal(ticket.salesOrderId, sale);
  assert.deepEqual((await listServiceTickets(db, { ...agent, branchId: 'other' })).tickets, []);
  await assert.rejects(getServiceTicket(db, { ...manager, companyId: 'external' }, ticket.id), { code: 'CRM_SERVICE_NOT_FOUND' });
  await db.query('UPDATE erp_partner SET active = false WHERE id = $1', [partnerId]);
  await assert.rejects(open(), { code: 'INVALID_CUSTOMER' });
  const act = (actor, action, version) => transaction(db, client => actOnServiceTicket(client, actor, ticket.id, action,
    { version, reason: 'Conferência registrada' }));
  assert.equal((await act(agent, 'start', 1)).status, 'IN_PROGRESS');
  assert.equal((await act(agent, 'resolve', 2)).status, 'RESOLVED');
  await assert.rejects(act({ ...agent, role: 'crm_manager' }, 'close', 3), { code: 'CRM_SERVICE_SEGREGATION_REQUIRED' });
  const decisions = await Promise.allSettled([act(manager, 'close', 3), act(manager, 'close', 3)]);
  assert.equal(decisions.filter(decision => decision.status === 'fulfilled').length, 1);
  assert.equal(decisions.find(decision => decision.status === 'rejected').reason.code, 'CRM_SERVICE_STATE_CONFLICT');
  assert.deepEqual((await listServiceTickets(db, manager, { partnerId, status: 'CLOSED' })).tickets.map(row => row.id), [ticket.id]);
  const closedSelection = { partnerId, status: 'CLOSED' };
  assert.deepEqual(await exportServiceTicketRegistry(db, manager, { ...closedSelection, partnerId: partnerId.toUpperCase() }), {
    schemaVersion: 1, filters: closedSelection, ...await listServiceTickets(db, manager, closedSelection),
  });
  const ticketSelection = { ...closedSelection, ticketId: ticket.id, salesOrderId: sale, subject: 'entrega INCOMPLETA' };
  const filteredTicketRegistry = await listServiceTickets(db, manager, ticketSelection);
  assert.deepEqual(filteredTicketRegistry.tickets.map(row => row.id), [ticket.id]);
  assert.deepEqual(await exportServiceTicketRegistry(db, manager, {
    ...ticketSelection, ticketId: ticket.id.toUpperCase(), salesOrderId: sale.toUpperCase(), subject: ' entrega INCOMPLETA ',
  }), { schemaVersion: 1, filters: ticketSelection, ...filteredTicketRegistry });
  assert.deepEqual((await listServiceTickets(db, manager, { salesOrderId: sale })).tickets.map(row => row.id), [ticket.id]);
  assert.deepEqual((await listServiceTickets(db, manager, { subject: '%' })).tickets, []);
  assert.deepEqual((await listServiceTickets(db, manager, { ...ticketSelection, ticketId: noOrderTicket.id })).tickets, []);
  assert.deepEqual((await listServiceTickets(db, { ...manager, branchId: 'other' }, ticketSelection)).tickets, []);
  await assert.rejects(listServiceTickets(db, manager, { ticketId: `${ticket.id}\n` }), { code: 'CRM_SERVICE_INVALID_ID' });
  for (const actor of [{ ...agent, branchId: 'other' }, { ...manager, companyId: 'external' }]) {
    assert.deepEqual((await exportServiceTicketRegistry(db, actor, closedSelection)).tickets, []);
  }
  assert.deepEqual((await exportServiceTicketRegistry(db, manager, { ...closedSelection, partnerId: otherPartner })).tickets, []);
  assert.equal((await act(manager, 'reopen', 4)).status, 'OPEN');
  const ticketDetail = await getServiceTicket(db, manager, ticket.id);
  assert.deepEqual(ticketDetail.history.map(event => event.action),
    ['reopen', 'close', 'resolve', 'start', 'create']);
  assert.deepEqual(await exportServiceTicketHistory(db, agent, ticket.id.toUpperCase()), {
    schemaVersion: 1, ticketId: ticket.id, status: 'OPEN', history: ticketDetail.history, historyTruncated: false,
  });
  for (const actor of [{ ...agent, branchId: 'other' }, { ...manager, companyId: 'external' }]) {
    await assert.rejects(exportServiceTicketHistory(db, actor, ticket.id), { code: 'CRM_SERVICE_NOT_FOUND' });
  }
  await assert.rejects(db.query('DELETE FROM erp_crm_service_ticket_event WHERE ticket_id = $1', [ticket.id]), { code: 'P0001' });
  assert.equal((await db.query('SELECT snapshot FROM erp_sales_order WHERE id = $1', [sale])).rows[0].snapshot.status, 'CONFIRMED');

  await t.test('nível de serviço congela a meta e distingue resolução no prazo e atrasada', async () => {
    assert.equal(ticket.serviceLevel, null);
    await db.query('UPDATE erp_partner SET active = true WHERE id = $1', [partnerId]);
    const save = (version, targetMinutes, actor = manager) => transaction(db, client => createServiceLevelPolicy(client, actor,
      { version, targetMinutes, reason: 'Ajustar meta de resolução' }));
    await assert.rejects(save(0, 10, agent), { code: 'CRM_SERVICE_LEVEL_ACCESS_DENIED' });
    await assert.rejects(save(0, 0), { code: 'CRM_SERVICE_LEVEL_INVALID_INPUT' });
    const first = await save(0, 10);
    const firstTicket = await open();
    assert.equal(firstTicket.serviceLevel.policyId, first.id);
    assert.equal(firstTicket.serviceLevel.status, 'ON_TRACK');
    assert.equal(new Date(firstTicket.serviceLevel.dueAt) - new Date(firstTicket.createdAt), 10 * 60000);

    const revisions = await Promise.allSettled([save(first.version, 20), save(first.version, 20)]);
    assert.equal(revisions.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(revisions.find(result => result.status === 'rejected').reason.code, 'CRM_SERVICE_LEVEL_VERSION_CONFLICT');
    const secondTicket = await open();
    assert.equal(secondTicket.serviceLevel.targetMinutes, 20);
    assert.equal((await getServiceTicket(db, manager, firstTicket.id)).serviceLevel.targetMinutes, 10);
    const policyRegistry = await listServiceLevelPolicies(db, agent);
    assert.deepEqual(policyRegistry.policies.map(policy => policy.version), [2, 1]);
    assert.deepEqual(await exportServiceLevelPolicies(db, manager), { schemaVersion: 1, ...policyRegistry });
    const currentPolicy = await listServiceLevelPolicies(db, agent, { status: 'CURRENT' });
    assert.deepEqual(currentPolicy, { policies: [policyRegistry.policies[0]], truncated: false });
    const historicalPolicies = await listServiceLevelPolicies(db, agent, { status: 'HISTORICAL' });
    assert.deepEqual(historicalPolicies, { policies: [first], truncated: false });
    assert.deepEqual(await exportServiceLevelPolicies(db, manager, { status: 'HISTORICAL' }), {
      schemaVersion: 1, ...historicalPolicies, filters: { status: 'HISTORICAL' },
    });
    assert.deepEqual(await listServiceLevelPolicies(db, { ...agent, branchId: 'other' }, { status: 'CURRENT' }),
      { policies: [], truncated: false });
    await assert.rejects(exportServiceLevelPolicies(db, manager, { status: 'INVALID' }), { code: 'CRM_SERVICE_LEVEL_INVALID_STATUS' });
    assert.deepEqual(await exportServiceLevelPolicies(db, { ...agent, branchId: 'other' }), {
      schemaVersion: 1, policies: [], truncated: false,
    });
    await assert.rejects(exportServiceLevelPolicies(db, { ...agent, role: 'warehouse' }), { code: 'CRM_SERVICE_LEVEL_ACCESS_DENIED' });
    assert.deepEqual((await listServiceLevelPolicies(db, { ...agent, branchId: 'other' })).policies, []);
    assert.equal((await getServiceTicket(db, manager, ticket.id)).serviceLevel, null);
    await assert.rejects(db.query('DELETE FROM erp_crm_service_level_policy WHERE id = $1', [first.id]), { code: 'P0001' });
    await assert.rejects(db.query("UPDATE erp_crm_service_ticket SET due_at = due_at + interval '1 minute' WHERE id = $1",
      [firstTicket.id]), { code: 'P0001' });

    const change = (id, role, action, version) => transaction(db, client => actOnServiceTicket(client, role, id, action,
      { version, reason: 'Conferência de nível de serviço' }));
    await change(firstTicket.id, agent, 'start', 1);
    assert.equal((await change(firstTicket.id, agent, 'resolve', 2)).serviceLevel.status, 'MET');
    assert.equal((await change(firstTicket.id, manager, 'close', 3)).serviceLevel.status, 'MET');
    const reopened = await change(firstTicket.id, manager, 'reopen', 4);
    assert.equal(reopened.serviceLevel.status, 'ON_TRACK');
    assert.equal(reopened.serviceLevel.dueAt, firstTicket.serviceLevel.dueAt);
    assert.equal(reopened.serviceLevel.resolvedAt, null);
    const reopenedCycles = await readServiceSlaCycles(db, manager, firstTicket.id);
    assert.equal(reopenedCycles.dueAt.getTime(), Date.parse(firstTicket.serviceLevel.dueAt));
    assert.equal(reopenedCycles.policyVersion, 1);
    assert.equal(reopenedCycles.cycleCount, '2');
    assert.deepEqual(reopenedCycles.cycles.map(row => [row.version, row.current, row.result, row.resolutionSource]), [
      [5, true, 'ON_TRACK', null], [1, false, 'MET', 'RESOLUTION_EVENT'],
    ]);
    assert.equal(reopenedCycles.cycles[0].resolvedAt, null);
    assert.ok(reopenedCycles.cycles[1].closedAt);
    assert.equal((await readServiceSlaCycles(db, manager, ticket.id)).cycles[0].result, 'NO_SLA');
    await assert.rejects(readServiceSlaCycles(db, { ...manager, branchId: 'other' }, firstTicket.id), { code: 'CRM_SERVICE_NOT_FOUND' });
    await assert.rejects(readServiceSlaCycles(null, { ...manager, role: 'customer_portal' }, firstTicket.id), { code: 'CRM_SERVICE_ACCESS_DENIED' });

    const lateId = randomUUID();
    await db.query(`INSERT INTO erp_crm_service_ticket
      (id, company_id, branch_id, partner_id, partner_name, subject, description, created_by, created_at,
       policy_id, policy_version, target_minutes, due_at)
      VALUES ($1, 'co', 'main', $2, 'Cliente A', 'Chamado antigo', 'Revisar entrega', 'crm-agent',
        statement_timestamp() - interval '1 hour', $3, 1, 10, statement_timestamp() - interval '50 minutes')`,
    [lateId, partnerId, first.id]);
    await db.query(`INSERT INTO erp_crm_service_ticket_event (company_id, branch_id, ticket_id, version, action, status, actor_id)
      VALUES ('co', 'main', $1, 1, 'create', 'OPEN', $2)`, [lateId, agent.id]);
    assert.equal((await getServiceTicket(db, manager, lateId)).serviceLevel.status, 'OVERDUE');
    const activeQueue = await listServiceSlaQueue(db, agent, { soonMinutes: '15' });
    assert.equal(activeQueue.dueSoonThrough - activeQueue.asOf, 15 * 60000);
    assert.deepEqual(activeQueue.counts, { OVERDUE: 1, DUE_SOON: 1, ON_TRACK: 1, NO_SLA: 2, RESOLVED_LATE: 0 });
    assert.deepEqual(activeQueue.tickets.slice(0, 3).map(row => [row.id, row.slaBucket]),
      [[lateId, 'OVERDUE'], [firstTicket.id, 'DUE_SOON'], [secondTicket.id, 'ON_TRACK']]);
    assert.equal(activeQueue.tickets[1].serviceLevel.dueAt, firstTicket.serviceLevel.dueAt);
    const escalationInput = { reason: 'Prazo excedido', evidenceReference: 'CONF-01' };
    const escalate = (id, actor = agent) => transaction(db, client => createServiceEscalation(client, actor, id, escalationInput));
    await assert.rejects(escalate(firstTicket.id), { code: 'CRM_ESCALATION_NOT_OVERDUE' });
    await assert.rejects(escalate(lateId, manager), { code: 'CRM_ESCALATION_ACCESS_DENIED' });
    assert.equal((await listServiceEscalations(db, agent, lateId)).eligible, true);
    const escalations = await Promise.allSettled([escalate(lateId), escalate(lateId)]);
    const firstEscalation = escalations.find(result => result.status === 'fulfilled').value;
    assert.equal(escalations.find(result => result.status === 'rejected').reason.code, 'CRM_ESCALATION_ALREADY_EXISTS');
    assert.equal(firstEscalation.cycleVersion, 1);
    assert.equal(firstEscalation.ticketVersion, 1);
    assert.equal(firstEscalation.status, 'PENDING');
    assert.equal(firstEscalation.dueAt, activeQueue.tickets[0].serviceLevel.dueAt);
    assert.equal((await listServiceEscalations(db, agent, lateId)).eligible, false);
    await assert.rejects(listServiceEscalations(db, { ...manager, branchId: 'other' }, lateId), { code: 'CRM_SERVICE_NOT_FOUND' });
    await change(lateId, agent, 'start', 1);
    assert.equal((await change(lateId, agent, 'resolve', 2)).serviceLevel.status, 'MISSED');
    await change(lateId, manager, 'close', 3);
    const lateCycles = await readServiceSlaCycles(db, manager, lateId);
    assert.equal(lateCycles.cycles[0].result, 'MISSED');
    assert.equal(lateCycles.cycles[0].resolutionSource, 'TICKET_RESOLUTION');
    const pendingEscalations = await listServiceEscalationQueue(db, manager);
    assert.deepEqual(pendingEscalations.escalations.map(row => [row.id, row.subject, row.ticketStatus, row.dueAt, row.evidenceReference]),
      [[firstEscalation.id, 'Chamado antigo', 'CLOSED', firstEscalation.dueAt, escalationInput.evidenceReference]]);
    assert.equal(pendingEscalations.truncated, false);
    const closedSummary = await summarizeServiceEscalationQueue(db, manager);
    const closedCounts = { pending: '1', acknowledged: '0', pendingClosed: '1' };
    assert.deepEqual(closedSummary, { status: 'ALL', ownership: 'BRANCH', owners: [{ createdBy: agent.id, ...closedCounts }], totals: closedCounts });
    assert.deepEqual(await exportServiceEscalationQueue(db, manager), {
      schemaVersion: 1, ...pendingEscalations, owners: closedSummary.owners, totals: closedCounts,
    });
    const emptySummary = { pending: '0', acknowledged: '0', pendingClosed: '0' };
    assert.deepEqual((await summarizeServiceEscalationQueue(db, { ...manager, branchId: 'other' })).totals, emptySummary);
    assert.deepEqual((await summarizeServiceEscalationQueue(db, manager, { ownership: 'MINE' })).owners, []);
    assert.deepEqual((await listServiceEscalationQueue(db, { ...manager, branchId: 'other' })).escalations, []);
    assert.deepEqual((await listServiceEscalationQueue(db, { ...manager, companyId: 'external' })).escalations, []);
    assert.deepEqual(await exportServiceEscalationQueue(db, { ...manager, branchId: 'other' }), {
      schemaVersion: 1, status: 'PENDING', ownership: 'BRANCH', escalations: [], truncated: false, owners: [], totals: emptySummary,
    });
    assert.deepEqual((await listServiceEscalationQueue(db, manager, { ownership: 'MINE' })).escalations, []);
    assert.equal((await listServiceEscalationQueue(db, agent, { ownership: 'MINE' })).escalations[0].id, firstEscalation.id);
    const closedLate = await listServiceSlaQueue(db, manager, { bucket: 'RESOLVED_LATE', soonMinutes: 15 });
    assert.deepEqual(closedLate.counts, { ...activeQueue.counts, OVERDUE: 0, RESOLVED_LATE: 1 });
    assert.deepEqual(closedLate.tickets.map(row => [row.id, row.status, row.slaBucket]), [[lateId, 'CLOSED', 'RESOLVED_LATE']]);
    const { asOf: exportAsOf, dueSoonThrough: exportThrough, ...closedLateExport } =
      await exportServiceSlaQueue(db, manager, { bucket: 'RESOLVED_LATE', soonMinutes: '15' });
    assert.equal(exportThrough - exportAsOf, 15 * 60000);
    assert.deepEqual(closedLateExport, { schemaVersion: 1, bucket: 'RESOLVED_LATE', soonMinutes: 15,
      counts: closedLate.counts, tickets: closedLate.tickets, truncated: false });
    const emptySlaExport = await exportServiceSlaQueue(db, { ...manager, branchId: 'other' });
    assert.equal(emptySlaExport.bucket, 'ALL');
    assert.deepEqual(emptySlaExport.tickets, []);
    assert.deepEqual(
      (await exportServiceSlaQueue(db, { ...manager, companyId: 'external' }, { bucket: 'RESOLVED_LATE' })).tickets, []);
    assert.deepEqual((await listServiceSlaQueue(db, { ...manager, branchId: 'other' })).tickets, []);
    assert.deepEqual((await listServiceSlaQueue(db, { ...manager, companyId: 'external' })).tickets, []);
    await assert.rejects(escalate(lateId), { code: 'CRM_ESCALATION_NOT_OVERDUE' });
    const acknowledge = (actor = manager, id = lateId) => transaction(db, client =>
      acknowledgeServiceEscalation(client, actor, id, firstEscalation.id, { note: 'Ciência registrada depois do encerramento' }));
    await assert.rejects(acknowledge({ ...agent, role: 'crm_manager' }), { code: 'CRM_ESCALATION_SEGREGATION' });
    await assert.rejects(acknowledge(manager, firstTicket.id), { code: 'CRM_ESCALATION_NOT_FOUND' });
    const acknowledgments = await Promise.allSettled([acknowledge(), acknowledge()]);
    assert.equal(acknowledgments.find(result => result.status === 'fulfilled').value.status, 'ACKNOWLEDGED');
    assert.equal(acknowledgments.find(result => result.status === 'rejected').reason.code, 'CRM_ESCALATION_ALREADY_ACKNOWLEDGED');
    assert.deepEqual((await listServiceEscalationQueue(db, manager)).escalations, []);
    const reviewedEscalations = await listServiceEscalationQueue(db, manager, { ownership: 'MINE', status: 'ACKNOWLEDGED' });
    assert.deepEqual(reviewedEscalations.escalations.map(row => [row.id, row.acknowledgedBy, row.note]),
      [[firstEscalation.id, manager.id, 'Ciência registrada depois do encerramento']]);
    await assert.rejects(db.query('DELETE FROM erp_crm_service_escalation_ack WHERE escalation_id = $1', [firstEscalation.id]), { code: 'P0001' });
    await assert.rejects(db.query('UPDATE erp_crm_service_escalation SET reason = $2 WHERE id = $1', [firstEscalation.id, 'Alterada']), { code: 'P0001' });
    await change(lateId, manager, 'reopen', 4);
    assert.equal((await listServiceSlaQueue(db, manager, { bucket: 'OVERDUE' })).tickets[0].id, lateId);
    const secondEscalation = await escalate(lateId);
    assert.equal(secondEscalation.cycleVersion, 5);
    assert.equal(secondEscalation.dueAt, firstEscalation.dueAt);
    const allEscalations = await listServiceEscalationQueue(db, manager, { status: 'ALL' });
    assert.deepEqual(allEscalations.escalations.map(row => [row.id, row.status]),
      [[secondEscalation.id, 'PENDING'], [firstEscalation.id, 'ACKNOWLEDGED']]);
    const previousCycleSelection = { status: 'ALL', cycleStatus: 'PREVIOUS', ticketId: lateId };
    const previousCycle = await exportServiceEscalationQueue(db, manager, previousCycleSelection);
    assert.deepEqual(previousCycle.escalations.map(row => [row.id, row.cycleStatus]), [[firstEscalation.id, 'PREVIOUS']]);
    assert.deepEqual(previousCycle.totals, { pending: '0', acknowledged: '1', pendingClosed: '0' });
    assert.equal(previousCycle.filters.cycleStatus, 'PREVIOUS');
    const currentCycle = await exportServiceEscalationQueue(db, manager, { ...previousCycleSelection, cycleStatus: 'CURRENT' });
    assert.deepEqual(currentCycle.escalations.map(row => [row.id, row.cycleStatus]), [[secondEscalation.id, 'CURRENT']]);
    assert.deepEqual(currentCycle.totals, { pending: '1', acknowledged: '0', pendingClosed: '0' });
    await assert.rejects(listServiceEscalationQueue(db, manager, { cycleStatus: 'UNKNOWN' }), { code: 'CRM_ESCALATION_INVALID_CYCLE_STATUS' });
    assert.deepEqual((await summarizeServiceEscalationQueue(db, manager)).totals,
      { pending: '1', acknowledged: '1', pendingClosed: '0' });
    assert.deepEqual((await summarizeServiceEscalationQueue(db, manager, { status: 'ACKNOWLEDGED', ownership: 'MINE' })).owners,
      [{ createdBy: agent.id, pending: '0', acknowledged: '1', pendingClosed: '0' }]);
    assert.deepEqual((await listServiceEscalations(db, agent, lateId)).escalations.map(record => [record.cycleVersion, record.status]),
      [[5, 'PENDING'], [1, 'ACKNOWLEDGED']]);
    const dossier = await transaction(db, client => exportServiceTicketDossier(client, manager, lateId), { consistentSnapshot: true });
    assert.equal(dossier.schemaVersion, 1);
    assert.equal(dossier.companyId, manager.companyId);
    assert.equal(dossier.branchId, manager.branchId);
    assert.equal(dossier.ticket.id, lateId);
    assert.equal(dossier.ticket.version, 5);
    assert.equal(dossier.ticket.serviceLevel.dueAt, firstEscalation.dueAt);
    assert.equal(dossier.ticket.description, undefined);
    assert.deepEqual(dossier.history.map(event => event.action), ['reopen', 'close', 'resolve', 'start', 'create']);
    assert.deepEqual(dossier.escalations.map(row => [row.id, row.evidenceReference, row.acknowledgedBy]),
      [[secondEscalation.id, escalationInput.evidenceReference, null], [firstEscalation.id, escalationInput.evidenceReference, manager.id]]);
    assert.equal(dossier.escalations[1].note, 'Ciência registrada depois do encerramento');
    assert.equal(dossier.historyTruncated, false);
    assert.equal(dossier.escalationsTruncated, false);
    await assert.rejects(exportServiceTicketDossier(db, { ...manager, branchId: 'other' }, lateId), { code: 'CRM_SERVICE_NOT_FOUND' });
    await assert.rejects(exportServiceTicketDossier(db, { ...manager, companyId: 'external' }, lateId), { code: 'CRM_SERVICE_NOT_FOUND' });
    await db.query(`WITH tickets AS (
      INSERT INTO erp_crm_service_ticket
        (id, company_id, branch_id, partner_id, partner_name, subject, description, created_by, created_at)
      SELECT gen_random_uuid(), 'co', 'main', $1, 'Cliente A', 'Chamado de teste', 'Revisar entrega', $2,
        statement_timestamp() - interval '1 hour' FROM generate_series(1, 101) RETURNING id
    ), events AS (
      INSERT INTO erp_crm_service_ticket_event (company_id, branch_id, ticket_id, version, action, status, actor_id)
      SELECT 'co', 'main', id, 1, 'create', 'OPEN', $2 FROM tickets RETURNING ticket_id
    ) INSERT INTO erp_crm_service_escalation
      (id, company_id, branch_id, ticket_id, cycle_version, ticket_version, due_at, reason, evidence_reference, created_by, created_at)
    SELECT gen_random_uuid(), 'co', 'main', ticket_id, 1, 1, statement_timestamp() - interval '30 minutes',
      'Atraso', 'EVID', $2, statement_timestamp() - interval '20 minutes' FROM events`,
    [partnerId, 'another-agent']);
    const emptyCustomerQueue = await listServiceSlaQueue(db, agent, { partnerId: otherPartner });
    assert.equal(emptyCustomerQueue.partnerId, otherPartner);
    assert.deepEqual(emptyCustomerQueue.tickets, []);
    assert.ok(Object.values(emptyCustomerQueue.counts).every(count => count === 0));
    const cappedSlaExport = await exportServiceSlaQueue(db, agent, { bucket: 'NO_SLA', partnerId: partnerId.toUpperCase() });
    assert.equal(cappedSlaExport.partnerId, partnerId);
    assert.equal(cappedSlaExport.counts.NO_SLA, 103);
    assert.equal(cappedSlaExport.tickets.length, 100);
    assert.equal(cappedSlaExport.truncated, true);
    assert.ok(cappedSlaExport.tickets.every(row => row.slaBucket === 'NO_SLA' && row.partnerId === partnerId));
    const continuation = { bucket: 'NO_SLA', partnerId, cursor: cappedSlaExport.nextCursor };
    assert.ok(continuation.cursor);
    await db.query(`INSERT INTO erp_crm_service_ticket
      (id, company_id, branch_id, partner_id, partner_name, subject, description, created_by)
      VALUES (gen_random_uuid(), 'co', 'main', $1, 'Cliente A', 'Chamado depois da consulta', 'Revisar entrega', $2)`,
    [partnerId, agent.id]);
    const nextPage = await listServiceSlaQueue(db, agent, continuation);
    assert.equal(nextPage.nextCursor, null);
    assert.equal(nextPage.truncated, false);
    assert.equal(nextPage.asOf.getTime(), cappedSlaExport.asOf.getTime());
    assert.equal(nextPage.dueSoonThrough.getTime(), cappedSlaExport.dueSoonThrough.getTime());
    assert.deepEqual(nextPage.counts, cappedSlaExport.counts);
    assert.equal(new Set([...cappedSlaExport.tickets, ...nextPage.tickets].map(row => row.id)).size, 103);
    assert.equal(nextPage.tickets.length, 3);
    assert.deepEqual(await exportServiceSlaQueue(db, agent, continuation),
      { schemaVersion: 1, ...continuation, ...nextPage });
    await assert.rejects(listServiceSlaQueue(db, { ...agent, branchId: 'other' }, continuation),
      { code: 'CRM_SERVICE_INVALID_SLA_CURSOR' });
    await assert.rejects(listServiceSlaQueue(db, agent, { ...continuation, bucket: 'OVERDUE' }),
      { code: 'CRM_SERVICE_INVALID_SLA_CURSOR' });
    await assert.rejects(listServiceSlaQueue(db, agent, { ...continuation, partnerId: otherPartner }),
      { code: 'CRM_SERVICE_INVALID_SLA_CURSOR' });
    await assert.rejects(listServiceSlaQueue(db, agent, { ...continuation, partnerId: undefined }),
      { code: 'CRM_SERVICE_INVALID_SLA_CURSOR' });
    const openSelection = { status: 'OPEN', partnerId };
    const cappedRegistry = await exportServiceTicketRegistry(db, manager, openSelection);
    assert.equal(cappedRegistry.tickets.length, 100);
    assert.equal(cappedRegistry.truncated, true);
    assert.deepEqual(cappedRegistry, { schemaVersion: 1, filters: openSelection, ...await listServiceTickets(db, manager, openSelection) });
    const pageSelection = { ...openSelection, limit: '100' };
    const firstRegistryPage = await listServiceTickets(db, manager, pageSelection);
    assert.equal(firstRegistryPage.tickets.length, 100);
    assert.equal(firstRegistryPage.nextCursor, firstRegistryPage.tickets.at(-1).id);
    const registryContinuation = { ...pageSelection, cursor: firstRegistryPage.nextCursor };
    const secondRegistryPage = await listServiceTickets(db, manager, registryContinuation);
    assert.ok(secondRegistryPage.tickets.length > 0);
    assert.equal(secondRegistryPage.nextCursor, null);
    const allIds = [...firstRegistryPage.tickets, ...secondRegistryPage.tickets].map(row => row.id);
    assert.equal(firstRegistryPage.total, String(allIds.length));
    assert.equal(secondRegistryPage.total, firstRegistryPage.total);
    assert.equal(new Set(allIds).size, allIds.length);
    assert.deepEqual(await exportServiceTicketRegistry(db, manager, registryContinuation),
      { schemaVersion: 1, filters: { ...registryContinuation, limit: 100 }, ...secondRegistryPage });
    await assert.rejects(listServiceTickets(db, { ...manager, branchId: 'other' }, registryContinuation),
      { code: 'CRM_SERVICE_INVALID_REGISTRY_CURSOR' });
    await actOnServiceTicket(db, agent, firstRegistryPage.nextCursor, 'start',
      { version: firstRegistryPage.tickets.at(-1).version, reason: 'Chamado em andamento' });
    assert.deepEqual((await listServiceTickets(db, manager, registryContinuation)).tickets, secondRegistryPage.tickets);
    const capped = await listServiceEscalationQueue(db, manager, { status: 'ALL' });
    assert.equal(capped.escalations.length, 100);
    assert.equal(capped.truncated, true);
    const complete = await summarizeServiceEscalationQueue(db, manager);
    assert.deepEqual(complete.owners, [{ createdBy: 'another-agent', pending: '101', acknowledged: '0', pendingClosed: '0' },
      { createdBy: agent.id, pending: '1', acknowledged: '1', pendingClosed: '0' }]);
    assert.deepEqual(complete.totals, { pending: '102', acknowledged: '1', pendingClosed: '0' });
    assert.deepEqual(await exportServiceEscalationQueue(db, manager, { status: 'ALL' }), {
      schemaVersion: 1, ...capped, owners: complete.owners, totals: complete.totals,
    });
    const waitingSelection = { status: 'ALL', minPendingMinutes: '10', evidenceReference: 'EVID' };
    const waitingReport = await transaction(db, client => exportServiceEscalationQueue(client, manager, waitingSelection), { consistentSnapshot: true });
    assert.deepEqual(waitingReport.filters, { minPendingMinutes: 10, evidenceReference: 'EVID' });
    assert.equal(waitingReport.escalations.length, 100);
    assert.equal(waitingReport.truncated, true);
    assert.ok(waitingReport.escalations.every(row => Number(row.waitingMinutes) >= 20 && row.status === 'PENDING'));
    assert.deepEqual(waitingReport.totals, { pending: '101', acknowledged: '0', pendingClosed: '0' });
    assert.deepEqual((await summarizeServiceEscalationQueue(db, manager, { ...waitingSelection, minPendingMinutes: 30 })).totals, emptySummary);
    assert.deepEqual((await listServiceEscalationQueue(db, manager, { ...waitingSelection, status: 'ACKNOWLEDGED' })).escalations, []);
    assert.deepEqual((await listServiceEscalationQueue(db, { ...manager, branchId: 'other' }, waitingSelection)).escalations, []);
    await assert.rejects(listServiceEscalationQueue(null, manager, { minPendingMinutes: '0.1' }), { code: 'CRM_ESCALATION_INVALID_PENDING_MINUTES' });
    await assert.rejects(listServiceEscalationQueue(null, manager, { timing: '2' }), { code: 'CRM_ESCALATION_INVALID_TIMING' });
    const ownedFilters = { status: 'ACKNOWLEDGED', ownership: 'MINE' };
    const ownedAfterReopen = await listServiceEscalationQueue(db, manager, ownedFilters);
    assert.deepEqual(ownedAfterReopen.escalations.map(row => [row.id, row.ticketStatus]), [[firstEscalation.id, 'OPEN']]);
    const acknowledgmentTiming = await listServiceEscalationQueue(db, manager, { ...ownedFilters, timing: '1' });
    assert.match(acknowledgmentTiming.escalations[0].waitingMinutes, /^\d+$/);
    const ownedExport = await exportServiceEscalationQueue(db, manager, ownedFilters);
    assert.deepEqual(ownedExport, {
      schemaVersion: 1, ...ownedAfterReopen, owners: [{ createdBy: agent.id, pending: '0', acknowledged: '1', pendingClosed: '0' }],
      totals: { pending: '0', acknowledged: '1', pendingClosed: '0' },
    });
    const evidenceSearch = { ...ownedFilters, ticketId: lateId.toUpperCase(), evidenceReference: ' conf-01 ' };
    const evidenceFilters = { ticketId: lateId, evidenceReference: 'conf-01' };
    assert.deepEqual(await listServiceEscalationQueue(db, manager, evidenceSearch), { ...ownedAfterReopen, filters: evidenceFilters });
    assert.deepEqual(await exportServiceEscalationQueue(db, manager, evidenceSearch), { ...ownedExport, filters: evidenceFilters });
    const evidenceSummary = await summarizeServiceEscalationQueue(db, manager, evidenceSearch);
    assert.deepEqual(evidenceSummary.totals, ownedExport.totals);
    assert.deepEqual(evidenceSummary.filters, evidenceFilters);
    assert.deepEqual((await listServiceEscalationQueue(db, { ...manager, branchId: 'other' }, evidenceSearch)).escalations, []);
    assert.deepEqual((await summarizeServiceEscalationQueue(db, manager, { ...evidenceSearch, evidenceReference: '%' })).totals, emptySummary);
    await assert.rejects(listServiceEscalationQueue(db, manager, { ticketId: `${lateId}\n` }), { code: 'CRM_ESCALATION_INVALID_QUEUE_FILTER' });
    await db.query(`INSERT INTO erp_crm_service_level_policy (company_id, branch_id, id, version, target_minutes, reason, created_by)
      SELECT 'co', 'main', gen_random_uuid(), version, 30, 'Histórico de teste', $1 FROM generate_series(3, 102) AS version`, [manager.id]);
    const cappedPolicies = await listServiceLevelPolicies(db, agent, { status: 'HISTORICAL' });
    assert.equal(cappedPolicies.policies.length, 100);
    assert.equal(cappedPolicies.truncated, true);
    assert.deepEqual(cappedPolicies.policies.map(policy => policy.version), Array.from({ length: 100 }, (_, index) => 101 - index));
    assert.deepEqual((await listServiceLevelPolicies(db, agent, { status: 'CURRENT' })).policies.map(policy => policy.version), [102]);
  });
});
