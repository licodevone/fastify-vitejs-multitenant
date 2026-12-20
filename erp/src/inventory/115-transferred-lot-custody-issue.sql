ALTER TABLE erp_transferred_lot_release ADD COLUMN purpose text NOT NULL DEFAULT 'RELEASE'
    CHECK (purpose IN ('RELEASE', 'ISSUE'));

CREATE INDEX erp_transferred_lot_disposition_scope
    ON erp_transferred_lot_release(company_id, branch_id, purpose, created_at DESC, id DESC);
