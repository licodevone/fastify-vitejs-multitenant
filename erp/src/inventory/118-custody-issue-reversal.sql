ALTER TABLE erp_transferred_lot_release ADD UNIQUE (id, company_id, branch_id, purpose);

CREATE TABLE erp_custody_issue_reversal (
    id uuid PRIMARY KEY,
    issue_id uuid NOT NULL,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    issue_purpose text NOT NULL DEFAULT 'ISSUE' CHECK (issue_purpose = 'ISSUE'),
    issue_status text NOT NULL DEFAULT 'APPROVED' CHECK (issue_status = 'APPROVED'),
    evidence_reference text NOT NULL CHECK (length(btrim(evidence_reference)) BETWEEN 1 AND 160),
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (id, issue_id, created_by),
    FOREIGN KEY (issue_id, company_id, branch_id, issue_purpose)
        REFERENCES erp_transferred_lot_release(id, company_id, branch_id, purpose),
    FOREIGN KEY (issue_id, issue_status) REFERENCES erp_transferred_lot_release_review(release_id, status)
);

CREATE INDEX erp_custody_issue_reversal_scope ON erp_custody_issue_reversal(company_id, branch_id, created_at DESC, id DESC);
CREATE INDEX erp_custody_issue_reversal_issue ON erp_custody_issue_reversal(issue_id);

CREATE TABLE erp_custody_issue_reversal_review (
    reversal_id uuid PRIMARY KEY,
    issue_id uuid NOT NULL,
    created_by text NOT NULL,
    status text NOT NULL CHECK (status IN ('APPROVED', 'REJECTED')),
    reviewed_by text NOT NULL CHECK (reviewed_by <> created_by),
    reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400),
    FOREIGN KEY (reversal_id, issue_id, created_by) REFERENCES erp_custody_issue_reversal(id, issue_id, created_by)
);

CREATE UNIQUE INDEX erp_custody_issue_reversal_approved ON erp_custody_issue_reversal_review(issue_id) WHERE status = 'APPROVED';

CREATE TRIGGER erp_custody_issue_reversal_append_only BEFORE UPDATE OR DELETE ON erp_custody_issue_reversal
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
CREATE TRIGGER erp_custody_issue_reversal_review_append_only BEFORE UPDATE OR DELETE ON erp_custody_issue_reversal_review
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();

CREATE OR REPLACE VIEW erp_transferred_lot_custody_balance AS
    SELECT custody.*, custody.quantity - COALESCE(disposed.quantity, 0) AS available
    FROM erp_transferred_lot_custody custody
    LEFT JOIN LATERAL (
        SELECT sum(allocation.quantity) AS quantity FROM erp_transferred_lot_release_allocation allocation
        WHERE allocation.receipt_id = custody.receipt_id AND allocation.sku = custody.sku AND allocation.lot_code = custody.lot_code
          AND NOT EXISTS (SELECT 1 FROM erp_custody_issue_reversal_review review
                          WHERE review.issue_id = allocation.release_id AND review.status = 'APPROVED')
    ) disposed ON true;
