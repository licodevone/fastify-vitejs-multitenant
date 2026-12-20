CREATE TABLE erp_stock_serial_issue (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    serial_id uuid NOT NULL,
    evidence_reference text NOT NULL CHECK (char_length(btrim(evidence_reference)) BETWEEN 1 AND 160),
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 400),
    requested_by text NOT NULL,
    requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (id, company_id, branch_id, serial_id, requested_by),
    FOREIGN KEY (company_id, branch_id, serial_id) REFERENCES erp_stock_serial (company_id, branch_id, id)
);

CREATE INDEX erp_stock_serial_issue_history
    ON erp_stock_serial_issue (company_id, branch_id, serial_id, requested_at DESC, id DESC);

CREATE TABLE erp_stock_serial_issue_review (
    issue_id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    serial_id uuid NOT NULL,
    requested_by text NOT NULL,
    status text NOT NULL CHECK (status IN ('APPROVED', 'REJECTED')),
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 400),
    reviewed_by text NOT NULL CHECK (reviewed_by <> requested_by),
    reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (issue_id, company_id, branch_id, serial_id, requested_by)
        REFERENCES erp_stock_serial_issue (id, company_id, branch_id, serial_id, requested_by)
);

CREATE UNIQUE INDEX erp_stock_serial_single_physical_issue
    ON erp_stock_serial_issue_review (company_id, branch_id, serial_id) WHERE status = 'APPROVED';

CREATE TRIGGER erp_stock_serial_issue_immutable BEFORE UPDATE OR DELETE ON erp_stock_serial_issue
    FOR EACH ROW EXECUTE FUNCTION erp_preserve_stock_serial();

CREATE TRIGGER erp_stock_serial_issue_review_immutable BEFORE UPDATE OR DELETE ON erp_stock_serial_issue_review
    FOR EACH ROW EXECUTE FUNCTION erp_preserve_stock_serial();
