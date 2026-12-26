import { randomUUID } from 'node:crypto';

const windowMs = 5 * 60 * 1000;
const retryMs = 30 * 1000;
export const operationalErrorAlert = Object.freeze({
  minimumRequests: 10,
  minimumFailures: 5,
  failureRateDenominator: 5,
  referencePrefix: 'AUTO-HTTP-5XX:',
  creator: 'system:http-5xx',
});

export function createOperationalErrorDetector(pool, { now = Date.now } = {}) {
  const samples = new Map();
  let period;

  async function observe(actor, path, status) {
    if (!actor?.companyId || !actor.branchId || !path?.startsWith('/api/') || path.startsWith('/api/ops/')
      || path === '/api/session' || !Number.isInteger(status) || !(status >= 200 && status < 400 || status >= 500 && status < 600)) return false;
    const instant = now();
    const startOfWindow = Math.floor(instant / windowMs) * windowMs;
    if (period !== startOfWindow) {
      samples.clear();
      period = startOfWindow;
    }

    const { companyId, branchId } = actor;
    const key = JSON.stringify([companyId, branchId]);
    const sample = samples.get(key) ?? { requests: 0, failures: 0, state: 'monitoring', retryAt: 0 };
    samples.set(key, sample);
    sample.requests += 1;
    if (status >= 500) sample.failures += 1;
    const { minimumRequests, minimumFailures, failureRateDenominator, referencePrefix, creator } = operationalErrorAlert;
    if (sample.state !== 'monitoring' || sample.retryAt > instant || sample.requests < minimumRequests
      || sample.failures < minimumFailures || sample.failures * failureRateDenominator < sample.requests) return false;

    sample.state = 'writing';
    const windowStart = new Date(startOfWindow).toISOString();
    const reference = `${referencePrefix}${windowStart}`;
    const summary = `${sample.failures} respostas 5xx em ${sample.requests} respostas operacionais na janela iniciada em ${windowStart}.`;
    try {
      const { rowCount } = await pool.query(`INSERT INTO erp_operational_alert
        (id, company_id, branch_id, reference, category, severity, summary, evidence_reference, created_by)
        VALUES ($1, $2, $3, $4, 'HTTP', 'HIGH', $5, $4, $6)
        ON CONFLICT (company_id, branch_id, lower(reference)) DO NOTHING`,
      [randomUUID(), companyId, branchId, reference, summary, creator]);
      sample.state = 'recorded';
      return rowCount === 1;
    } catch {
      // Alert persistence must not disrupt the operation being observed.
      sample.state = 'monitoring';
      sample.retryAt = now() + retryMs;
      return false;
    }
  }

  return { observe };
}
