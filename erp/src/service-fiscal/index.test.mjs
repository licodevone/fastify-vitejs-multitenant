import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { actOnServiceFiscalDraft, createServiceFiscalDraft, createServiceFiscalProfile, listServiceFiscalRegistry } from './index.mjs';

const url = process.env.ERP_TEST_DATABASE_URL;
test('simulação de serviços fixa versão municipal, cliente de cadastro e trilha de revisão', { skip: !url }, async t => {
  const schema = `erp_service_fiscal_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const db = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  for (const file of ['../platform/001-initial.sql', '../master-data/005-master-data.sql', './028-service-fiscal-drafts.sql']) {
    await db.query(await readFile(new URL(file, import.meta.url), 'utf8'));
  }
  await db.query(`INSERT INTO erp_company VALUES ('co','Empresa'), ('other','Outra empresa');
    INSERT INTO erp_branch VALUES ('co','main','Matriz','BR-SP'), ('co','other','Filial','BR-MG'), ('other','main','Matriz','BR-SP');`);
  const [customerId, externalId] = [randomUUID(), randomUUID()];
  await db.query(`INSERT INTO erp_partner (id, company_id, name, tax_id, kind) VALUES
    ($1, 'co', 'Cliente de teste', '04252011000110', 'customer'), ($2, 'other', 'Externo', '04252011000110', 'customer')`,
  [customerId, externalId]);
  const biller = { companyId: 'co', branchId: 'main', id: 'billing', role: 'billing' };
  const reviewer = { ...biller, id: 'reviewer', role: 'fiscal_reviewer' };
  const external = { ...reviewer, companyId: 'other' };
  const remote = { ...reviewer, branchId: 'other' };
  const profileInput = { municipalityCode: '3550308', municipalityName: 'São Paulo', authorityLabel: 'Referência de teste',
    integrationModel: 'NATIONAL_SANDBOX' };
  const register = (actor, profile) => transaction(db, client => createServiceFiscalProfile(client, actor, profile));
  const create = (actor, payload) => transaction(db, client => createServiceFiscalDraft(client, actor, payload));
  const act = (actor, id, action) => transaction(db, client =>
    actOnServiceFiscalDraft(client, actor, id, action, { reason: 'Revisão interna da simulação' }));

  await assert.rejects(register(biller, profileInput), { code: 'SERVICE_FISCAL_ACCESS_DENIED' });
  await assert.rejects(register(reviewer, { ...profileInput, municipalityCode: '123' }), { code: 'INVALID_SERVICE_FISCAL_PROFILE' });
  await assert.rejects(register(reviewer, { ...profileInput, integrationModel: 'PRODUCTION' }), { code: 'INVALID_SERVICE_FISCAL_PROFILE' });
  const [first, second] = (await Promise.all([register(reviewer, profileInput), register(reviewer, profileInput)]))
    .sort((left, right) => left.version - right.version);
  assert.deepEqual([first.version, second.version], [1, 2]);
  const input = { profileId: second.id, customerId, reference: 'SERV-01', description: 'Serviço fictício',
    performedOn: '2026-12-20', amountMinor: Number.MAX_SAFE_INTEGER };
  await assert.rejects(create(biller, { ...input, profileId: first.id }), { code: 'SERVICE_FISCAL_PROFILE_STALE' });
  await assert.rejects(create({ ...biller, branchId: 'other' }, input), { code: 'SERVICE_FISCAL_PROFILE_NOT_FOUND' });
  await assert.rejects(create(biller, { ...input, customerId: externalId }), { code: 'SERVICE_FISCAL_CUSTOMER_UNAVAILABLE' });
  await assert.rejects(create(biller, { ...input, environment: 'production' }), { code: 'INVALID_SERVICE_FISCAL_FIELDS' });

  const attempts = await Promise.allSettled([create(biller, input), create(biller, { ...input, reference: 'serv-01' })]);
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(attempts.find(result => result.status === 'rejected').reason.code, 'SERVICE_FISCAL_DUPLICATE_REFERENCE');
  const draft = attempts.find(result => result.status === 'fulfilled').value;
  assert.equal(draft.customer.taxId, '04252011000110');
  assert.equal(draft.amountMinor, Number.MAX_SAFE_INTEGER);
  assert.equal(draft.environment, 'sandbox');
  assert.equal(draft.verification, 'unverified');
  assert.equal(draft.profile.version, 2);
  assert.deepEqual(await listServiceFiscalRegistry(db, external), { profiles: [], drafts: [] });
  assert.deepEqual(await listServiceFiscalRegistry(db, remote), { profiles: [], drafts: [] });
  await assert.rejects(act({ ...reviewer, id: biller.id }, draft.id, 'ready'), { code: 'SERVICE_FISCAL_SEGREGATION' });
  const ready = await act(reviewer, draft.id, 'ready');
  assert.equal(ready.status, 'READY');
  assert.equal(ready.verification, 'unverified');
  assert.deepEqual(ready.profile, draft.profile);
  assert.equal((await act(reviewer, draft.id, 'cancel')).reviewedBy, reviewer.id);

  const staleProfile = await create(biller, { ...input, reference: 'SERV-02' });
  const third = await register(reviewer, { ...profileInput, integrationModel: 'MUNICIPAL_SANDBOX' });
  await assert.rejects(act(reviewer, staleProfile.id, 'ready'), { code: 'SERVICE_FISCAL_PROFILE_STALE' });
  assert.equal((await act(reviewer, staleProfile.id, 'cancel')).status, 'CANCELLED');
  const staleCustomer = await create(biller, { ...input, profileId: third.id, reference: 'SERV-03' });
  await db.query('UPDATE erp_partner SET version = 2 WHERE id = $1', [customerId]);
  await assert.rejects(act(reviewer, staleCustomer.id, 'ready'), { code: 'SERVICE_FISCAL_CUSTOMER_STALE' });
});
