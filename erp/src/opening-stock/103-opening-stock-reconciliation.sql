CREATE TABLE erp_opening_stock_reconciliation (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    batch_id uuid NOT NULL,
    reference text NOT NULL,
    cutoff_date date NOT NULL,
    rows jsonb NOT NULL CHECK (jsonb_typeof(rows) = 'array' AND jsonb_array_length(rows) BETWEEN 1 AND 250),
    difference_count integer NOT NULL CHECK (difference_count >= 0),
    rows_truncated boolean NOT NULL,
    evidence_reference text NOT NULL CHECK (length(trim(evidence_reference)) BETWEEN 1 AND 160),
    reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (company_id, branch_id, batch_id) REFERENCES erp_opening_stock_batch (company_id, branch_id, id),
    UNIQUE (id, created_by)
);

CREATE INDEX erp_opening_stock_reconciliation_scope ON erp_opening_stock_reconciliation
    (company_id, branch_id, created_at DESC, id DESC);
CREATE INDEX erp_opening_stock_reconciliation_batch ON erp_opening_stock_reconciliation
    (batch_id, created_at DESC, id DESC);
CREATE INDEX erp_opening_stock_movement_source ON erp_stock_movement
    (company_id, branch_id, source_id, sku) WHERE source_type = 'opening_stock';

CREATE TABLE erp_opening_stock_reconciliation_review (
    reconciliation_id uuid PRIMARY KEY,
    created_by text NOT NULL,
    status text NOT NULL CHECK (status IN ('APPROVED', 'REJECTED')),
    review_reason text NOT NULL CHECK (length(trim(review_reason)) BETWEEN 1 AND 400),
    reviewed_by text NOT NULL CHECK (reviewed_by <> created_by),
    reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (reconciliation_id, created_by) REFERENCES erp_opening_stock_reconciliation (id, created_by)
);

CREATE FUNCTION erp_opening_stock_reconciliation_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Opening stock reconciliation evidence is immutable';
END;
$$;

CREATE TRIGGER erp_opening_stock_reconciliation_immutable BEFORE UPDATE OR DELETE ON erp_opening_stock_reconciliation
    FOR EACH ROW EXECUTE FUNCTION erp_opening_stock_reconciliation_immutable();
CREATE TRIGGER erp_opening_stock_reconciliation_review_immutable BEFORE UPDATE OR DELETE ON erp_opening_stock_reconciliation_review
    FOR EACH ROW EXECUTE FUNCTION erp_opening_stock_reconciliation_immutable();
