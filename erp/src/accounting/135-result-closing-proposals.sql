CREATE TABLE erp_result_closing_proposal (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    period date NOT NULL,
    equity_account text NOT NULL,
    snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
    status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
    created_by text NOT NULL CHECK (btrim(created_by) <> ''),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 400),
    reviewed_by text CHECK (btrim(reviewed_by) <> '' AND reviewed_by <> created_by),
    reviewed_at timestamptz CHECK (reviewed_at >= created_at),
    review_reason text CHECK (char_length(btrim(review_reason)) BETWEEN 1 AND 400),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id),
    FOREIGN KEY (company_id, period) REFERENCES erp_accounting_period (company_id, period),
    FOREIGN KEY (company_id, equity_account) REFERENCES erp_chart_account (company_id, code),
    CHECK ((status = 'PENDING' AND reviewed_by IS NULL AND reviewed_at IS NULL AND review_reason IS NULL)
        OR (status <> 'PENDING' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND review_reason IS NOT NULL))
);

CREATE UNIQUE INDEX erp_result_closing_one_pending
    ON erp_result_closing_proposal (company_id, branch_id, period) WHERE status = 'PENDING';
CREATE INDEX erp_result_closing_history
    ON erp_result_closing_proposal (company_id, branch_id, period DESC, created_at DESC, id DESC);

CREATE FUNCTION erp_guard_result_closing_proposal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Result closing proposal history is immutable';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'PENDING' THEN
            RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Result closing proposal starts pending';
        END IF;
        RETURN NEW;
    END IF;
    IF OLD.status <> 'PENDING' OR NEW.status = 'PENDING'
       OR (to_jsonb(OLD) - ARRAY['status','reviewed_by','reviewed_at','review_reason'])
          IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['status','reviewed_by','reviewed_at','review_reason']) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Result closing proposal history is immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_result_closing_proposal_history BEFORE INSERT OR UPDATE OR DELETE
    ON erp_result_closing_proposal FOR EACH ROW EXECUTE FUNCTION erp_guard_result_closing_proposal();
