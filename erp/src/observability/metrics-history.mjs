import { randomUUID } from 'node:crypto';
import { isBusinessDate } from '../platform/business-date.mjs';
import { fail } from '../platform/errors.mjs';
import { operationalErrorAlert } from './detection.mjs';

const bucketMinutes = 5;
const bucketMs = bucketMinutes * 60 * 1000;
const flushMs = 15 * 1000;
const cleanupMs = 60 * 60 * 1000;
const cleanupLimit = 4096;
const maxBufferedBuckets = 2048;
const defaultRetentionDays = 7;
const maxRetentionDays = 30;
const failureStreakLimit = 20;
const coverageGapLimit = 20;
const httpAlertCoverageLimit = 20;
const capacityDetailLimit = 20;

export function createOperationalMetricsHistory(pool, { now = Date.now, retentionDays = defaultRetentionDays } = {}) {
  if (typeof retentionDays === 'string' && /^[1-9]\d?$/.test(retentionDays)) retentionDays = Number(retentionDays);
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > maxRetentionDays) {
    throw new Error(`ERP_METRICS_RETENTION_DAYS deve ser um inteiro entre 1 e ${maxRetentionDays}.`);
  }
  const maxHours = retentionDays * 24;
  const source = randomUUID();
  const samples = new Map();
  let inFlight;
  let nextCleanup = now();
  let closed = false;

  function observe(actor, path, status) {
    if (closed || !actor?.companyId || !actor.branchId || !path?.startsWith('/api/') || path.startsWith('/api/ops/')
      || path === '/api/session' || !Number.isInteger(status) || status < 200 || status >= 600) return;
    const start = Math.floor(now() / bucketMs) * bucketMs;
    const key = JSON.stringify([actor.companyId, actor.branchId, start]);
    let sample = samples.get(key);
    if (!sample) {
      if (samples.size >= maxBufferedBuckets) return;
      sample = { company: actor.companyId, branch: actor.branchId, start, requests: 0, clientErrors: 0, serverErrors: 0, persisted: 0 };
      samples.set(key, sample);
    }
    sample.requests += 1;
    if (status >= 500) sample.serverErrors += 1;
    else if (status >= 400) sample.clientErrors += 1;
  }

  async function persist() {
    const instant = now();
    const closedBefore = Math.floor(instant / bucketMs) * bucketMs;
    const firstRetained = closedBefore - maxHours * cleanupMs;
    for (const [key, sample] of samples) {
      if (sample.start < firstRetained || sample.start < closedBefore && sample.requests === sample.persisted) samples.delete(key);
    }
    const observations = [...samples.values()].filter(sample => sample.requests !== sample.persisted)
      .map(sample => ({ sample, payload: { company: sample.company, branch: sample.branch, start: new Date(sample.start).toISOString(),
        requests: sample.requests, client_errors: sample.clientErrors, server_errors: sample.serverErrors } }));
    if (observations.length) {
      await pool.query(`INSERT INTO erp_operational_metric_sample
        (company_id, branch_id, window_start, source_id, request_count, client_error_count, server_error_count)
        SELECT company, branch, start, $2, requests, client_errors, server_errors
        FROM jsonb_to_recordset($1) AS bucket(company text, branch text, start timestamptz, requests bigint, client_errors bigint, server_errors bigint)
        ON CONFLICT (company_id, branch_id, window_start, source_id) DO UPDATE SET
          request_count = excluded.request_count, client_error_count = excluded.client_error_count, server_error_count = excluded.server_error_count
        WHERE excluded.request_count > erp_operational_metric_sample.request_count`, [JSON.stringify(observations.map(row => row.payload)), source]);
      for (const { sample, payload } of observations) sample.persisted = payload.requests;
    }
    if (instant >= nextCleanup) {
      const { rowCount } = await pool.query(`WITH expired AS (
        SELECT ctid FROM erp_operational_metric_sample
        WHERE window_start < date_bin(interval '5 minutes', now() - ($2::integer * interval '1 hour'), '2000-01-01 UTC'::timestamptz)
        ORDER BY window_start LIMIT $1 FOR UPDATE SKIP LOCKED
      ) DELETE FROM erp_operational_metric_sample sample USING expired WHERE sample.ctid = expired.ctid`, [cleanupLimit, maxHours]);
      nextCleanup = instant + (rowCount === cleanupLimit ? flushMs : cleanupMs);
    }
  }

  function flush() {
    if (!inFlight) inFlight = persist().catch(() => {
      // Failed writes are retried without duplicating counters or impacting the observed requests.
    }).finally(() => { inFlight = undefined; });
    return inFlight;
  }

  const timer = setInterval(flush, flushMs);
  timer.unref();
  async function close() {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    await inFlight;
    await flush();
  }
  return { observe, close, flush, list: (actor, query) => listOperationalMetricsHistory(pool, actor, query, maxHours) };
}

function summarizeFailureStreaks(buckets, partialStart) {
  const streaks = [];
  const completeBefore = partialStart.getTime();
  for (const bucket of buckets) {
    const start = Date.parse(bucket.windowStart);
    const failures = BigInt(bucket.serverErrorCount);
    if (start >= completeBefore || failures === 0n) continue;

    let streak = streaks.at(-1);
    if (streak?.end !== start) {
      streak = { start, end: start, intervals: 0, requests: 0n, failures: 0n };
      streaks.push(streak);
    }
    streak.end = start + bucketMs;
    streak.intervals += 1;
    streak.requests += BigInt(bucket.requestCount);
    streak.failures += failures;
  }
  const recent = streaks.slice(-failureStreakLimit).reverse().map(streak => ({
    startAt: new Date(streak.start).toISOString(), endBefore: new Date(streak.end).toISOString(),
    intervalCount: streak.intervals, requestCount: streak.requests.toString(), serverErrorCount: streak.failures.toString(),
  }));
  return { count: streaks.length, truncated: streaks.length > failureStreakLimit, recent };
}

function summarizeCoverageGaps(buckets, partialStart, requestedIntervals) {
  const end = partialStart.getTime();
  let nextExpected = end - requestedIntervals * bucketMs;
  const gaps = [];
  let longest = null;

  function recordGap(until) {
    if (until <= nextExpected) return;
    const gap = { startAt: new Date(nextExpected).toISOString(), endBefore: new Date(until).toISOString(),
      intervalCount: (until - nextExpected) / bucketMs };
    gaps.push(gap);
    if (!longest || gap.intervalCount >= longest.intervalCount) longest = gap;
  }

  for (const bucket of buckets) {
    const start = Date.parse(bucket.windowStart);
    if (start >= end) break;
    recordGap(start);
    nextExpected = start + bucketMs;
  }
  recordGap(end);
  return { count: gaps.length, truncated: gaps.length > coverageGapLimit, recent: gaps.slice(-coverageGapLimit).reverse(), longest };
}

function summarizeTrafficPeaks(buckets, partialStart) {
  let busiest = null;
  let highestServerErrorRate = null;
  const end = partialStart.getTime();
  for (const bucket of buckets) {
    if (Date.parse(bucket.windowStart) >= end) break;
    const requests = BigInt(bucket.requestCount);
    const failures = BigInt(bucket.serverErrorCount);
    if (requests === 0n) continue;
    if (!busiest || requests >= BigInt(busiest.requestCount)) busiest = bucket;
    if (failures > 0n && (!highestServerErrorRate ||
      failures * BigInt(highestServerErrorRate.requestCount) >= BigInt(highestServerErrorRate.serverErrorCount) * requests)) {
      highestServerErrorRate = bucket;
    }
  }
  return { busiest, highestServerErrorRate };
}

function summarizeHours(buckets, partialStart, requestedIntervals) {
  const hourMs = 3_600_000;
  const end = partialStart.getTime();
  const start = end - requestedIntervals * bucketMs;
  const groups = new Map();
  for (let hour = Math.floor(start / hourMs) * hourMs; hour < end; hour += hourMs) {
    const startAt = Math.max(hour, start);
    const endBefore = Math.min(hour + hourMs, end);
    groups.set(hour, { startAt: new Date(startAt).toISOString(), endBefore: new Date(endBefore).toISOString(),
      requestedIntervals: (endBefore - startAt) / bucketMs, observedIntervals: 0,
      requestCount: 0n, clientErrorCount: 0n, serverErrorCount: 0n });
  }
  for (const bucket of buckets) {
    const time = Date.parse(bucket.windowStart);
    if (time >= end) break;
    const group = groups.get(Math.floor(time / hourMs) * hourMs);
    group.observedIntervals += 1;
    group.requestCount += BigInt(bucket.requestCount);
    group.clientErrorCount += BigInt(bucket.clientErrorCount);
    group.serverErrorCount += BigInt(bucket.serverErrorCount);
  }
  return [...groups.values()].map(row => ({ ...row, missingIntervals: row.requestedIntervals - row.observedIntervals,
    requestCount: String(row.requestCount), clientErrorCount: String(row.clientErrorCount), serverErrorCount: String(row.serverErrorCount) }));
}

function summarizeCapacity(buckets, partialStart, limit) {
  const threshold = BigInt(limit);
  const volumes = [];
  const exceeded = [];
  for (const bucket of buckets) {
    if (Date.parse(bucket.windowStart) >= partialStart.getTime()) break;
    const volume = BigInt(bucket.requestCount);
    volumes.push(volume);
    if (volume > threshold) exceeded.push(bucket);
  }
  volumes.sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
  const rank = Math.ceil(volumes.length * 95 / 100);
  return {
    limit, p95: rank ? volumes[rank - 1].toString() : null,
    withinCount: volumes.length - exceeded.length, exceededCount: exceeded.length,
    recent: exceeded.slice(-capacityDetailLimit).reverse(), truncated: exceeded.length > capacityDetailLimit,
  };
}

export async function listOperationalMetricsHistory(db, actor, { hours = 24, hourly, httpAlertStatus, throughDate, capacityLimit } = {}, maxHours = defaultRetentionDays * 24) {
  if (!actor?.companyId || !actor.branchId || !['operations', 'controller'].includes(actor.role)) {
    fail(403, 'Perfil sem acesso ao histórico de métricas operacionais.', 'OPERATIONAL_METRICS_HISTORY_ACCESS_DENIED');
  }
  if (typeof hours === 'string' && /^[1-9]\d{0,2}$/.test(hours)) hours = Number(hours);
  if (!Number.isInteger(hours) || hours < 1 || hours > maxHours) {
    fail(400, `Informe entre 1 e ${maxHours} horas para consultar o histórico.`, 'INVALID_OPERATIONAL_METRICS_HISTORY_WINDOW');
  }
  if (hourly !== undefined && hourly !== '1') {
    fail(400, 'Use hourly=1 para consultar o resumo por hora.', 'INVALID_OPERATIONAL_METRICS_HISTORY_HOURLY');
  }
  if (httpAlertStatus !== undefined && !['MISSING', 'RECORDED'].includes(httpAlertStatus)) {
    fail(400, 'Informe uma situação válida para a cobertura de alertas HTTP.', 'INVALID_OPERATIONAL_METRICS_HTTP_ALERT_STATUS');
  }
  if (throughDate !== undefined && !isBusinessDate(throughDate)) {
    fail(400, 'Informe uma data final em UTC no formato AAAA-MM-DD.', 'INVALID_OPERATIONAL_METRICS_HISTORY_CUTOFF');
  }
  if (capacityLimit !== undefined && (typeof capacityLimit !== 'string'
    || capacityLimit !== capacityLimit.trim() || !/^[1-9][0-9]{0,29}$/.test(capacityLimit))) {
    fail(400, 'Informe um limite de respostas por intervalo em algarismos, com até 30 dígitos.', 'INVALID_OPERATIONAL_METRICS_CAPACITY_LIMIT');
  }
  const { minimumRequests, minimumFailures, failureRateDenominator, referencePrefix, creator } = operationalErrorAlert;
  const { rows: [report] } = await db.query(`WITH current_window AS (
    SELECT coalesce((($11::date + 1)::timestamp AT TIME ZONE 'UTC'),
      date_bin(interval '5 minutes', now(), '2000-01-01 UTC'::timestamptz)) AS start
  ), samples AS (
    SELECT window_start, SUM(request_count) AS request_count, SUM(client_error_count) AS client_error_count,
      SUM(server_error_count) AS server_error_count,
      COUNT(*) FILTER (WHERE request_count - client_error_count >= $4::int AND server_error_count >= $5::int
        AND server_error_count::numeric * $6::int >= request_count - client_error_count)::int AS eligible_instances
    FROM erp_operational_metric_sample CROSS JOIN current_window WHERE company_id = $1 AND branch_id = $2
      AND window_start >= current_window.start - ($3::integer * interval '1 hour')
      AND CASE WHEN $11::date IS NULL THEN window_start <= now() ELSE window_start < current_window.start END
      AND current_window.start <= now()
    GROUP BY window_start
  ), eligible_windows AS (
    SELECT samples.window_start, samples.eligible_instances, alert.id AS alert_id
    FROM samples CROSS JOIN current_window
    LEFT JOIN erp_operational_alert alert ON alert.company_id = $1 AND alert.branch_id = $2
      AND lower(alert.reference) = lower($7 || to_char(samples.window_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
      AND alert.category = 'HTTP' AND alert.created_by = $8
    WHERE samples.eligible_instances > 0 AND samples.window_start < current_window.start
  ), selected_windows AS (
    SELECT * FROM eligible_windows WHERE $10::text IS NULL OR (alert_id IS NULL) = ($10 = 'MISSING')
  ) SELECT now() AS "asOf", current_window.start AS "partialStart", current_window.start > now() AS "futureCutoff",
    COUNT(samples.window_start) FILTER (WHERE samples.window_start < current_window.start)::int AS "observedIntervals",
    COALESCE(bool_or(samples.window_start = current_window.start), false) AS "partialObserved",
    jsonb_build_object(
      'requestCount', COALESCE(SUM(request_count) FILTER (WHERE window_start < current_window.start), 0)::text,
      'clientErrorCount', COALESCE(SUM(client_error_count) FILTER (WHERE window_start < current_window.start), 0)::text,
      'serverErrorCount', COALESCE(SUM(server_error_count) FILTER (WHERE window_start < current_window.start), 0)::text,
      'intervalsWithServerErrors', COUNT(*) FILTER (WHERE window_start < current_window.start AND server_error_count > 0)::int
    ) AS "completeTotals",
    (SELECT jsonb_build_object(
      'eligibleCount', COUNT(*)::int,
      'recordedCount', COUNT(alert_id)::int,
      'missingCount', COUNT(*) FILTER (WHERE alert_id IS NULL)::int,
      'truncated', (SELECT COUNT(*) > $9 FROM selected_windows),
      'recent', (SELECT COALESCE(jsonb_agg(jsonb_build_object('windowStart', window_start, 'eligibleInstances', eligible_instances,
        'alertId', alert_id) ORDER BY window_start DESC), '[]'::jsonb)
        FROM (SELECT * FROM selected_windows ORDER BY window_start DESC LIMIT $9) recent)
    ) FROM eligible_windows) AS "httpAlertCoverage",
    COALESCE(jsonb_agg(jsonb_build_object('windowStart', window_start, 'requestCount', request_count::text,
      'clientErrorCount', client_error_count::text, 'serverErrorCount', server_error_count::text) ORDER BY window_start)
      FILTER (WHERE samples.window_start IS NOT NULL), '[]'::jsonb) AS buckets
    FROM current_window LEFT JOIN samples ON true GROUP BY current_window.start`,
  [actor.companyId, actor.branchId, hours, minimumRequests, minimumFailures, failureRateDenominator,
    referencePrefix, creator, httpAlertCoverageLimit, httpAlertStatus ?? null, throughDate ?? null]);
  const { asOf, buckets, completeTotals, httpAlertCoverage, partialStart, observedIntervals, partialObserved, futureCutoff } = report;
  if (futureCutoff) fail(400, 'Escolha uma data final já encerrada em UTC.', 'INVALID_OPERATIONAL_METRICS_HISTORY_CUTOFF');
  const requestedIntervals = hours * 60 / bucketMinutes;
  const selectedCoverage = httpAlertStatus === undefined ? httpAlertCoverage : {
    ...httpAlertCoverage, status: httpAlertStatus,
    filteredCount: httpAlertStatus === 'MISSING' ? httpAlertCoverage.missingCount : httpAlertCoverage.recordedCount,
  };
  return { hours, maxHours, asOf, completeTotals, buckets, httpAlertCoverage: selectedCoverage,
    ...(throughDate === undefined ? {} : { throughDate, endBefore: partialStart.toISOString() }),
    ...(capacityLimit === undefined ? {} : { capacity: summarizeCapacity(buckets, partialStart, capacityLimit) }),
    failureStreaks: summarizeFailureStreaks(buckets, partialStart),
    ...(hourly === '1' ? { hourly: summarizeHours(buckets, partialStart, requestedIntervals) } : {}),
    trafficPeaks: summarizeTrafficPeaks(buckets, partialStart),
    coverageGaps: summarizeCoverageGaps(buckets, partialStart, requestedIntervals), coverage: {
    intervalMinutes: bucketMinutes,
    requestedIntervals,
    observedIntervals,
    missingIntervals: requestedIntervals - observedIntervals,
    partialInterval: throughDate === undefined ? { windowStart: partialStart.toISOString(), observed: partialObserved } : null,
  } };
}
