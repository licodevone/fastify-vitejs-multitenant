CREATE TABLE erp_purchase_quarantine (
    id uuid PRIMARY KEY,
    purchase_id uuid NOT NULL REFERENCES erp_purchase(id),
    company_id text NOT NULL,
    branch_id text NOT NULL,
    receipt_id text NOT NULL CHECK (length(receipt_id) BETWEEN 1 AND 120),
    sku text NOT NULL CHECK (length(sku) BETWEEN 1 AND 120),
    quantity bigint NOT NULL CHECK (quantity BETWEEN 1 AND 9007199254740991),
    evidence_reference text NOT NULL CHECK (length(btrim(evidence_reference)) BETWEEN 1 AND 160),
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (id, created_by),
    FOREIGN KEY (company_id, branch_id, sku) REFERENCES erp_stock_position(company_id, branch_id, sku)
);

CREATE TABLE erp_purchase_quarantine_release (
    hold_id uuid PRIMARY KEY,
    created_by text NOT NULL,
    released_by text NOT NULL CHECK (released_by <> created_by),
    released_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    release_reason text NOT NULL CHECK (length(btrim(release_reason)) BETWEEN 1 AND 400),
    FOREIGN KEY (hold_id, created_by) REFERENCES erp_purchase_quarantine(id, created_by)
);

CREATE INDEX erp_purchase_quarantine_order ON erp_purchase_quarantine(company_id, branch_id, purchase_id, receipt_id, sku);
CREATE INDEX erp_purchase_quarantine_position ON erp_purchase_quarantine(company_id, branch_id, sku);

CREATE TRIGGER erp_purchase_quarantine_append_only BEFORE UPDATE OR DELETE ON erp_purchase_quarantine
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
CREATE TRIGGER erp_purchase_quarantine_release_append_only BEFORE UPDATE OR DELETE ON erp_purchase_quarantine_release
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();

CREATE VIEW erp_active_purchase_quarantine AS
    SELECT hold.* FROM erp_purchase_quarantine hold
    WHERE NOT EXISTS (SELECT 1 FROM erp_purchase_quarantine_release release WHERE release.hold_id = hold.id);

CREATE OR REPLACE VIEW erp_lot_protected_stock AS
    SELECT company_id, branch_id, sku, (quantity - reserved)::bigint AS quantity
    FROM erp_production_lot_stock WHERE quantity > reserved
    UNION ALL
    SELECT company_id, branch_id, sku, available::bigint FROM erp_transferred_lot_custody_balance WHERE available > 0
    UNION ALL
    SELECT company_id, branch_id, sku, quantity FROM erp_active_purchase_quarantine;

CREATE FUNCTION erp_guard_purchase_quarantine_receipt() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM erp_active_purchase_quarantine hold
        WHERE hold.company_id = OLD.company_id AND hold.branch_id = OLD.branch_id AND hold.purchase_id = OLD.id
          AND NOT EXISTS (
              SELECT 1 FROM jsonb_array_elements(NEW.snapshot->'receipts') receipt
              WHERE receipt->>'id' = hold.receipt_id AND receipt->>'status' = 'RECORDED'
          )
    ) THEN
        RAISE EXCEPTION USING ERRCODE = 'P1071', MESSAGE = 'Receipt has an active quality hold';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_purchase_quarantine_receipt_guard BEFORE UPDATE OF snapshot ON erp_purchase
    FOR EACH ROW EXECUTE FUNCTION erp_guard_purchase_quarantine_receipt();
