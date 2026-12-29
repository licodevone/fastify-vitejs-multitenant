import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../platform/store.mjs';
import { compareFxCoverage, compareFxQuoteVersion, convertFx, createFxQuote, exportFxQuoteDossier, exportFxQuotes, listFxQuotes, readFxCoverage, reviewFxQuote } from './index.mjs';

const testUrl = process.env.ERP_TEST_DATABASE_URL;
const maker = { id: 'make', companyId: 'a', role: 'fx_maker' };
const checker = { id: 'check', companyId: 'a', role: 'fx_checker' };
const quoteInput = { baseCurrency: 'USD', quoteCurrency: 'BRL', rateDate: '2026-04-01', source: 'Taxa de ensaio', rate: '5.005' };
const conversion = { ...quoteInput, amountMinor: '100', baseScale: 2, quoteScale: 2 };

test('exige dezena decimal textual, data real, escala explícita e papéis próprios', async () => {
  await assert.rejects(listFxQuotes(null, { ...maker, role: 'requester' }), { code: 'FX_ACCESS_DENIED' });
  await assert.rejects(exportFxQuotes(null, { ...maker, role: 'requester' }), { code: 'FX_ACCESS_DENIED' });
  await assert.rejects(exportFxQuotes(null, maker, { cursor: 'inválido' }), { code: 'INVALID_CURSOR' });
  await assert.rejects(listFxQuotes(null, maker, { status: 'ARCHIVED' }), { code: 'FX_INVALID_STATUS' });
  await assert.rejects(listFxQuotes(null, maker, { approvalUse: 'ANY' }), { code: 'INVALID_FX_APPROVAL_USE' });
  await assert.rejects(listFxQuotes(null, maker, { limit: '101' }), { code: 'INVALID_FX_LIMIT' });
  for (const age of ['', '-1', '1.5', '36501', null]) {
    await assert.rejects(listFxQuotes(null, maker, { minPendingDays: age }), { code: 'INVALID_FX_PENDING_AGE' });
  }
  await assert.rejects(createFxQuote(null, checker, quoteInput), { code: 'FX_ACCESS_DENIED' });
  for (const rate of [5, '0.000', '12e3', '-5', '1.0000000000001', '1000000000000']) {
    await assert.rejects(createFxQuote(null, maker, { ...quoteInput, rate }), { code: 'INVALID_FX_RATE' });
  }
  await assert.rejects(createFxQuote(null, maker, { ...quoteInput, rateDate: '2026-02-30' }), { code: 'INVALID_FX_DATE' });
  await assert.rejects(convertFx(null, maker, { ...conversion, baseScale: undefined }), { code: 'INVALID_FX_SCALE' });
  await assert.rejects(convertFx(null, maker, { ...conversion, amountMinor: Number.MAX_SAFE_INTEGER }), { code: 'INVALID_FX_AMOUNT' });
});

test('versiona, aprova e converte com precisão, vigência e segregação por empresa', { skip: !testUrl }, async t => {
  const schema = `erp_fx_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: testUrl });
  const db = new pg.Pool({ connectionString: testUrl, options: `-c search_path=${schema}` });
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await transaction(db, async client => {
    await client.query(await readFile(new URL('../platform/001-initial.sql', import.meta.url), 'utf8'));
    await client.query("INSERT INTO erp_company VALUES ('a','Empresa A'), ('b','Empresa B')");
    await client.query(await readFile(new URL('./023-fx-quotes.sql', import.meta.url), 'utf8'));
  });

  const create = (actor, input) => transaction(db, client => createFxQuote(client, actor, input));
  const review = (actor, id, decision) => transaction(db,
    client => reviewFxQuote(client, actor, id, { decision, reason: 'Registro de ensaio' }));

  const created = await Promise.allSettled([create(maker, quoteInput), create(maker, quoteInput)]);
  assert.equal(created.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(created.find(result => result.status === 'rejected').reason.code, 'FX_PENDING_QUOTE_EXISTS');
  const quote = created.find(result => result.status === 'fulfilled').value;
  assert.equal(quote.version, 1);
  assert.equal(quote.status, 'PENDING');
  await assert.rejects(convertFx(db, maker, conversion), { code: 'FX_APPROVED_QUOTE_NOT_FOUND' });
  await assert.rejects(review({ ...checker, id: maker.id }, quote.id, 'approve'), { code: 'FX_SEGREGATION_REQUIRED' });
  await assert.rejects(review({ ...checker, companyId: 'b' }, quote.id, 'approve'), { code: 'FX_QUOTE_NOT_FOUND' });
  await review(checker, quote.id, 'approve');
  await assert.rejects(review(checker, quote.id, 'reject'), { code: 'FX_ALREADY_REVIEWED' });

  const half = await convertFx(db, maker, conversion);
  assert.deepEqual([half.outputMinor, half.rounding, half.quote.id, half.quote.rate], ['501', 'HALF_AWAY_FROM_ZERO', quote.id, '5.005']);
  assert.equal((await convertFx(db, maker, { ...conversion, amountMinor: '-100' })).outputMinor, '-501');
  await assert.rejects(convertFx(db, { ...maker, companyId: 'b' }, conversion), { code: 'FX_APPROVED_QUOTE_NOT_FOUND' });
  await assert.rejects(convertFx(db, maker, { ...conversion, baseCurrency: 'BRL', quoteCurrency: 'USD' }), { code: 'FX_APPROVED_QUOTE_NOT_FOUND' });
  await assert.rejects(convertFx(db, maker, { ...conversion, rateDate: '2026-04-02' }), { code: 'FX_APPROVED_QUOTE_NOT_FOUND' });
  await assert.rejects(convertFx(db, maker, { ...conversion, source: 'Outra fonte' }), { code: 'FX_APPROVED_QUOTE_NOT_FOUND' });

  const next = await create(maker, { ...quoteInput, rate: '4.8000' });
  assert.equal(next.version, 2);
  const actionsFor = async actor => (await compareFxQuoteVersion(db, actor, next.id, { reviewAction: '1' })).reviewAction;
  assert.deepEqual(await actionsFor(checker), { allowed: true, blocker: null });
  assert.equal((await actionsFor(maker)).blocker, 'FX_ACCESS_DENIED');
  assert.equal((await actionsFor({ ...checker, id: maker.id })).blocker, 'FX_SEGREGATION_REQUIRED');
  await assert.rejects(compareFxQuoteVersion(db, checker, next.id, { reviewAction: '0' }), { code: 'INVALID_FX_REVIEW_ACTION' });
  assert.equal(next.rate, '4.8');
  const usingApproved = await convertFx(db, maker, conversion);
  assert.equal(usingApproved.quote.version, 1);
  const usableQuotes = { source: quoteInput.source, approvalUse: 'CURRENT' };
  assert.deepEqual((await listFxQuotes(db, maker, usableQuotes)).quotes.map(row => row.id), [quote.id]);
  await review(checker, next.id, 'reject');
  assert.equal((await actionsFor(checker)).blocker, 'FX_ALREADY_REVIEWED');
  const third = await create(maker, { ...quoteInput, rate: '0.000000000001' });
  assert.deepEqual((await listFxQuotes(db, maker, usableQuotes)).quotes.map(row => row.id), [quote.id]);
  await review(checker, third.id, 'approve');
  const versionComparison = await compareFxQuoteVersion(db, checker, third.id);
  assert.equal(versionComparison.quote.id, third.id);
  assert.equal(versionComparison.previousApproval.id, quote.id);
  assert.equal(versionComparison.difference, '-5.004999999999');
  assert.equal((await compareFxQuoteVersion(db, checker, quote.id)).previousApproval, null);
  const rejectedVersion = await compareFxQuoteVersion(db, checker, next.id);
  assert.equal(rejectedVersion.quote.status, 'REJECTED');
  assert.equal(rejectedVersion.previousApproval.id, quote.id);
  assert.equal(rejectedVersion.difference, '-0.205');
  await assert.rejects(compareFxQuoteVersion(db, { ...checker, companyId: 'b' }, third.id), { code: 'FX_QUOTE_NOT_FOUND' });
  assert.deepEqual((await listFxQuotes(db, maker, usableQuotes)).quotes.map(row => row.id), [third.id]);
  const historical = { ...usableQuotes, approvalUse: 'HISTORICAL' };
  assert.deepEqual((await listFxQuotes(db, maker, historical)).quotes.map(row => row.id), [quote.id]);
  assert.deepEqual((await listFxQuotes(db, maker, { ...historical, status: 'REJECTED' })).quotes, []);
  const precise = await convertFx(db, maker, { ...conversion, amountMinor: '90071992547409939999999999', baseScale: 0, quoteScale: 6 });
  assert.equal(precise.outputMinor, '90071992547409940000');
  assert.equal(precise.quote.version, 3);
  assert.equal((await convertFx(db, maker, { ...conversion, quoteId: quote.id })).quote.version, 1);
  assert.equal((await listFxQuotes(db, { ...maker, companyId: 'b' })).quotes.length, 0);
  assert.equal((await listFxQuotes(db, { ...maker, role: 'controller' }, { source: quoteInput.source })).quotes.length, 3);
  await assert.rejects(db.query("UPDATE erp_fx_quote SET rate = '4.20' WHERE id = $1", [quote.id]), /append-only/);

  const source = 'Ensaio paginado';
  await db.query(`INSERT INTO erp_fx_series VALUES ('a', 'USD', 'BRL', '2026-04-01', $1)`, [source]);
  await db.query(`INSERT INTO erp_fx_quote (id, company_id, base_currency, quote_currency, rate_date, source,
      rate, version, status, created_by, reviewed_by, reviewed_at, review_reason)
    SELECT ('abcdef12-0000-4000-8000-' || lpad(version::text, 12, '0'))::uuid, 'a', 'USD', 'BRL', '2026-04-01', $1,
      123456789012.123456789012, version, 'APPROVED', 'make', 'check',
      CASE version WHEN 1 THEN '2026-04-01T23:59:59.999999Z'::timestamptz
        WHEN 100 THEN '2026-04-02T23:59:59.999999Z' WHEN 101 THEN '2026-04-03T00:00:00Z'
        ELSE '2026-04-02T00:00:00Z' END, 'Ensaio'
    FROM generate_series(1, 101) AS version`, [source]);
  const filters = { baseCurrency: 'USD', quoteCurrency: 'BRL', rateDate: '2026-04-01', source: ` ${source} ` };
  const firstPage = await listFxQuotes(db, maker, filters);
  assert.equal(firstPage.quotes.length, 100);
  assert.deepEqual(JSON.parse(JSON.stringify(await exportFxQuotes(db, maker, filters))), JSON.parse(JSON.stringify({
    schemaVersion: 1, ...firstPage, filters: { ...filters, source, cursor: null, limit: 100 },
  })));
  assert.equal(firstPage.quotes[0].rate, '123456789012.123456789012');
  assert.ok(firstPage.quotes.every(row => row.approvalUse === 'HISTORICAL'));
  const secondPage = await exportFxQuotes(db, maker, { ...filters, cursor: firstPage.nextCursor.toUpperCase() });
  assert.equal(secondPage.quotes.length, 1);
  assert.equal(secondPage.nextCursor, null);
  assert.equal(secondPage.filters.cursor, firstPage.nextCursor);
  const reviewWindow = { reviewedFrom: '2026-04-02', reviewedTo: '2026-04-02' };
  const reviewedQuotes = await listFxQuotes(db, maker, { ...filters, ...reviewWindow, limit: '99' });
  assert.equal(reviewedQuotes.total, '99');
  assert.equal(reviewedQuotes.quotes[0].version, 2);
  assert.equal(reviewedQuotes.quotes.at(-1).version, 100);
  assert.equal(reviewedQuotes.nextCursor, null);
  const reviewedExport = await exportFxQuotes(db, maker, { ...filters, ...reviewWindow, limit: '99' });
  assert.deepEqual(reviewedExport, { schemaVersion: 1, ...reviewedQuotes, filters: { ...filters, ...reviewWindow, source, cursor: null, limit: 99 } });
  assert.deepEqual((await listFxQuotes(db, maker, { ...reviewWindow, status: 'PENDING' })).quotes, []);
  await assert.rejects(listFxQuotes(null, maker, { reviewedFrom: '2026-04-03', reviewedTo: '2026-04-02' }), { code: 'INVALID_FX_REVIEW_RANGE' });
  const smallPage = await listFxQuotes(db, maker, { ...filters, limit: '2', approvalUse: 'HISTORICAL' });
  assert.equal(smallPage.total, '100');
  assert.deepEqual(smallPage.quotes.map(row => row.version), [1, 2]);
  const smallNextFilters = { ...filters, limit: '2', approvalUse: 'HISTORICAL', cursor: smallPage.nextCursor };
  const smallNext = await exportFxQuotes(db, maker, smallNextFilters);
  assert.equal(smallNext.total, smallPage.total);
  assert.equal(smallNext.filters.limit, 2);
  assert.deepEqual(smallNext.quotes.map(row => row.version), [3, 4]);
  assert.deepEqual(await listFxQuotes(db, { ...maker, companyId: 'b' }, smallNextFilters), { quotes: [], nextCursor: null, total: '0' });
  const currentPage = await listFxQuotes(db, maker, { ...filters, approvalUse: 'CURRENT' });
  assert.equal(currentPage.nextCursor, null);
  assert.deepEqual(currentPage.quotes.map(row => [row.version, row.approvalUse]), [[101, 'CURRENT']]);
  assert.deepEqual(await exportFxQuotes(db, maker, { ...filters, approvalUse: 'CURRENT' }), {
    schemaVersion: 1, ...currentPage, filters: { ...filters, source, approvalUse: 'CURRENT', cursor: null, limit: 100 },
  });
  assert.equal((await exportFxQuotes(db, { ...maker, companyId: 'b' }, filters)).quotes.length, 0);

  const rejectedId = 'abcdef12-0000-4000-8000-000000000102';
  await db.query(`INSERT INTO erp_fx_quote (id, company_id, base_currency, quote_currency, rate_date, source,
      rate, version, status, created_by, reviewed_by, reviewed_at, review_reason)
    VALUES ($1, 'a', 'USD', 'BRL', '2026-04-01', $2, 1, 102, 'REJECTED', 'make', 'check', clock_timestamp(), 'Ensaio')`,
  [rejectedId, source]);
  const rejectedFilters = { ...filters, status: 'REJECTED', cursor: firstPage.nextCursor };
  const rejected = await listFxQuotes(db, maker, rejectedFilters);
  assert.deepEqual(rejected.quotes.map(row => row.id), [rejectedId]);
  assert.deepEqual(await exportFxQuotes(db, maker, rejectedFilters), {
    schemaVersion: 1, ...rejected,
    filters: { ...rejectedFilters, source, limit: 100 },
  });
  assert.deepEqual((await listFxQuotes(db, maker, { ...filters, status: 'REJECTED' })).quotes, rejected.quotes);
  assert.deepEqual((await listFxQuotes(db, { ...maker, companyId: 'b' }, rejectedFilters)).quotes, []);
  const following = await create(maker, { ...quoteInput, rateDate: '2026-04-02' });
  const window = { baseCurrency: 'USD', source: quoteInput.source, rateFrom: '2026-04-02', rateTo: '2026-04-02', status: 'PENDING' };
  const windowPage = await listFxQuotes(db, maker, window);
  assert.deepEqual(windowPage, { quotes: [{ ...following, approvalUse: null }], nextCursor: null });
  assert.deepEqual(await exportFxQuotes(db, maker, window), {
    schemaVersion: 1, ...windowPage, filters: { ...window, quoteCurrency: null, cursor: null, rateDate: null, limit: 100 },
  });
  assert.deepEqual(await listFxQuotes(db, maker, { ...window, rateDate: '2026-04-01' }), { quotes: [], nextCursor: null });
  await assert.rejects(listFxQuotes(db, maker, { rateFrom: '2026-04-03', rateTo: '2026-04-01' }), { code: 'INVALID_FX_DATE_RANGE' });
  const quoteDossier = await exportFxQuoteDossier(db, checker, quote.id.toUpperCase());
  assert.deepEqual(quoteDossier, { schemaVersion: 1, quote: half.quote });
  await assert.rejects(exportFxQuoteDossier(db, { ...checker, companyId: 'b' }, quote.id), { code: 'FX_QUOTE_NOT_FOUND' });
  await assert.rejects(exportFxQuoteDossier(db, { ...checker, role: 'requester' }, quote.id), { code: 'FX_ACCESS_DENIED' });
  const replacement = await create(maker, { ...quoteInput, rate: '2.1' });
  const rejectedOnly = await create(maker, { ...quoteInput, rateDate: '2026-04-03' });
  await review(checker, rejectedOnly.id, 'reject');
  const selection = { baseCurrency: 'USD', quoteCurrency: 'BRL', source: ` ${quoteInput.source} `,
    rateFrom: '2026-04-01', rateTo: '2026-04-04' };
  const coverage = await readFxCoverage(db, checker, selection);
  assert.deepEqual(coverage.filters, { ...selection, source: quoteInput.source });
  assert.deepEqual(coverage.summary, { days: 4, counts: { AVAILABLE: 1, PENDING: 1, REJECTED: 1, MISSING: 1 }, pendingReplacements: 1 });
  assert.deepEqual(coverage.days.map(day => [day.rateDate, day.status, day.approvedQuote?.id, day.latestVersion?.id]), [
    ['2026-04-01', 'AVAILABLE', third.id, replacement.id],
    ['2026-04-02', 'PENDING', undefined, following.id],
    ['2026-04-03', 'REJECTED', undefined, rejectedOnly.id],
    ['2026-04-04', 'MISSING', undefined, undefined],
  ]);
  assert.equal(coverage.days[0].approvedQuote.rate, '0.000000000001');
  const gaps = await readFxCoverage(db, checker, { ...selection, gapsOnly: '1' });
  assert.deepEqual(gaps, { ...coverage, filters: { ...coverage.filters, gapsOnly: '1' }, days: coverage.days.slice(1) });
  assert.deepEqual((await readFxCoverage(db, checker, { ...selection, rateTo: selection.rateFrom, gapsOnly: '1' })).days, []);
  await assert.rejects(readFxCoverage(null, checker, { ...selection, gapsOnly: '0' }), { code: 'INVALID_FX_COVERAGE_GAPS' });
  const compareSource = 'Fonte alternativa do piloto';
  const alternative = await create(maker, { ...quoteInput, source: compareSource, rate: '999999999999.999999999999' });
  await review(checker, alternative.id, 'approve');
  const alternativeFollowing = await create(maker, { ...quoteInput, source: compareSource, rateDate: '2026-04-02' });
  await review(checker, alternativeFollowing.id, 'approve');
  const sourceComparison = await compareFxCoverage(db, checker, { ...selection, compareSource });
  assert.deepEqual(sourceComparison.summary, { comparable: 1, equalRates: 0, differentRates: 1, primaryOnly: 0, secondaryOnly: 1, neither: 2 });
  assert.equal(sourceComparison.days[0].difference, '999999999999.999999999998');
  assert.equal(sourceComparison.days[0].primary.latestVersion.id, replacement.id);
  assert.equal(sourceComparison.days[0].primary.approvedQuote.id, third.id);
  assert.equal(sourceComparison.days[1].difference, null);
  const comparedGaps = await compareFxCoverage(db, checker, { ...selection, compareSource, gapsOnly: '1' });
  assert.deepEqual(comparedGaps, { ...sourceComparison, filters: { ...sourceComparison.filters, gapsOnly: '1' }, days: sourceComparison.days.slice(1) });
  assert.equal(comparedGaps.days[0].secondary.approvedQuote.id, alternativeFollowing.id);
  await assert.rejects(compareFxCoverage(null, checker, { ...selection, compareSource, gapsOnly: 'true' }), { code: 'INVALID_FX_COVERAGE_GAPS' });
  const inverse = await compareFxCoverage(db, checker, { ...selection, source: compareSource, compareSource: selection.source });
  assert.equal(inverse.days[0].difference, '-999999999999.999999999998');
  const exactMinimum = '999999999999.999999999998';
  const filteredDifferences = await compareFxCoverage(db, checker, { ...selection, compareSource, minAbsoluteDifference: exactMinimum });
  assert.deepEqual(filteredDifferences.days, sourceComparison.days.slice(0, 1));
  assert.deepEqual(filteredDifferences.summary, { ...sourceComparison.summary, atOrAboveMinimum: 1 });
  const negativeDifference = await compareFxCoverage(db, checker,
    { ...selection, source: compareSource, compareSource: selection.source, minAbsoluteDifference: exactMinimum });
  assert.deepEqual(negativeDifference.days, inverse.days.slice(0, 1));
  const aboveDifference = await compareFxCoverage(db, checker, { ...selection, compareSource, minAbsoluteDifference: '999999999999.999999999999' });
  assert.deepEqual(aboveDifference.days, []);
  assert.deepEqual(aboveDifference.summary, { ...sourceComparison.summary, atOrAboveMinimum: 0 });
  await assert.rejects(compareFxCoverage(null, checker, { ...selection, compareSource, gapsOnly: '1', minAbsoluteDifference: '0.2' }),
    { code: 'INVALID_FX_DIFFERENCE_FILTER' });
  await assert.rejects(readFxCoverage(null, checker, { ...selection, minAbsoluteDifference: '0.2' }), { code: 'INVALID_FX_DIFFERENCE_FILTER' });
  await assert.rejects(compareFxCoverage(null, checker, { ...selection, compareSource, minAbsoluteDifference: '1e-12' }), { code: 'INVALID_FX_RATE' });
  await assert.rejects(compareFxCoverage(null, checker, { ...selection, compareSource: quoteInput.source }), { code: 'INVALID_FX_COMPARISON_SOURCE' });
  assert.equal((await compareFxCoverage(db, { ...checker, companyId: 'b' }, { ...selection, compareSource })).summary.neither, 4);
  await review(checker, replacement.id, 'reject');
  const afterRejection = await readFxCoverage(db, maker, selection);
  assert.equal(afterRejection.days[0].approvedQuote.id, third.id);
  assert.equal(afterRejection.days[0].latestVersion.status, 'REJECTED');
  assert.equal(afterRejection.summary.pendingReplacements, 0);
  assert.equal((await readFxCoverage(db, { ...maker, companyId: 'b' }, selection)).summary.counts.MISSING, 4);
  await assert.rejects(readFxCoverage(null, { ...maker, role: 'requester' }, selection), { code: 'FX_ACCESS_DENIED' });
  await assert.rejects(readFxCoverage(null, maker, { ...selection, rateTo: '2027-04-02' }), { code: 'INVALID_FX_DATE_RANGE' });
  await t.test('recompõe as aprovações no fim do dia UTC para as duas fontes', async () => {
    const source = 'Fonte histórica A';
    const compareSource = 'Fonte histórica B';
    const range = { baseCurrency: 'USD', quoteCurrency: 'BRL', source, rateFrom: '2026-04-01', rateTo: '2026-04-03' };
    await db.query(`INSERT INTO erp_fx_series VALUES ('a', 'USD', 'BRL', '2026-04-01', $1), ('a', 'USD', 'BRL', '2026-04-02', $1),
      ('a', 'USD', 'BRL', '2026-04-03', $1), ('a', 'USD', 'BRL', '2026-04-01', $2)`, [source, compareSource]);
    await db.query(`INSERT INTO erp_fx_quote (id, company_id, base_currency, quote_currency, rate_date, source,
      rate, version, status, created_by, created_at, reviewed_by, reviewed_at, review_reason)
      SELECT gen_random_uuid(), 'a', 'USD', 'BRL', rate_date::date, source, rate, version, status, 'make', created_at::timestamptz,
        'check', reviewed_at::timestamptz, 'Conferência do corte'
      FROM (VALUES ('2026-04-01', $1::text, 5.01, 1, 'APPROVED', '2026-05-01T10:00:00Z', '2026-05-01T22:00:00Z'),
        ('2026-04-01', $1, 5.02, 2, 'APPROVED', '2026-05-01T23:59:59.999999Z', '2026-05-02T00:00:00Z'),
        ('2026-04-02', $1, 5.03, 1, 'APPROVED', '2026-05-02T00:00:00Z', '2026-05-02T10:00:00Z'),
        ('2026-04-03', $1, 5.04, 1, 'REJECTED', '2026-05-01T11:00:00Z', '2026-05-01T20:00:00Z'),
        ('2026-04-01', $2, 5.05, 1, 'APPROVED', '2026-05-01T23:00:00Z', '2026-05-02T00:00:00Z'))
        fixture(rate_date, source, rate, version, status, created_at, reviewed_at)`, [source, compareSource]);
    const asOf = '2026-05-01';
    const historical = await readFxCoverage(db, checker, { ...range, asOf });
    assert.deepEqual(historical.filters, { ...range, asOf });
    assert.deepEqual(historical.days.map(day => [day.status, day.latestVersion?.status, day.approvedQuote?.rate]), [
      ['AVAILABLE', 'PENDING', '5.01'], ['MISSING', undefined, undefined], ['REJECTED', 'REJECTED', undefined],
    ]);
    assert.equal(historical.summary.pendingReplacements, 1);
    const historicalRegistry = await listFxQuotes(db, checker, { ...range, asOf, limit: '2' });
    assert.equal(historicalRegistry.total, '3');
    assert.ok(historicalRegistry.nextCursor);
    const historicalRegistryFile = await exportFxQuotes(db, checker, { ...range, asOf, limit: '2', cursor: historicalRegistry.nextCursor });
    assert.equal(historicalRegistryFile.filters.asOf, asOf);
    assert.equal(historicalRegistryFile.total, '3');
    assert.equal(historicalRegistryFile.nextCursor, null);
    const registryRows = [...historicalRegistry.quotes, ...historicalRegistryFile.quotes];
    assert.deepEqual(registryRows.sort((a, b) => a.rate.localeCompare(b.rate)).map(row => [row.rate, row.status, row.approvalUse]), [
      ['5.01', 'APPROVED', 'CURRENT'], ['5.02', 'PENDING', null], ['5.04', 'REJECTED', null],
    ]);
    const pendingRegistry = await listFxQuotes(db, checker, { ...range, asOf, status: 'PENDING' });
    assert.deepEqual(pendingRegistry.quotes.map(row => [row.rate, row.reviewedAt, row.reviewedBy, row.reviewReason]), [['5.02', null, null, null]]);
    const pendingVersionId = pendingRegistry.quotes[0].id;
    const createdOnCut = { ...range, asOf, createdFrom: '2026-05-01', createdTo: '2026-05-01', limit: '1' };
    const registeredPage = await listFxQuotes(db, checker, createdOnCut);
    assert.equal(registeredPage.total, '3');
    assert.equal(registeredPage.quotes.length, 1);
    const registeredExport = await exportFxQuotes(db, checker, { ...createdOnCut, cursor: registeredPage.nextCursor });
    assert.equal(registeredExport.total, '3');
    assert.equal(registeredExport.filters.createdFrom, '2026-05-01');
    assert.equal(registeredExport.filters.createdTo, '2026-05-01');
    assert.deepEqual((await listFxQuotes(db, checker, { ...createdOnCut, createdFrom: '2026-05-02', createdTo: '2026-05-02' })).quotes, []);
    const registrationAndReview = await listFxQuotes(db, checker, {
      ...range, createdFrom: '2026-05-01', createdTo: '2026-05-01', reviewedFrom: '2026-05-02',
    });
    assert.deepEqual(registrationAndReview.quotes.map(row => row.id), [pendingVersionId]);
    await assert.rejects(listFxQuotes(null, checker, { createdFrom: '2026-05-02', createdTo: '2026-05-01' }),
      { code: 'INVALID_FX_CREATED_RANGE' });
    const ageSelection = { ...range, asOf, minPendingDays: '0', limit: '1' };
    const pendingAgePage = await listFxQuotes(db, checker, ageSelection);
    assert.deepEqual(pendingAgePage.quotes.map(row => [row.id, row.pendingDays]), [[pendingVersionId, 0]]);
    assert.equal(pendingAgePage.total, '1');
    assert.equal(pendingAgePage.nextCursor, null);
    const pendingAgeFile = await exportFxQuotes(db, checker, ageSelection);
    assert.equal(pendingAgeFile.filters.minPendingDays, 0);
    assert.deepEqual(pendingAgeFile.quotes, pendingAgePage.quotes);
    assert.deepEqual((await listFxQuotes(db, checker, { ...ageSelection, minPendingDays: '1' })).quotes, []);
    assert.deepEqual((await listFxQuotes(db, checker, { ...ageSelection, asOf: '2026-05-02' })).quotes, []);
    const versionAtCutoff = await compareFxQuoteVersion(db, checker, pendingVersionId, { asOf, reviewAction: '1' });
    assert.equal(versionAtCutoff.asOf, asOf);
    assert.deepEqual(versionAtCutoff.reviewAction, { allowed: false, blocker: 'FX_HISTORICAL_READ_ONLY' });
    assert.deepEqual([versionAtCutoff.quote.status, versionAtCutoff.quote.reviewReason, versionAtCutoff.previousApproval.rate, versionAtCutoff.difference],
      ['PENDING', null, '5.01', '0.01']);
    const historicalDossier = await exportFxQuoteDossier(db, checker, pendingVersionId, { asOf });
    assert.deepEqual([historicalDossier.asOf, historicalDossier.quote.status, historicalDossier.quote.reviewedBy], [asOf, 'PENDING', null]);
    assert.equal((await compareFxQuoteVersion(db, checker, pendingVersionId, { asOf: '2026-05-02' })).quote.status, 'APPROVED');
    await assert.rejects(exportFxQuoteDossier(db, checker, pendingVersionId, { asOf: '2026-04-30' }), { code: 'FX_QUOTE_NOT_FOUND' });
    await assert.rejects(compareFxQuoteVersion(db, { ...checker, companyId: 'b' }, pendingVersionId, { asOf }), { code: 'FX_QUOTE_NOT_FOUND' });
    assert.deepEqual((await listFxQuotes(db, checker, { ...range, asOf, reviewedFrom: '2026-05-02' })).quotes, []);
    assert.deepEqual((await listFxQuotes(db, checker, { ...range, asOf, approvalUse: 'HISTORICAL' })).quotes, []);
    assert.deepEqual((await listFxQuotes(db, checker, { ...range, asOf: '2026-05-02', approvalUse: 'HISTORICAL' })).quotes.map(row => row.rate), ['5.01']);
    assert.deepEqual((await listFxQuotes(db, { ...checker, companyId: 'b' }, { ...range, asOf })).quotes, []);
    await assert.rejects(listFxQuotes(null, checker, { asOf: '2026-02-30' }), { code: 'INVALID_FX_REGISTRY_CUTOFF' });
    const compared = await compareFxCoverage(db, checker, { ...range, compareSource, asOf });
    assert.equal(compared.filters.asOf, asOf);
    assert.equal(compared.days[0].secondary.status, 'PENDING');
    assert.equal(compared.days[0].difference, null);
    assert.equal(compared.summary.primaryOnly, 1);
    const nextDay = await compareFxCoverage(db, checker, { ...range, compareSource, asOf: '2026-05-02' });
    assert.equal(nextDay.days[0].primary.approvedQuote.rate, '5.02');
    assert.equal(nextDay.days[0].difference, '0.03');
    await assert.rejects(readFxCoverage(null, checker, { ...range, asOf: '2026-02-30' }), { code: 'INVALID_FX_COVERAGE_CUTOFF' });
  });
});
