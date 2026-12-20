CREATE TABLE erp_supplier_corrective_action (
    id uuid PRIMARY KEY,
    sample_id uuid NOT NULL UNIQUE REFERENCES erp_purchase_quarantine_sample_review(sample_id),
    company_id text NOT NULL,
    branch_id text NOT NULL,
    supplier_name text NOT NULL,
    assignee_id text NOT NULL,
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400),
    created_by text NOT NULL CHECK (created_by <> assignee_id),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (id, assignee_id),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch(company_id, id)
);

CREATE INDEX erp_supplier_corrective_action_scope
    ON erp_supplier_corrective_action(company_id, branch_id, created_at DESC, id DESC);

CREATE FUNCTION erp_guard_supplier_corrective_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM erp_purchase_quarantine_sample_review review
        JOIN erp_purchase_quarantine_sample sample ON sample.id = review.sample_id
        JOIN erp_purchase_quarantine hold ON hold.id = sample.hold_id
        WHERE review.sample_id = NEW.sample_id AND review.decision = 'REJECTED'
          AND hold.company_id = NEW.company_id AND hold.branch_id = NEW.branch_id
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Supplier corrective action requires a rejected sample in the same branch';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_supplier_corrective_source_guard BEFORE INSERT ON erp_supplier_corrective_action
    FOR EACH ROW EXECUTE FUNCTION erp_guard_supplier_corrective_source();

CREATE TABLE erp_supplier_corrective_treatment (
    id uuid PRIMARY KEY,
    action_id uuid NOT NULL,
    revision integer NOT NULL CHECK (revision > 0),
    description text NOT NULL CHECK (length(btrim(description)) BETWEEN 1 AND 400),
    evidence_reference text NOT NULL CHECK (length(btrim(evidence_reference)) BETWEEN 1 AND 160),
    actor_id text NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (action_id, revision),
    UNIQUE (id, actor_id),
    FOREIGN KEY (action_id, actor_id) REFERENCES erp_supplier_corrective_action(id, assignee_id)
);

CREATE TABLE erp_supplier_corrective_review (
    treatment_id uuid PRIMARY KEY,
    author_id text NOT NULL,
    decision text NOT NULL CHECK (decision IN ('APPROVED', 'REWORK')),
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400),
    reviewed_by text NOT NULL CHECK (reviewed_by <> author_id),
    reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (treatment_id, author_id) REFERENCES erp_supplier_corrective_treatment(id, actor_id)
);

CREATE TRIGGER erp_supplier_corrective_action_append_only BEFORE UPDATE OR DELETE ON erp_supplier_corrective_action
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
CREATE TRIGGER erp_supplier_corrective_treatment_append_only BEFORE UPDATE OR DELETE ON erp_supplier_corrective_treatment
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
CREATE TRIGGER erp_supplier_corrective_review_append_only BEFORE UPDATE OR DELETE ON erp_supplier_corrective_review
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
