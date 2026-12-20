import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { actOnRolloutWave, createRolloutWave, getRolloutWave, listRolloutWaves, ROLLOUT_CRITERIA } from './index.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
test('onda exige evidências, mantém escopo e separa decisões do planejamento', { skip: !url }, async t => {
  const schema = `erp_rollout_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', './029-rollout-waves.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('external','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG'),
      ('external','main','Externa','BR-SP');`);
  const planner = { id: 'planner', role: 'rollout_planner', companyId: 'co', branchId: 'main' };
  const assistant = { ...planner, id: 'planning-assistant' };
  const approver = { ...planner, id: 'approver', role: 'rollout_approver' };
  const other = { ...planner, branchId: 'other' };
  const external = { ...planner, companyId: 'external' };
  const input = { name: 'Primeira onda', plannedStartDate: '2027-02-05' };
  const create = (actor, payload = input) => transaction(db, client => createRolloutWave(client, actor, payload));
  await assert.rejects(create(approver), { code: 'ROLLOUT_ACCESS_DENIED' });
  await assert.rejects(create(planner, { ...input, plannedStartDate: '2027-02-30' }), { code: 'INVALID_ROLLOUT_DATE' });
  const draft = await create(planner);
  assert.deepEqual(draft.checklist.map(({ criterion }) => criterion), ROLLOUT_CRITERIA);
  assert.ok(draft.checklist.every(item => item.evidenceReference === null));
  assert.equal(draft.plannedStartDate, '2027-02-05');
  assert.deepEqual(await listRolloutWaves(db, other), []);
  assert.deepEqual(await listRolloutWaves(db, external), []);
  await assert.rejects(getRolloutWave(db, other, draft.id), { code: 'ROLLOUT_WAVE_NOT_FOUND' });

  const act = (actor, action, fields = {}) => transaction(db, client =>
    actOnRolloutWave(client, actor, draft.id, action, { reason: 'Evidência da onda piloto', ...fields }));
  await assert.rejects(act(approver, 'start'), { code: 'ROLLOUT_STATE_CONFLICT' });
  await assert.rejects(act(approver, 'approve'), { code: 'ROLLOUT_CHECKLIST_INCOMPLETE' });
  await assert.rejects(act({ ...approver, id: planner.id }, 'approve'), { code: 'ROLLOUT_SEGREGATION_REQUIRED' });
  await assert.rejects(act(planner, 'record_evidence', { criterion: 'UNSUPPORTED', evidenceReference: 'R-1' }),
    { code: 'INVALID_ROLLOUT_CRITERION' });
  for (const criterion of ROLLOUT_CRITERIA) {
    await act(assistant, 'record_evidence', { criterion, evidenceReference: `REF-${criterion}` });
  }
  await assert.rejects(act({ ...approver, id: assistant.id }, 'approve'), { code: 'ROLLOUT_SEGREGATION_REQUIRED' });
  const race = await Promise.allSettled([1, 2].map(() => act(approver, 'approve')));
  assert.equal(race.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(race.find(result => result.status === 'rejected').reason.code, 'ROLLOUT_STATE_CONFLICT');
  assert.equal((await act(approver, 'start')).status, 'IN_PROGRESS');
  await assert.rejects(act(planner, 'clear_evidence', { criterion: 'ROLLBACK' }), { code: 'ROLLOUT_STATE_CONFLICT' });
  assert.equal((await act(approver, 'pause')).status, 'PAUSED');
  await assert.rejects(act(approver, 'conclude'), { code: 'ROLLOUT_STATE_CONFLICT' });
  await act(planner, 'clear_evidence', { criterion: 'ROLLBACK' });
  await assert.rejects(act(approver, 'resume'), { code: 'ROLLOUT_CHECKLIST_INCOMPLETE' });
  await act(planner, 'record_evidence', { criterion: 'ROLLBACK', evidenceReference: 'REF-ROLLBACK-2' });
  assert.equal((await act(approver, 'resume')).status, 'IN_PROGRESS');
  const concluded = await act(approver, 'conclude');
  assert.equal(concluded.status, 'CONCLUDED');
  const removed = concluded.history.find(item => item.action === 'clear_evidence');
  assert.equal(removed.criterion, 'ROLLBACK');
  assert.equal(removed.previousEvidenceReference, 'REF-ROLLBACK');
  assert.equal(removed.evidenceReference, null);
  assert.equal(concluded.checklist.at(-1).evidenceReference, 'REF-ROLLBACK-2');
  await assert.rejects(act(approver, 'resume'), { code: 'ROLLOUT_STATE_CONFLICT' });
});
