CREATE TABLE erp_liquidity_plan (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    reference text NOT NULL CHECK (char_length(reference) BETWEEN 1 AND 120),
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    as_of date NOT NULL,
    through_date date NOT NULL,
    opening_minor numeric(30,0) NOT NULL,
    minimum_minor numeric(30,0) NOT NULL CHECK (minimum_minor >= 0),
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id),
    UNIQUE (id, created_by),
    CHECK (through_date - as_of BETWEEN 0 AND 365)
);

CREATE UNIQUE INDEX erp_liquidity_plan_reference_unique ON erp_liquidity_plan (company_id, branch_id, lower(reference));
CREATE INDEX erp_liquidity_plan_recent ON erp_liquidity_plan (company_id, branch_id, created_at DESC, id DESC);

CREATE TABLE erp_liquidity_plan_review (
    plan_id uuid PRIMARY KEY,
    created_by text NOT NULL,
    status text NOT NULL CHECK (status IN ('APPROVED', 'REJECTED')),
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 400),
    reviewed_by text NOT NULL CHECK (reviewed_by <> created_by),
    reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (plan_id, created_by) REFERENCES erp_liquidity_plan (id, created_by)
);

CREATE TRIGGER erp_liquidity_plan_immutable BEFORE UPDATE OR DELETE ON erp_liquidity_plan
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
CREATE TRIGGER erp_liquidity_plan_review_immutable BEFORE UPDATE OR DELETE ON erp_liquidity_plan_review
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
