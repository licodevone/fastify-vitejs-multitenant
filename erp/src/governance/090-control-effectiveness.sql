CREATE TABLE erp_control_check (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    risk_id uuid NOT NULL,
    control_code text NOT NULL CHECK (control_code ~ '^[A-Z0-9][A-Z0-9._/-]{0,59}$'),
    period date NOT NULL CHECK (EXTRACT(DAY FROM period) = 1),
    revision integer NOT NULL CHECK (revision > 0),
    sample_count integer NOT NULL CHECK (sample_count BETWEEN 1 AND 1000000),
    passed_count integer NOT NULL CHECK (passed_count BETWEEN 0 AND sample_count),
    method text NOT NULL CHECK (length(method) BETWEEN 1 AND 1000),
    evidence_reference text NOT NULL CHECK (length(evidence_reference) BETWEEN 1 AND 160),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (company_id, branch_id, risk_id) REFERENCES erp_risk_register (company_id, branch_id, id),
    UNIQUE (risk_id, control_code, period, revision),
    UNIQUE (id, created_by)
);

CREATE INDEX erp_control_check_scope ON erp_control_check (company_id, branch_id, risk_id, period DESC, created_at DESC, id DESC);

CREATE TABLE erp_control_check_review (
    check_id uuid PRIMARY KEY,
    created_by text NOT NULL,
    decision text NOT NULL CHECK (decision IN ('approve', 'changes_requested')),
    note text NOT NULL CHECK (length(note) BETWEEN 1 AND 800),
    reviewed_by text NOT NULL CHECK (reviewed_by <> created_by),
    reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (check_id, created_by) REFERENCES erp_control_check (id, created_by)
);

CREATE TRIGGER erp_control_check_append_only BEFORE UPDATE OR DELETE ON erp_control_check
FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();

CREATE TRIGGER erp_control_check_review_append_only BEFORE UPDATE OR DELETE ON erp_control_check_review
FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
