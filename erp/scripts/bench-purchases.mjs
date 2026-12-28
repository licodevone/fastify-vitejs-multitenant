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

const positional = [];
const limits = {};
const operationLimits = {};
const operationNames = { create: 'create', read: 'read', 'cross-scope': 'crossScope' };
let durationSeconds;
let seedPerBranch;
let configuredPoolSize;
for (const arg of process.argv.slice(2)) {
  if (!arg.startsWith('--')) {
    positional.push(arg);
    continue;
  }
  if (arg.startsWith('--duration-seconds=')) {
    if (durationSeconds !== undefined) throw new Error('Informe a duração apenas uma vez.');
    durationSeconds = integer(arg.slice('--duration-seconds='.length), 'Duração em segundos', 3600);
    continue;
  }
  if (arg.startsWith('--seed-per-branch=')) {
    if (seedPerBranch !== undefined) throw new Error('Informe a quantidade inicial por filial apenas uma vez.');
    seedPerBranch = integer(arg.slice('--seed-per-branch='.length), 'Compras iniciais por filial', 10000);
    continue;
  }
  if (arg.startsWith('--pool-size=')) {
    if (configuredPoolSize !== undefined) throw new Error('Informe o tamanho do pool apenas uma vez.');
    configuredPoolSize = integer(arg.slice('--pool-size='.length), 'Tamanho do pool', 32);
    continue;
  }
  const option = /^--max-(?:(create|read|cross-scope)-)?(p95|p99)-ms=([0-9]+(?:\.[0-9]{1,2})?)$/.exec(arg);
  if (!option) throw new Error('Use --duration-seconds, --seed-per-branch, --pool-size ou --max-[create-|read-|cross-scope-]p95-ms / p99-ms.');
  const [, operation, percentile, amount] = option;
  const selectedLimits = operation === undefined ? limits : (operationLimits[operationNames[operation]] ??= {});
  const metric = `${percentile}Ms`;
  const value = Number(amount);
  if (!Number.isFinite(value) || value <= 0 || Object.hasOwn(selectedLimits, metric)) {
    throw new Error('Informe um limite positivo e finito por operação e percentil, sem repetir a opção.');
  }
  selectedLimits[metric] = value;
}
if (positional.length > 4) throw new Error('Informe até quatro argumentos posicionais.');
const requests = integer(positional[0] ?? '100', 'Quantidade por fase', 1000);
const concurrency = integer(positional[1] ?? '8', 'Concorrência', 32);
const scenario = positional[2] ?? 'reference';
const rounds = integer(positional[3] ?? '1', 'Quantidade de rodadas', 100);
if (!['reference', 'mixed'].includes(scenario) || (scenario === 'mixed' && (requests < 12 || requests % 4))) {
  throw new Error('Use reference ou mixed. No modo mixed, informe pelo menos 12 operações em múltiplos de quatro.');
}
if (scenario === 'reference' && rounds !== 1) {
  throw new Error('O ensaio com várias rodadas requer o modo mixed.');
}
if (scenario === 'reference' && (Object.keys(limits).length || Object.keys(operationLimits).length)) {
  throw new Error('Os limites por rodada requerem o modo mixed.');
}
if (durationSeconds !== undefined && (scenario !== 'mixed' || positional.length === 4)) {
  throw new Error('A duração requer o modo mixed e substitui a quantidade de rodadas.');
}
if (seedPerBranch !== undefined && scenario !== 'mixed') {
  throw new Error('A quantidade inicial por filial requer o modo mixed.');
}
const poolSize = configuredPoolSize ?? 8;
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

const createPayload = { supplier: 'Fornecedor sintético', items: [{ sku: 'FILTRO-001', quantity: 10, unitPriceMinor: 2500 }] };

async function requesterCookie(personaId) {
  const session = await app.inject({ method: 'POST', url: '/api/session', payload: { personaId } });
  if (session.statusCode !== 200) throw new Error(`Sessão do piloto indisponível (HTTP ${session.statusCode}).`);
  return session.headers['set-cookie'].split(';')[0];
}

async function createPurchase(cookie, key) {
  const response = await app.inject({
    method: 'POST', url: '/api/purchases', headers: { cookie, 'idempotency-key': key }, payload: createPayload,
  });
  return response.statusCode === 201 ? { id: response.json().purchase.id } : { error: `HTTP ${response.statusCode}` };
}

async function readPurchase(cookie, id, expectedStatus) {
  const response = await app.inject({ method: 'GET', url: `/api/purchases/${id}`, headers: { cookie } });
  if (response.statusCode !== expectedStatus) return { error: `HTTP ${response.statusCode}` };
  if (expectedStatus === 200 && response.json().purchase.id !== id) return { error: 'identificador inesperado' };
  return {};
}

async function mixedRound(branches, createdIds, round) {
  const groupSize = 4;
  const groups = requests / groupSize;
  const operations = ['create', 'create', 'read', 'crossScope'];
  const benchmark = await phase(requests, async index => {
    const group = Math.floor(index / groupSize);
    const branchIndex = group % branches.length;
    const branch = branches[branchIndex];
    const groupWithinBranch = Math.floor(group / branches.length);
    const operation = operations[index % groupSize];
    if (operation === 'create') return createPurchase(branch.cookie, `benchmark-mixed-${round}-${groupWithinBranch}`);
    const seedIndex = (round - 1 + groupWithinBranch) % branch.seedIds.length;
    if (operation === 'read') return readPurchase(branch.cookie, branch.seedIds[seedIndex], 200);
    const peerOffset = 1 + groupWithinBranch % (branches.length - 1);
    return readPurchase(branch.cookie, branches[(branchIndex + peerOffset) % branches.length].seedIds[seedIndex], 404);
  });

  const verificationStart = performance.now();
  let checkedPairs = 0;
  let invalidPairs = 0;
  for (let group = 0; group < groups; group++) {
    branches[group % branches.length].expectedPurchases++;
    const [first, repeated] = benchmark.results.slice(group * groupSize, group * groupSize + 2);
    if (!first.id || first.id !== repeated.id || createdIds.has(first.id)) invalidPairs++;
    else {
      checkedPairs++;
      createdIds.add(first.id);
    }
  }

  const { rows } = await pool.query(`SELECT purchase.company_id AS "companyId", purchase.branch_id AS "branchId",
      count(*)::int AS purchases, coalesce(sum(audit.entries), 0)::int AS "auditCreateActions",
      count(*) FILTER (WHERE audit.entries IS DISTINCT FROM 1)::int AS "ordersWithIncorrectAudit"
    FROM erp_purchase purchase LEFT JOIN (
      SELECT purchase_id, count(*) AS entries FROM erp_purchase_action WHERE action = 'create' GROUP BY purchase_id
    ) audit ON audit.purchase_id = purchase.id GROUP BY purchase.company_id, purchase.branch_id`);
  const branchResults = branches.map(({ companyId, branchId, expectedPurchases }) => ({
    expectedPurchases,
    ...rows.find(row => row.companyId === companyId && row.branchId === branchId),
    companyId, branchId,
  }));
  const byOperation = Object.fromEntries([...new Set(operations)].map(operation => [operation, metrics({
    results: benchmark.results.filter((_, index) => operations[index % groupSize] === operation),
    elapsedMs: benchmark.elapsedMs,
  })]));
  const mixed = metrics(benchmark);
  const verified = !mixed.errors && !invalidPairs && rows.length === branches.length && branchResults.every(branch =>
    branch.purchases === branch.expectedPurchases && branch.auditCreateActions === branch.expectedPurchases
    && branch.ordersWithIncorrectAudit === 0);
  const result = { mixed, byOperation, idempotency: { checkedPairs, invalidPairs }, branches: branchResults };
  return { result, verified, verificationMs: Number((performance.now() - verificationStart).toFixed(2)) };
}

async function mixedScenario(environment) {
  const branches = await Promise.all([
    ['horizonte', 'horizonte-sp'], ['horizonte', 'horizonte-mg'], ['vertice', 'vertice-pr'],
  ].map(async ([companyId, branchId]) => ({ companyId, branchId,
    cookie: await requesterCookie(`${branchId}-requester`), seedIds: [], expectedPurchases: seedPerBranch ?? 1 })));
  const seededPurchases = (seedPerBranch ?? 1) * branches.length;
  const seed = await phase(seededPurchases, index => createPurchase(branches[index % branches.length].cookie,
    `benchmark-seed-${Math.floor(index / branches.length)}`));
  const createdIds = new Set();
  for (const [index, { id, error }] of seed.results.entries()) {
    const branch = branches[index % branches.length];
    if (!id || createdIds.has(id)) throw new Error(`Falha na carga inicial de ${branch.branchId} (${error ?? 'identificador ausente ou repetido'}).`);
    branch.seedIds.push(id);
    createdIds.add(id);
  }
  const elapsedStart = performance.now();
  const deadline = durationSeconds === undefined ? null : elapsedStart + durationSeconds * 1000;
  const history = [];
  let targetReached = false;
  for (let round = 1; ; round++) {
    const { result, verified, verificationMs } = await mixedRound(branches, createdIds, round);
    history.push({ round, ...result, verified, verificationMs });
    if (!verified) {
      process.exitCode = 1;
      break;
    }
    targetReached = deadline === null ? round === rounds : performance.now() >= deadline;
    if (targetReached) break;
  }
  const { mixed, byOperation, idempotency, branches: branchResults } = history[0];
  const report = deadline === null && rounds === 1 ? { scenario, environment, mixed, byOperation, seededPurchases, idempotency, branches: branchResults } : {
    scenario, environment, seededPurchases,
    ...(deadline === null ? { requestedRounds: rounds } : {
      requestedDurationSeconds: durationSeconds,
      requests: history.reduce((total, round) => total + round.mixed.requests, 0),
    }),
    completedRounds: history.length,
    elapsedMs: Number((performance.now() - elapsedStart).toFixed(2)),
    verified: targetReached,
    rounds: history,
  };
  if (seedPerBranch !== undefined) report.seed = { purchasesPerBranch: seedPerBranch, ...metrics(seed) };
  const hasOperationLimits = Object.keys(operationLimits).length > 0;
  if (Object.keys(limits).length || hasOperationLimits) {
    const violations = history.flatMap(({ round, mixed, byOperation }) => {
      const failed = (measurements, thresholds) => Object.entries(thresholds)
        .filter(([metric, limitMs]) => measurements[metric] > limitMs)
        .map(([metric, limitMs]) => ({ round, metric, observedMs: measurements[metric], limitMs }));
      return [...failed(mixed, limits), ...Object.entries(operationLimits).flatMap(([operation, thresholds]) =>
        failed(byOperation[operation], thresholds).map(violation => ({ operation, ...violation })))];
    });
    const passed = targetReached && violations.length === 0;
    report.acceptance = { limits, ...(hasOperationLimits ? { operationLimits } : {}), passed, violations };
    if (!passed) process.exitCode = 1;
  }
  console.log(JSON.stringify(report, null, 2));
}

async function referenceScenario(environment) {
  const cookie = await requesterCookie('horizonte-sp-requester');
  const creation = await phase(requests, index => createPurchase(cookie, `benchmark-${index}`));
  const ids = creation.results.flatMap(result => result.id ? [result.id] : []);
  const reading = ids.length ? await phase(requests, index => readPurchase(cookie, ids[index % ids.length], 200)) : null;
  const { rows: [{ purchases, audit }] } = await pool.query(
    `SELECT (SELECT count(*) FROM erp_purchase)::int AS purchases,
            (SELECT count(*) FROM erp_purchase_action WHERE action = 'create')::int AS audit`,
  );
  const result = {
    environment, create: metrics(creation), read: reading ? metrics(reading) : null,
    persistedPurchases: purchases, auditCreateActions: audit,
  };
  console.log(JSON.stringify(result, null, 2));
  if (result.create.errors || !result.read || result.read.errors || purchases !== requests || audit !== requests) {
    process.exitCode = 1;
  }
}

try {
  await setup.query(`CREATE SCHEMA ${schema}`);
  createdSchema = true;
  await migrate(pool);
  const { rows: [{ server_version: postgres }] } = await pool.query('SHOW server_version');
  app = buildApp({ pool });
  const environment = { platform: platform(), arch: arch(), logicalCpus: cpus().length, cpu: cpus()[0]?.model,
    node: process.versions.node, postgres, concurrency, poolSize };
  if (scenario === 'mixed') await mixedScenario(environment);
  else await referenceScenario(environment);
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
