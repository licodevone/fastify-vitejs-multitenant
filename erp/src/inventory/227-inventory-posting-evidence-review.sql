CREATE TABLE erp_inventory_posting_evidence_review (
    evidence_id uuid PRIMARY KEY REFERENCES erp_inventory_posting_evidence_record(id),
    decision text NOT NULL CHECK (decision IN ('APPROVED', 'REJECTED')),
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400),
    reviewed_by text NOT NULL,
    reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE FUNCTION erp_check_inventory_posting_evidence_review() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM erp_inventory_posting_evidence_record
        WHERE id = NEW.evidence_id AND recorded_by <> NEW.reviewed_by
            AND jsonb_typeof(report->'postingDraft') = 'object'
    ) THEN
        RAISE EXCEPTION 'O parecer exige uma minuta registrada e revisão independente.'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_inventory_posting_evidence_review_guard BEFORE INSERT ON erp_inventory_posting_evidence_review
    FOR EACH ROW EXECUTE FUNCTION erp_check_inventory_posting_evidence_review();

CREATE TRIGGER erp_inventory_posting_evidence_review_immutable
    BEFORE UPDATE OR DELETE ON erp_inventory_posting_evidence_review
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
