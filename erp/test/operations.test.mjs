import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildApp } from '../src/app.mjs';

test('métricas técnicas exigem perfil próprio e usam padrões de rota em vez de URLs', async t => {
  const app = buildApp({ pool: { query: async () => { throw Object.assign(new Error('internal-host'), { code: 'ECONNREFUSED' }); } } });
  t.after(() => app.close());
  const health = await app.inject('/api/health');
  assert.equal(health.statusCode, 503);
  assert.deepEqual(health.json(), { status: 'unavailable', mode: 'demo' });
  assert.ok(health.headers['x-request-id']);
  const anonymous = await app.inject('/api/ops/metrics');
  assert.equal(anonymous.statusCode, 401);
  async function authenticate(role) {
    const res = await app.inject({ method: 'POST', url: '/api/session', payload: { personaId: `horizonte-sp-${role}` } });
    assert.equal(res.statusCode, 200);
    return res.headers['set-cookie'].split(';')[0];
  }
  const requester = await authenticate('requester');
  const id = 'uuid-que-nao-pode-aparecer';
  const purchase = await app.inject({ url: `/api/purchases/${id}`, headers: { cookie: requester } });
  assert.equal(purchase.statusCode, 404);
  assert.equal((await app.inject({ url: '/api/ops/metrics', headers: { cookie: requester } })).statusCode, 403);
  const operator = await authenticate('operations');
  assert.equal((await app.inject({ url: '/api/purchases', headers: { cookie: operator } })).statusCode, 403);
  const report = await app.inject({ url: '/api/ops/metrics', headers: { cookie: operator } });
  assert.equal(report.statusCode, 200);
  assert.doesNotMatch(report.payload, /uuid-que-nao-pode-aparecer|internal-host/);
  const { routes } = report.json();
  assert.equal(routes.find(route => route.path === '/api/health').serverErrors, 1);
  assert.equal(routes.find(route => route.path === '/api/purchases/:id').clientErrors, 1);
  assert.ok(routes.every(route => route.path !== '/api/ops/metrics'));
});
