import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { applyPurchaseAction } from '../procurement/index.mjs';
import { validatePostingAccounts } from '../accounting/chart.mjs';
import { applyPurchasePaymentRule } from '../accounting/purchase-payment-rules.mjs';
import { postJournalDelta } from '../accounting/index.mjs';
import { findActiveSupplier } from '../master-data/index.mjs';
import { applyPurchaseBudget } from '../budget/index.mjs';
import { matchBankStatementEntry, unmatchPurchaseBankStatementEntry } from '../bank/index.mjs';
import { fail } from './errors.mjs';
import { branches, companies } from './organization.mjs';
import { moveStock, purchaseStockChanges } from './stock.mjs';

export async function transaction(pool, execute, { consistentSnapshot = false } = {}) {
  const client = await pool.connect();
  let discardClient;
  try {
    await client.query(consistentSnapshot ? 'BEGIN ISOLATION LEVEL REPEATABLE READ' : 'BEGIN');
    const result = await execute(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch (rollbackError) { discardClient = rollbackError; }
    throw error;
  } finally {
    client.release(discardClient);
  }
}

export async function migrate(pool) {
  const migrationFiles = [
    '001-initial.sql', '002-stock-and-sales.sql', '003-sales-references.sql',
    '../accounting/004-accounting.sql', '../master-data/005-master-data.sql', '../fiscal/006-incoming-nfe.sql',
    '../inventory/007-inventory-counts.sql', '../master-data/008-partner-tax-country.sql',
    '../accounting/009-chart-of-accounts.sql', '../manufacturing/010-bills-of-materials.sql',
    '../production/011-production-orders.sql', '../quality/012-quality.sql', '../maintenance/013-maintenance.sql',
    '../projects/014-projects.sql', '../crm/015-crm.sql',
    '../hr/016-hr-registry.sql', '../transport/017-transport.sql', '../governance/018-governance.sql',
    '../consolidation/019-consolidation-groups.sql', '../budget/020-purchase-budgets.sql', '../assets/021-fixed-assets.sql',
    '../bank/022-bank-statement.sql', '../fx/023-fx-quotes.sql', '../regulatory/024-regulatory-changes.sql',
    '../tax-rules/025-tax-rule-versions.sql', '../fiscal-out/026-outbound-fiscal-drafts.sql', '../privacy/027-privacy-requests.sql',
    '../service-fiscal/028-service-fiscal-drafts.sql', '../rollout/029-rollout-waves.sql',
    '../opening-stock/030-opening-stock.sql', '../payroll/031-payroll-inputs.sql', '../transport-fiscal/032-transport-fiscal.sql',
    '../accounting-opening/033-accounting-opening.sql', '../bank/034-sale-bank-reconciliation.sql', '../planning/035-material-policies.sql',
    '../planning/036-replenishment-proposals.sql', '../maintenance/037-maintenance-plans.sql',
    '../maintenance/038-maintenance-plan-timezone.sql',
    '../production/039-production-reports.sql', '../crm/040-crm-contacts.sql', '../access-review/041-access-review.sql',
    '../maintenance/042-maintenance-parts.sql', '../quality/043-quality-specifications.sql',
    '../production/044-production-loss.sql', '../maintenance/045-maintenance-asset-links.sql', '../planning/046-replenishment-conversions.sql',
    '../planning/047-replenishment-purchase-conversions.sql', '../production/048-production-loss-reversal.sql',
    '../inventory/049-stock-movement-index.sql',
    '../manufacturing/050-manufacturing-routings.sql', '../crm/051-crm-quotations.sql',
    '../production/052-route-execution.sql', '../crm/053-crm-quotation-sales.sql', '../transport/054-transport-loads.sql',
    '../transport/055-transport-freight.sql', '../crm/056-crm-service.sql',
    '../crm/057-crm-service-levels.sql', '../planning/058-production-resource-schedule.sql', '../transport/059-transport-freight-contracts.sql',
    '../crm/060-crm-customer-portal.sql',
    '../production/061-production-output-lots.sql',
    '../production/062-production-lot-stock.sql', '../rollout/063-rollout-parallel-run.sql', '../localization/064-cross-border-evidence.sql',
    '../production/065-sales-production-lots.sql', '../consolidation/066-intercompany-reconciliation.sql', '../rollout/067-rollout-rehearsals.sql',
    '../production/068-sales-lot-returns.sql', '../rollout/069-rollout-cutover-windows.sql', '../planning/070-production-resource-calendar.sql',
    '../production/071-production-lot-quality.sql', '../rollout/072-rollout-support.sql',
    '../inventory/073-stock-transfers.sql', '../accounting/074-accounting-corrections.sql', '../production/075-production-lot-expiry.sql',
    '../inventory/076-stock-transfer-receipts.sql', '../accounting-opening/077-corrected-opening.sql', '../inventory/078-stock-locations.sql',
    '../treasury/079-liquidity-plans.sql', '../sales/080-shipment-packaging.sql', '../budget/081-budget-usage-index.sql',
    '../inventory/082-transferred-lot-custody.sql', '../sales/083-dispatch-packing.sql', '../assets/084-asset-depreciation.sql',
    '../inventory/085-transferred-lot-custody-release.sql', '../assets/086-asset-acquisition.sql', '../inventory/087-stock-serial-registry.sql',
    '../assets/088-asset-disposal.sql', '../inventory/089-stock-serial-issues.sql', '../governance/090-control-effectiveness.sql',
    '../inventory/091-stock-serial-returns.sql', '../rollout/092-rollout-exceptions.sql',
    '../crm/093-crm-service-escalations.sql', '../tax-rules/094-tax-catalog-publications.sql',
    '../planning/095-production-weekly-calendar.sql', '../maintenance/097-maintenance-part-reversals.sql',
    '../projects/098-project-staffing.sql', '../observability/099-operational-alerts.sql', '../migration/100-master-import-reconciliation.sql',
    '../projects/101-project-labor-costs.sql', '../opening-stock/103-opening-stock-reconciliation.sql',
    '../projects/104-project-contracts.sql', '../observability/105-operational-metrics-history.sql',
    '../projects/106-project-billing.sql', '../inventory/107-purchase-receipt-quarantine.sql',
    '../bank/109-sale-refund-bank-reconciliation.sql',
    '../production/111-production-input-lots.sql',
    '../inventory/112-inventory-adjustment-review.sql', '../projects/113-project-indirect-costs.sql',
    '../projects/114-project-milestone-acceptance.sql',
    '../inventory/115-transferred-lot-custody-issue.sql', '../governance/116-control-test-schedules.sql',
    '../transport/117-transport-promised-delivery.sql',
    '../inventory/118-custody-issue-reversal.sql', '../governance/119-control-test-recurrences.sql',
    '../projects/122-project-budget-revisions.sql',
    '../inventory/125-purchase-quarantine-sampling.sql',
    '../maintenance/126-maintenance-part-cost-basis.sql',
    '../rollout/128-rollout-evidence-attestations.sql',
    '../inventory/130-supplier-corrective-actions.sql',
    '../maintenance/131-maintenance-part-account-mapping.sql',
    '../inventory/132-supplier-corrective-deadlines.sql',
    '../maintenance/133-maintenance-part-posting-drafts.sql',
    '../production/134-route-step-lifecycle.sql',
    '../accounting/135-result-closing-proposals.sql',
    '../accounting/136-result-closing-postings.sql',
    '../accounting/137-result-closing-reversals.sql',
    '../production/138-production-output-reversals.sql',
    '../accounting/139-result-closing-reapplications.sql',
    '../quality/140-quality-treatment-event-cutoff.sql',
    '../projects/177-project-contract-customer.sql',
    '../projects/178-project-contract-customer-amendments.sql',
    '../inventory/179-inventory-adjustment-posting-rules.sql',
    '../inventory/180-inventory-adjustment-valuation-basis.sql',
    '../projects/181-project-billing-fiscal-queue.sql',
    '../inventory/182-inventory-adjustment-valuation-reconciliations.sql',
    '../projects/183-project-billing-fiscal-reference.sql',
    '../inventory/184-inventory-adjustment-valuation-reconciliation-queue.sql',
    '../planning/185-replenishment-replacement.sql',
    '../bank/186-bank-statement-import-receipts.sql',
    '../bank/187-bank-statement-import-receipt-lines.sql',
    '../bank/188-bank-statement-reconciliation-events.sql',
    '../projects/189-project-indirect-cost-postings.sql',
    '../maintenance/192-maintenance-part-valuation-declarations.sql',
    '../opening-stock/193-opening-stock-evidence-digest.sql',
    '../accounting/194-sales-revenue-rules.sql',
    '../observability/195-tax-publication-alert-index.sql',
    '../accounting/196-sales-return-accounts.sql',
    '../accounting/197-sales-collection-accounts.sql',
    '../accounting/198-sales-refund-accounts.sql',
    '../accounting/199-purchase-payment-rules.sql',
    '../observability/208-project-billing-fiscal-reference-alert-index.sql',
    '../access-review/209-access-removal-evidence.sql',
    '../observability/210-transport-fiscal-preview-alert-index.sql',
    '../inventory/211-inventory-valuation-resubmission.sql',
    '../inventory/212-inventory-basis-receipt-source.sql',
    '../migration/215-master-import-manifest-evidence.sql',
    '../inventory/216-inventory-valuation-basis-withdrawal.sql',
    '../rollout/217-rollout-pilot-acceptances.sql',
    '../bank/219-bank-balance-evidence.sql',
    '../fiscal/220-incoming-nfe-internal-tests.sql',
    '../inventory/221-inventory-posting-evidence-records.sql',
    '../observability/223-bank-balance-evidence-alert-index.sql',
    '../access-review/225-access-removal-verification.sql',
    '../observability/226-nfe-internal-test-alert-index.sql',
    '../inventory/227-inventory-posting-evidence-review.sql',
    '../observability/228-inventory-posting-evidence-alert-index.sql',
    '../fiscal/229-incoming-nfe-internal-test-review.sql',
    '../observability/230-master-import-manifest-alert-index.sql',
    '../observability/231-rollout-parallel-alert-index.sql',
    '../inventory/232-inventory-adjustment-official-valuation.sql',
    '../inventory/233-inventory-adjustment-postings.sql',
    '../inventory/234-inventory-adjustment-posting-reversals.sql',
    '../bank/235-bank-projected-document-review.sql',
    '../observability/236-rollout-rehearsal-alert-index.sql',
    '../observability/237-cross-border-alert-index.sql',
    '../observability/238-nfe-internal-test-review-alert-index.sql',
    '../inventory/239-stock-transfer-movement-check-index.sql',
    '../observability/240-rollout-cutover-window-alert-index.sql',
  ];
  await transaction(pool, async client => {
    await client.query('SELECT pg_advisory_xact_lock(115180, 1)');
    await client.query('CREATE TABLE IF NOT EXISTS erp_migration (version integer PRIMARY KEY)');
    const current = new Set((await client.query('SELECT version FROM erp_migration')).rows.map(row => row.version));
    for (const [index, file] of migrationFiles.entries()) {
      const version = index + 1;
      if (current.has(version)) continue;
      await client.query(await readFile(new URL(file, import.meta.url), 'utf8'));
      if (version === 1) {
        for (const company of companies) {
          await client.query('INSERT INTO erp_company (id, name) VALUES ($1, $2)', [company.id, company.name]);
        }
        for (const branch of branches) {
          await client.query('INSERT INTO erp_branch (company_id, id, name, jurisdiction) VALUES ($1, $2, $3, $4)',
            [branch.companyId, branch.id, branch.name, branch.jurisdiction]);
        }
      }
      await client.query('INSERT INTO erp_migration (version) VALUES ($1)', [version]);
    }
  });
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  const fields = Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`);
  return `{${fields.join(',')}}`;
}

export async function idempotentMutation(pool, actor, key, intent, mutate, { consistentSnapshot = false } = {}) {
  const fingerprint = stableJson(intent);
  const requestKey = [actor.companyId, actor.branchId, actor.id, key];
  const execute = async client => {
    const reservation = await client.query(
      `INSERT INTO erp_action_request (company_id, branch_id, actor_id, request_key, fingerprint)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
      [...requestKey, fingerprint],
    );
    if (!reservation.rowCount) {
      const saved = (await client.query(
        `SELECT fingerprint, result FROM erp_action_request
         WHERE company_id = $1 AND branch_id = $2 AND actor_id = $3 AND request_key = $4`, requestKey,
      )).rows[0];
      if (saved.fingerprint !== fingerprint) fail(409, 'Esta chave já foi usada em outra operação.', 'IDEMPOTENCY_CONFLICT');
      return saved.result;
    }
    const result = await mutate(client);
    await client.query(
      `UPDATE erp_action_request SET result = $5
       WHERE company_id = $1 AND branch_id = $2 AND actor_id = $3 AND request_key = $4`,
      [...requestKey, result],
    );
    return result;
  };
  for (let attempt = 0; ; attempt++) {
    try {
      return await transaction(pool, execute, { consistentSnapshot });
    } catch (error) {
      if (!consistentSnapshot || error.code !== '40001') throw error;
      if (attempt === 2) fail(409, 'Os dados mudaram durante a operação. Repita a solicitação.', 'CONCURRENT_SNAPSHOT_CHANGE');
    }
  }
}

async function reserveReference(client, purchase, action, payload) {
  const references = {
    invoice: [purchase.supplier, payload.invoiceId],
    pay: ['', payload.paymentId],
    reconcile: ['', payload.reference],
    reverse: ['', payload.type === 'payment' ? payload.reference : undefined],
  };
  const reference = Object.hasOwn(references, action) ? references[action] : undefined;
  if (!reference || typeof reference[0] !== 'string' || typeof reference[1] !== 'string') return;
  const [issuer, externalId] = reference.map(value => value.normalize('NFC').trim().toLowerCase());
  const reserved = await client.query(
    `INSERT INTO erp_external_reference (company_id, kind, issuer, external_id, purchase_id)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
    [purchase.companyId, action === 'reverse' ? 'reconcile' : action, issuer, externalId, purchase.id],
  );
  if (!reserved.rowCount) fail(409, 'Esta referência já foi utilizada nesta empresa.', 'DUPLICATE_REFERENCE');
}

async function mutateWithClient(client, { actor, id, action, payload, key }) {
  let previous = null;
  if (id) {
    const current = await client.query(
      `SELECT snapshot FROM erp_purchase
       WHERE company_id = $1 AND branch_id = $2 AND id = $3 FOR UPDATE`,
      [actor.companyId, actor.branchId, id],
    );
    if (!current.rowCount) fail(404, 'Compra não encontrada.', 'PURCHASE_NOT_FOUND');
    previous = current.rows[0].snapshot;
  }

  const input = { ...payload, ...(id ? {} : { id: randomUUID() }) };
  delete input.supplierPartner;
  delete input.budget;
  delete input.bankStatement;
  if (['create', 'amend'].includes(action) && actor.role === 'requester') {
    if (payload.budget !== undefined) {
      const { budget } = payload;
      if (!budget || typeof budget.costCenterId !== 'string' || typeof budget.period !== 'string') {
        fail(400, 'Informe o centro de custo e o período do orçamento.', 'INVALID_PURCHASE_BUDGET');
      }
      input.budget = { costCenterId: budget.costCenterId, period: budget.period };
    }
    if (payload.supplierId !== undefined) {
      input.supplierPartner = await findActiveSupplier(client, actor, payload.supplierId);
      input.supplier = input.supplierPartner.name;
    } else if (previous?.supplierPartner && typeof input.supplier === 'string' && input.supplier.trim() !== previous.supplier) {
      fail(400, 'Selecione o cadastro do novo fornecedor para alterar uma compra vinculada.', 'SUPPLIER_LINK_REQUIRED');
    }
  }
  if (action === 'reconcile' && payload.statementEntryId !== undefined) {
    const entry = await matchBankStatementEntry(client, actor, { statementEntryId: payload.statementEntryId, purchase: previous, paymentId: payload.paymentId });
    input.reference = `extrato:${entry.id}`;
    input.amountMinor = entry.amountMinor;
    input.bankStatement = { id: entry.id, accountCode: entry.accountCode, reference: entry.reference };
  }
  const purchase = await applyPurchaseAction(previous, action, input, actor);
  if (action === 'pay') await applyPurchasePaymentRule(client, actor, purchase);
  if (action === 'unreconcile') {
    await unmatchPurchaseBankStatementEntry(client, actor, {
      statementEntryId: input.statementEntryId, purchaseId: purchase.id, paymentId: input.paymentId,
    });
  }
  await applyPurchaseBudget(client, actor, { previous, purchase, action });
  await validatePostingAccounts(client, actor, purchase.journal.slice(previous?.journal.length ?? 0).flatMap(entry => entry.lines));
  await postJournalDelta(client, actor, { module: 'purchase', documentId: purchase.id,
    previousEntries: previous?.journal, entries: purchase.journal });
  if (action === 'receive' || action === 'reverse') {
    await moveStock(client, actor, 'purchase', purchase.id, purchaseStockChanges(previous, purchase));
  }
  if (previous) {
    await client.query('UPDATE erp_purchase SET snapshot = $2, updated_at = clock_timestamp() WHERE id = $1',
      [purchase.id, purchase]).catch(error => {
      if (error.code === 'P1071') fail(409, 'O recebimento tem uma retenção de qualidade ativa.', 'PURCHASE_RECEIPT_QUARANTINED');
      throw error;
    });
  } else {
    await client.query('INSERT INTO erp_purchase (id, company_id, branch_id, snapshot) VALUES ($1, $2, $3, $4)',
      [purchase.id, actor.companyId, actor.branchId, purchase]);
  }
  await reserveReference(client, purchase, action, input);
  await client.query(
    'INSERT INTO erp_purchase_action (purchase_id, actor_id, action, request_key) VALUES ($1, $2, $3, $4)',
    [purchase.id, actor.id, action, key],
  );
  return purchase;
}

export function createPurchaseStore(pool) {
  return {
    mutateWithClient,
    async list(actor) {
      const { rows } = await pool.query(
        `SELECT snapshot FROM erp_purchase WHERE company_id = $1 AND branch_id = $2
         ORDER BY updated_at DESC, id DESC`,
        [actor.companyId, actor.branchId],
      );
      return rows.map(row => row.snapshot);
    },

    async get(actor, id, db = pool) {
      const result = await db.query(
        'SELECT snapshot FROM erp_purchase WHERE company_id = $1 AND branch_id = $2 AND id = $3',
        [actor.companyId, actor.branchId, id],
      );
      if (!result.rowCount) fail(404, 'Compra não encontrada.', 'PURCHASE_NOT_FOUND');
      return result.rows[0].snapshot;
    },

    async mutate({ actor, id, action, payload, key }) {
      return idempotentMutation(pool, actor, key, { id, action, payload },
        client => mutateWithClient(client, { actor, id, action, payload, key }));
    },
  };
}
