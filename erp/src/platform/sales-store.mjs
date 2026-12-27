import { randomUUID } from 'node:crypto';
import { validatePostingAccounts } from '../accounting/chart.mjs';
import { postJournalDelta } from '../accounting/index.mjs';
import { applySalesCashRule, applySalesRevenueRule } from '../accounting/sales-revenue-rules.mjs';
import { matchSaleBankStatementEntry, unmatchSaleBankStatementEntry } from '../bank/index.mjs';
import { applySalesAction, readSalesLotCode } from '../sales/index.mjs';
import { matchDispatchPacking } from '../sales/dispatch-packing.mjs';
import { findActiveCustomer } from '../master-data/index.mjs';
import { recordSalesLotEffects, salesStockAvailability } from '../production/lot-stock.mjs';
import { fail } from './errors.mjs';
import { moveStock, stockPosition } from './stock.mjs';
import { idempotentMutation } from './store.mjs';

function ensureStockItems(payload) {
  if (!Array.isArray(payload.items) || payload.items.length > 100) return;
  for (const item of payload.items) {
    if (typeof item?.sku !== 'string' || !item.sku.trim() || item.sku.trim().length > 120 || item.positionId !== 'principal') {
      fail(400, 'Informe um SKU válido e use a posição principal da filial.', 'INVALID_POSITION');
    }
  }
}

async function allocationInput(client, actor, payload) {
  if (!Array.isArray(payload.items) || payload.items.length > 100) return payload;
  const positions = new Map();
  for (const sku of [...new Set(payload.items.map(item => item.sku.trim()))].sort((a, b) => a.localeCompare(b))) {
    positions.set(sku, await stockPosition(client, actor, sku));
  }
  const items = [];
  for (const item of payload.items) {
    const sku = item.sku.trim();
    const lotCode = readSalesLotCode(item.lotCode);
    const availableQuantity = await salesStockAvailability(client, actor, sku, lotCode, positions.get(sku));
    items.push({ ...item, sku, lotCode, availableQuantity });
  }
  return { ...payload, items };
}

function stockDeltas(effects) {
  const changes = new Map();
  for (const { sku, kind, quantity } of effects) {
    const change = changes.get(sku) ?? { onHand: 0, reserved: 0 };
    switch (kind) {
      case 'RESERVE': change.reserved += quantity; break;
      case 'SHIP_RESERVED': change.onHand -= quantity; change.reserved -= quantity; break;
      case 'RELEASE_RESERVED': change.reserved -= quantity; break;
      case 'RETURN': change.onHand += quantity; break;
      default: throw new Error(`Efeito de estoque desconhecido: ${kind}`);
    }
    changes.set(sku, change);
  }
  return changes;
}

async function registerReference(client, actor, orderId, action, payload) {
  const fields = { invoice: 'invoiceId', collect: 'receiptId', refund: 'refundId' };
  if (!Object.hasOwn(fields, action)) return;
  const reference = payload[fields[action]].normalize('NFC').trim().toLowerCase();
  const result = await client.query(
    `INSERT INTO erp_sales_reference (company_id, kind, external_id, order_id) VALUES ($1, $2, $3, $4)
     ON CONFLICT DO NOTHING`, [actor.companyId, action, reference, orderId],
  );
  if (!result.rowCount) fail(409, 'Esta referência já foi utilizada nesta empresa.', 'DUPLICATE_REFERENCE');
}

export function createSalesStore(pool) {
  async function get(actor, id, db = pool, lock = false) {
    const result = await db.query(
      `SELECT snapshot FROM erp_sales_order WHERE company_id = $1 AND branch_id = $2 AND id = $3 ${lock ? 'FOR UPDATE' : ''}`,
      [actor.companyId, actor.branchId, id],
    );
    if (!result.rowCount) fail(404, 'Pedido de venda não encontrado.', 'SALES_ORDER_NOT_FOUND');
    return result.rows[0].snapshot;
  }

  async function mutateWithClient(client, { actor, id, action, payload }) {
    const previous = id ? await get(actor, id, client, true) : null;
    if (['allocate', 'ship', 'return', 'release'].includes(action)) ensureStockItems(payload);
    const input = { ...(action === 'allocate' && actor.role === 'warehouse' ? await allocationInput(client, actor, payload) : payload) };
    delete input.customerPartner;
    if (action === 'create' && actor.role === 'sales' && payload.customerId !== undefined) {
      input.customerPartner = await findActiveCustomer(client, actor, payload.customerId);
      input.customer = input.customerPartner.name;
    }
    const order = applySalesAction(previous, action, { ...input, ...(id ? {} : { id: randomUUID() }) }, actor);
    if (action === 'ship') {
      const shipment = order.shipments.at(-1);
      const packingId = await matchDispatchPacking(client, actor, order.id, shipment);
      if (packingId) shipment.dispatchPackingId = packingId;
    }
    if (action === 'reconcile' || action === 'unreconcile') {
      const idField = Object.hasOwn(input, 'refundId') ? 'refundId' : 'receiptId';
      const documents = idField === 'refundId' ? order.refunds : order.receipts;
      const targetId = order.timeline.at(-1).targetId;
      const document = documents.find(record => record.id === targetId);
      if (action === 'reconcile') {
        const matched = await matchSaleBankStatementEntry(client, actor, { statementEntryId: document.reconciliation.statementEntryId,
          order: previous, [idField]: targetId });
        document.reconciliation = { ...document.reconciliation, ...matched };
      } else {
        await unmatchSaleBankStatementEntry(client, actor, {
          statementEntryId: document.reconciliationHistory.at(-1).statementEntryId, saleId: order.id, [idField]: targetId,
        });
      }
    }
    if (action === 'invoice') await applySalesRevenueRule(client, actor, order.journal.at(-1));
    if (action === 'collect' || action === 'refund') await applySalesCashRule(client, actor, order.journal.at(-1));
    if (action === 'return') {
      const { invoiceId } = order.returns.at(-1);
      const invoiceEntry = previous.journal.find(entry => entry.kind === 'INVOICE' && entry.reference === invoiceId);
      if (invoiceEntry?.returnAccount) {
        const returnEntry = order.journal.at(-1);
        returnEntry.lines.find(line => line.account === 'SALES_RETURNS').account = invoiceEntry.returnAccount;
        returnEntry.revenueRuleId = invoiceEntry.revenueRuleId;
      }
    }
    await validatePostingAccounts(client, actor, order.journal.slice(previous?.journal.length ?? 0).flatMap(entry => entry.lines));
    await postJournalDelta(client, actor, { module: 'sales', documentId: order.id,
      previousEntries: previous?.journal, entries: order.journal });
    const newEffects = order.stockEffects.slice(previous?.stockEffects.length ?? 0);
    const deltas = stockDeltas(newEffects);
    if (newEffects.some(effect => effect.lotCode)) {
      for (const sku of [...deltas.keys()].sort((a, b) => a.localeCompare(b))) await stockPosition(client, actor, sku);
      await recordSalesLotEffects(client, actor, order.id, newEffects);
    }
    await moveStock(client, actor, 'sales', order.id, deltas);
    if (id) {
      await client.query('UPDATE erp_sales_order SET snapshot = $2, updated_at = clock_timestamp() WHERE id = $1', [id, order]);
    } else {
      await client.query('INSERT INTO erp_sales_order (id, company_id, branch_id, snapshot) VALUES ($1, $2, $3, $4)',
        [order.id, actor.companyId, actor.branchId, order]);
    }
    await registerReference(client, actor, order.id, action, payload);
    return order;
  }

  return {
    get,
    async list(actor) {
      const { rows } = await pool.query(
        `SELECT snapshot FROM erp_sales_order WHERE company_id = $1 AND branch_id = $2 ORDER BY updated_at DESC, id DESC`,
        [actor.companyId, actor.branchId],
      );
      return rows.map(row => row.snapshot);
    },
    mutateWithClient,
    async mutate({ actor, id, action, payload, key }) {
      return idempotentMutation(pool, actor, key, { module: 'sales', id, action, payload },
        client => mutateWithClient(client, { actor, id, action, payload }));
    },
  };
}
