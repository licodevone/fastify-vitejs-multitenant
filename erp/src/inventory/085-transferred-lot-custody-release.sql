CREATE TABLE erp_transferred_lot_release (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    report_id uuid NOT NULL REFERENCES erp_production_lot_stock(report_id),
    quantity bigint NOT NULL CHECK (quantity BETWEEN 1 AND 9007199254740991),
    evidence_reference text NOT NULL CHECK (length(evidence_reference) BETWEEN 1 AND 160),
    reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (id, created_by),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch(company_id, id)
);

CREATE INDEX erp_transferred_lot_release_scope ON erp_transferred_lot_release(company_id, branch_id, created_at DESC, id DESC);

CREATE TABLE erp_transferred_lot_release_review (
    release_id uuid PRIMARY KEY,
    created_by text NOT NULL,
    status text NOT NULL CHECK (status IN ('APPROVED', 'REJECTED')),
    reviewed_by text NOT NULL CHECK (reviewed_by <> created_by),
    reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 400),
    UNIQUE (release_id, status),
    FOREIGN KEY (release_id, created_by) REFERENCES erp_transferred_lot_release(id, created_by)
);

CREATE TABLE erp_transferred_lot_release_allocation (
    release_id uuid NOT NULL,
    status text NOT NULL DEFAULT 'APPROVED' CHECK (status = 'APPROVED'),
    receipt_id bigint NOT NULL,
    sku text NOT NULL,
    lot_code text NOT NULL,
    quantity bigint NOT NULL CHECK (quantity BETWEEN 1 AND 9007199254740991),
    PRIMARY KEY (release_id, receipt_id, sku, lot_code),
    FOREIGN KEY (release_id, status) REFERENCES erp_transferred_lot_release_review(release_id, status),
    FOREIGN KEY (receipt_id, sku, lot_code) REFERENCES erp_transferred_lot_custody(receipt_id, sku, lot_code)
);

CREATE INDEX erp_transferred_lot_release_allocation_receipt
    ON erp_transferred_lot_release_allocation(receipt_id, sku, lot_code);

CREATE TRIGGER erp_transferred_lot_release_append_only BEFORE UPDATE OR DELETE ON erp_transferred_lot_release
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
CREATE TRIGGER erp_transferred_lot_release_review_append_only BEFORE UPDATE OR DELETE ON erp_transferred_lot_release_review
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
CREATE TRIGGER erp_transferred_lot_release_allocation_append_only BEFORE UPDATE OR DELETE ON erp_transferred_lot_release_allocation
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();

CREATE VIEW erp_transferred_lot_custody_balance AS
    SELECT custody.*, custody.quantity - COALESCE(released.quantity, 0) AS available
    FROM erp_transferred_lot_custody custody
    LEFT JOIN LATERAL (
        SELECT sum(allocation.quantity) AS quantity FROM erp_transferred_lot_release_allocation allocation
        WHERE allocation.receipt_id = custody.receipt_id AND allocation.sku = custody.sku AND allocation.lot_code = custody.lot_code
    ) released ON true;

CREATE OR REPLACE VIEW erp_lot_protected_stock AS
    SELECT company_id, branch_id, sku, (quantity - reserved)::bigint AS quantity
    FROM erp_production_lot_stock WHERE quantity > reserved
    UNION ALL
    SELECT company_id, branch_id, sku, available::bigint FROM erp_transferred_lot_custody_balance WHERE available > 0;
