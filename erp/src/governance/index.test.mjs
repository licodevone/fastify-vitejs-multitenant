import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { applyRiskAction, createRisk, getRisk, listRisks } from './index.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;
const owner = { id: 'owner', companyId: 'a', branchId: 'sp', role: 'risk_owner' };
const reviewer = { ...owner, id: 'reviewer', role: 'risk_reviewer' };
const outsider = { ...reviewer, id: 'other', branchId: 'mg' };
const draft = { title: 'Atraso de fornecedor', description: 'Pode afetar a janela de entrega.',
  likelihood: 4, impact: 3, reviewerId: reviewer.id };

test('valida papéis, limites, atribuição e dados de entrada antes de consultar o banco', async () => {
  await assert.rejects(createRisk(null, reviewer, draft), { code: 'RISK_ACCESS_DENIED' });
  await assert.rejects(listRisks(null, { ...owner, role: 'requester' }), { code: 'RISK_ACCESS_DENIED' });
  const noQueries = { query() { throw new Error('Consulta inesperada.'); } };
  await assert.rejects(createRisk(noQueries, owner, { ...draft, likelihood: 6 }, { people: [reviewer] }),
    { code: 'INVALID_RISK_ASSESSMENT' });
  await assert.rejects(createRisk(noQueries, owner, { ...draft, reviewerId: outsider.id }, { people: [outsider] }),
    { code: 'INVALID_RISK_REVIEWER' });
  await assert.rejects(createRisk(noQueries, owner, { ...draft, controlCompliant: true }, { people: [reviewer] }),
    { code: 'INVALID_RISK_INPUT' });
});

test('mitiga, revisa, encerra e reabre riscos sem perder evidências ou permitir revisão concorrente', { skip: !testUrl }, async t => {
  const schema = `erp_risk_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testUrl });
  const db = new pg.Pool({ connectionString: testUrl, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await transaction(db, async client => {
    for (const path of ['../platform/001-initial.sql', '../platform/002-stock-and-sales.sql', '../accounting/004-accounting.sql', './018-governance.sql']) {
      await client.query(await readFile(new URL(path, import.meta.url), 'utf8'));
    }
    await client.query("INSERT INTO erp_company VALUES ('a', 'Empresa A'), ('b', 'Empresa B')");
    await client.query("INSERT INTO erp_branch VALUES ('a','sp','São Paulo','BR-SP'), ('a','mg','Minas Gerais','BR-MG'), ('b','sp','São Paulo','BR-SP')");
  });

  const risk = await transaction(db, client => createRisk(client, owner, draft, { people: [reviewer] }));
  const act = (actor, action, input) => transaction(db, client => applyRiskAction(client, actor, risk.id, action, input));
  assert.equal(risk.score, 12);
  assert.equal(risk.status, 'OPEN');
  assert.equal((await listRisks(db, { ...owner, role: 'controller' }, { status: 'OPEN' })).risks.length, 1);
  assert.equal((await listRisks(db, outsider)).risks.length, 0);
  await assert.rejects(getRisk(db, { ...reviewer, companyId: 'b' }, risk.id), { code: 'RISK_NOT_FOUND' });
  await assert.rejects(act(reviewer, 'close', { version: 1, note: 'Tentativa de encerramento' }), { code: 'RISK_INVALID_STATE' });
  await assert.rejects(act({ ...reviewer, id: 'unassigned' }, 'review', { version: 1, decision: 'approve', note: 'Tentativa' }),
    { code: 'RISK_ASSIGNMENT_REQUIRED' });
  const mitigating = await act(owner, 'mitigate', { version: 1, mitigation: 'Buscar fornecedor alternativo.' });
  assert.equal(mitigating.status, 'MITIGATING');
  await assert.rejects(act(owner, 'review', { version: 2, decision: 'approve', note: 'Tentativa' }), { code: 'RISK_ACCESS_DENIED' });
  const requested = await act(reviewer, 'review', { version: 2, decision: 'changes_requested', note: 'Inclua o critério de monitoração.' });
  assert.equal(requested.reviewDecision, 'changes_requested');
  await assert.rejects(act(reviewer, 'close', { version: 3, note: 'Tentativa de encerramento' }), { code: 'RISK_INVALID_STATE' });
  const adjusted = await act(owner, 'mitigate', { version: 3, mitigation: 'Confirmar semanalmente o prazo alternativo.' });
  assert.equal(adjusted.reviewDecision, null);
  const simultaneous = await Promise.allSettled([
    act(reviewer, 'review', { version: 4, decision: 'approve', note: 'Plano revisado.' }),
    act(reviewer, 'review', { version: 4, decision: 'approve', note: 'Plano revisado.' }),
  ]);
  assert.equal(simultaneous.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(simultaneous.find(result => result.status === 'rejected').reason.code, 'STALE_RISK_VERSION');
  const closed = await act(reviewer, 'close', { version: 5, note: 'Aceite interno da ação registrada.' });
  assert.equal(closed.status, 'CLOSED');
  assert.ok(closed.closedAt);
  await assert.rejects(act(owner, 'mitigate', { version: 6, mitigation: 'Tentativa após encerramento.' }), { code: 'RISK_INVALID_STATE' });
  const reopened = await act(reviewer, 'reopen', { version: 6, note: 'Houve nova ocorrência.' });
  assert.equal(reopened.status, 'MITIGATING');
  assert.equal(reopened.reviewDecision, null);
  assert.equal(reopened.closedAt, null);
  assert.equal(reopened.mitigation, adjusted.mitigation);
  const audited = await getRisk(db, owner, risk.id);
  assert.equal(audited.historyTruncated, false);
  assert.deepEqual(audited.history.map(item => [item.version, item.action, item.actorId]), [
    [7, 'reopen', reviewer.id], [6, 'close', reviewer.id], [5, 'review', reviewer.id], [4, 'mitigate', owner.id],
    [3, 'review', reviewer.id], [2, 'mitigate', owner.id], [1, 'create', owner.id],
  ]);
  assert.equal(audited.history[0].before.status, 'CLOSED');
  assert.equal(audited.history[0].after.status, 'MITIGATING');
  await assert.rejects(db.query('DELETE FROM erp_risk_event'), /append-only/);
});
