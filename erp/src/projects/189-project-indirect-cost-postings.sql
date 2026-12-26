ALTER TABLE erp_ledger_entry DROP CONSTRAINT erp_ledger_entry_module_check;
ALTER TABLE erp_ledger_entry ADD CONSTRAINT erp_ledger_entry_module_check CHECK (
    module IN ('purchase', 'sales', 'opening_balance', 'correction', 'depreciation', 'asset_acquisition',
        'asset_disposal', 'result_closing', 'project_indirect_cost')
);

ALTER TABLE erp_project_indirect_cost ADD UNIQUE (company_id, branch_id, project_id, id);

CREATE TABLE erp_project_indirect_cost_posting (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    project_id uuid NOT NULL,
    cost_id uuid NOT NULL,
    debit_account text NOT NULL CHECK (debit_account ~ '^[A-Z0-9][A-Z0-9._-]{0,39}$'),
    credit_account text NOT NULL CHECK (credit_account ~ '^[A-Z0-9][A-Z0-9._-]{0,39}$' AND credit_account <> debit_account),
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400),
    status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reviewed_by text CHECK (reviewed_by <> created_by),
    reviewed_at timestamptz CHECK (reviewed_at >= created_at),
    review_reason text CHECK (length(btrim(review_reason)) BETWEEN 1 AND 400),
    effective_at timestamptz,
    posted_entry_id bigint UNIQUE REFERENCES erp_ledger_entry(id),
    FOREIGN KEY (company_id, branch_id, project_id, cost_id)
        REFERENCES erp_project_indirect_cost(company_id, branch_id, project_id, id),
    CHECK ((status = 'PENDING' AND reviewed_by IS NULL AND reviewed_at IS NULL AND review_reason IS NULL)
        OR (status <> 'PENDING' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND review_reason IS NOT NULL)),
    CHECK ((status = 'APPROVED' AND effective_at IS NOT NULL AND posted_entry_id IS NOT NULL)
        OR (status <> 'APPROVED' AND effective_at IS NULL AND posted_entry_id IS NULL))
);

CREATE UNIQUE INDEX erp_project_indirect_cost_posting_live
    ON erp_project_indirect_cost_posting(cost_id) WHERE status <> 'REJECTED';
CREATE INDEX erp_project_indirect_cost_posting_history
    ON erp_project_indirect_cost_posting(cost_id, created_at DESC, id DESC);

CREATE FUNCTION erp_guard_project_indirect_cost_posting() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.status = 'PENDING' THEN RETURN NEW; END IF;
    ELSIF TG_OP = 'UPDATE' THEN
        IF OLD.status = 'PENDING' AND NEW.status <> 'PENDING'
           AND (to_jsonb(OLD) - ARRAY['status','reviewed_by','reviewed_at','review_reason','effective_at','posted_entry_id'])
               = (to_jsonb(NEW) - ARRAY['status','reviewed_by','reviewed_at','review_reason','effective_at','posted_entry_id']) THEN
            RETURN NEW;
        END IF;
    END IF;
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Project indirect cost posting history is immutable';
END;
$$;

CREATE TRIGGER erp_project_indirect_cost_posting_immutable
    BEFORE INSERT OR UPDATE OR DELETE ON erp_project_indirect_cost_posting
    FOR EACH ROW EXECUTE FUNCTION erp_guard_project_indirect_cost_posting();
