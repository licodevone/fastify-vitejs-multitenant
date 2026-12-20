import { randomUUID } from 'node:crypto';
import { arch, cpus, platform } from 'node:os';
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import { buildApp } from '../src/app.mjs';
import { migrate } from '../src/platform/store.mjs';

const url = new URL(process.env.ERP_TEST_DATABASE_URL ?? 'about:blank');
if (!['postgresql:', 'postgres:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  || !/^\/(erp_local|erp_ci|[a-z][a-z0-9_]*_test)$/.test(url.pathname)) {
  throw new Error('Defina ERP_TEST_DATABASE_URL para um PostgreSQL local dedicado a testes.');
}

function integer(value, option, maximum) {
  if (!/^[1-9][0-9]*$/.test(value) || Number(value) > maximum) {
    throw new Error(`${option} deve ser um inteiro entre 1 e ${maximum}.`);
  }
  return Number(value);
}

const requests = integer(process.argv[2] ?? '100', 'Quantidade por fase', 1000);
const concurrency = integer(process.argv[3] ?? '8', 'Concorrência', 32);
const poolSize = 8;
const schema = `erp_bench_${randomUUID().replaceAll('-', '')}`;
const setup = new pg.Pool({ connectionString: url.href, max: 1 });
const pool = new pg.Pool({ connectionString: url.href, options: `-c search_path=${schema}`, max: poolSize });
let app;
let createdSchema = false;

async function phase(count, action) {
  let current = 0;
  const results = new Array(count);
  const phaseStart = performance.now();
  async function worker() {
    while (current < count) {
      const index = current++;
      const start = performance.now();
      try {
        results[index] = { ...(await action(index)), ms: performance.now() - start };
      } catch {
        results[index] = { error: 'excecao', ms: performance.now() - start };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, count) }, worker));
  return { results, elapsedMs: performance.now() - phaseStart };
}

function metrics({ results, elapsedMs }) {
  const times = results.map(result => result.ms).sort((a, b) => a - b);
  const rounded = number => Number(number.toFixed(2));
  const percentile = percentile => rounded(times[Math.ceil((percentile / 100) * times.length) - 1]);
  const errors = results.flatMap(result => result.error ? [result.error] : []);
  return {
    requests: results.length, p50Ms: percentile(50), p95Ms: percentile(95), p99Ms: percentile(99), maxMs: percentile(100),
    elapsedMs: rounded(elapsedMs), requestsPerSecond: rounded(results.length / (elapsedMs / 1000)),
    errors: errors.length, errorTypes: [...new Set(errors)],
  };
}

try {
  await setup.query(`CREATE SCHEMA ${schema}`);
  createdSchema = true;
  await migrate(pool);
  const { rows: [{ server_version: postgres }] } = await pool.query('SHOW server_version');
  app = buildApp({ pool });
  const session = await app.inject({ method: 'POST', url: '/api/session', payload: { personaId: 'horizonte-sp-requester' } });
  if (session.statusCode !== 200) throw new Error(`Sessão do piloto indisponível (HTTP ${session.statusCode}).`);
  const cookie = session.headers['set-cookie'].split(';')[0];

  const creation = await phase(requests, async index => {
    const response = await app.inject({
      method: 'POST', url: '/api/purchases',
      headers: { cookie, 'idempotency-key': `benchmark-${index}` },
      payload: { supplier: 'Fornecedor sintético', items: [{ sku: 'FILTRO-001', quantity: 10, unitPriceMinor: 2500 }] },
    });
    return response.statusCode === 201 ? { id: response.json().purchase.id } : { error: `HTTP ${response.statusCode}` };
  });
  const ids = creation.results.flatMap(result => result.id ? [result.id] : []);
  const reading = ids.length ? await phase(requests, async index => {
    const id = ids[index % ids.length];
    const response = await app.inject({ method: 'GET', url: `/api/purchases/${id}`, headers: { cookie } });
    return response.statusCode !== 200 ? { error: `HTTP ${response.statusCode}` }
      : response.json().purchase.id !== id ? { error: 'identificador inesperado' } : {};
  }) : null;

  const { rows: [{ purchases, audit }] } = await pool.query(
    `SELECT (SELECT count(*) FROM erp_purchase)::int AS purchases,
            (SELECT count(*) FROM erp_purchase_action WHERE action = 'create')::int AS audit`,
  );
  const result = {
    environment: { platform: platform(), arch: arch(), logicalCpus: cpus().length, cpu: cpus()[0]?.model,
      node: process.versions.node, postgres, concurrency, poolSize },
    create: metrics(creation),
    read: reading ? metrics(reading) : null,
    persistedPurchases: purchases,
    auditCreateActions: audit,
  };
  console.log(JSON.stringify(result, null, 2));
  if (result.create.errors || !result.read || result.read.errors || purchases !== requests || audit !== requests) {
    process.exitCode = 1;
  }
} finally {
  try {
    if (app) await app.close();
  } finally {
    try {
      await pool.end();
      if (createdSchema) await setup.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await setup.end();
    }
  }
}
