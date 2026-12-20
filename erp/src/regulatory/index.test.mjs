import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { actOnRegulatoryChange, createRegulatoryChange, getRegulatoryChange, listRegulatoryChanges } from './index.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
test('mudança por filial preserva revisões, evidências e papéis segregados', { skip: !url }, async t => {
  const schema = `erp_regulatory_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', './024-regulatory-changes.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('external','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG'),
      ('external','main','Externa','BR-SP');`);
  const analyst = { id: 'analyst', role: 'regulatory_analyst', companyId: 'co', branchId: 'main' };
  const reviewer = { ...analyst, id: 'reviewer', role: 'regulatory_reviewer' };
  const release = { ...analyst, id: 'release', role: 'regulatory_release' };
  const other = { ...analyst, branchId: 'other' };
  const external = { ...analyst, companyId: 'external' };
  const entry = { title: 'Norma de exemplo', jurisdiction: 'br-sp', effectiveDate: '2027-03-01',
    sourceUrl: 'HTTPS://example.invalid/norma?versao=2', impact: 'Rever o processo local de conferência' };
  const create = (actor, payload = entry) => transaction(db, client => createRegulatoryChange(client, actor, payload));
  await assert.rejects(create(reviewer), { code: 'REGULATORY_ACCESS_DENIED' });
  for (const sourceUrl of ['http://example.invalid', 'https:example.invalid', 'https:///example.invalid',
    'https://user:password@example.invalid/ato', 'https://@example.invalid/', 'https://example.invalid/a b',
    'https://example.invalid\\pasta', 'javascript:alert(0)']) {
    await assert.rejects(create(analyst, { ...entry, sourceUrl }), { code: 'INVALID_REGULATORY_SOURCE' });
  }
  const draft = await create(analyst);
  assert.equal(draft.jurisdiction, 'BR-SP');
  assert.equal(draft.sourceUrl, 'https://example.invalid/norma?versao=2');
  assert.equal(draft.status, 'DRAFT');
  assert.deepEqual(await listRegulatoryChanges(db, other), []);
  assert.deepEqual(await listRegulatoryChanges(db, external), []);
  await assert.rejects(getRegulatoryChange(db, other, draft.id), { code: 'REGULATORY_CHANGE_NOT_FOUND' });

  const act = (actor, action, payload = {}) => transaction(db, client =>
    actOnRegulatoryChange(client, actor, draft.id, action, { reason: 'Revisão de teste', ...payload }));
  await assert.rejects(act(analyst, 'simulate', { evidenceReference: 'SIM-01' }), { code: 'REGULATORY_STATE_CONFLICT' });
  await assert.rejects(act(analyst, 'prepare'), { code: 'INVALID_REGULATORY_INPUT' });
  await assert.rejects(act(analyst, 'revise', { jurisdiction: 'BR-SP' }), { code: 'INVALID_REGULATORY_INPUT' });
  const concurrent = await Promise.allSettled(['PREP-01', 'PREP-02'].map(evidenceReference => act(analyst, 'prepare', { evidenceReference })));
  assert.equal(concurrent.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(concurrent.find(result => result.status === 'rejected').reason.code, 'REGULATORY_STATE_CONFLICT');
  await act(analyst, 'simulate', { evidenceReference: 'SIM-01' });
  await act(analyst, 'submit');
  await assert.rejects(act({ ...reviewer, id: analyst.id }, 'approve'), { code: 'REGULATORY_SEGREGATION_REQUIRED' });
  assert.equal((await act(reviewer, 'request_changes')).status, 'DRAFT');
  const revision = await act(analyst, 'revise', { impact: 'Incluir o tratamento de documentos rejeitados' });
  assert.equal(revision.history.at(-1).details.before.impact, entry.impact);
  assert.equal(revision.history.at(-1).details.after.impact, revision.impact);
  await assert.rejects(act(reviewer, 'approve'), { code: 'REGULATORY_STATE_CONFLICT' });
  await act(analyst, 'prepare', { evidenceReference: 'PREP-NOVA' });
  await act({ ...analyst, id: 'simulator' }, 'simulate', { evidenceReference: 'SIM-02' });
  await act(analyst, 'submit');
  await assert.rejects(act({ ...reviewer, id: 'simulator' }, 'approve'), { code: 'REGULATORY_SEGREGATION_REQUIRED' });
  assert.equal((await act(reviewer, 'approve')).status, 'APPROVED');
  await assert.rejects(act({ ...release, id: reviewer.id }, 'record_activation', { evidenceReference: 'CHANGE-001' }),
    { code: 'REGULATORY_SEGREGATION_REQUIRED' });
  const registered = await act(release, 'record_activation', { evidenceReference: 'CHANGE-001' });
  assert.equal(registered.status, 'ACTIVATION_RECORDED');
  assert.equal(registered.history.at(-1).evidenceReference, 'CHANGE-001');
  assert.deepEqual(registered.history.map(row => row.action),
    ['create', 'prepare', 'simulate', 'submit', 'request_changes', 'revise', 'prepare', 'simulate', 'submit', 'approve', 'record_activation']);
  await assert.rejects(act(release, 'record_activation', { evidenceReference: 'CHANGE-002' }), { code: 'REGULATORY_STATE_CONFLICT' });
});
