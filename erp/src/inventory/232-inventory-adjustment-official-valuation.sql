CREATE TABLE erp_inventory_adjustment_official_valuation (
    count_id uuid PRIMARY KEY REFERENCES erp_inventory_count(id),
    evidence_id uuid NOT NULL REFERENCES erp_inventory_posting_evidence_review(evidence_id),
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400),
    recorded_by text NOT NULL CHECK (length(btrim(recorded_by)) > 0),
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE FUNCTION erp_check_inventory_official_valuation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM erp_inventory_posting_evidence_record evidence
        JOIN erp_inventory_posting_evidence_review review ON review.evidence_id = evidence.id
        WHERE evidence.id = NEW.evidence_id AND evidence.count_id = NEW.count_id
            AND review.decision = 'APPROVED' AND review.reviewed_by <> NEW.recorded_by
            AND evidence.report #>> '{basis,receiptSourceStatus}' = 'CONFIRMED_REFERENCE'
            AND jsonb_typeof(evidence.report->'reconciliation') = 'object'
    ) THEN
        RAISE EXCEPTION 'A valoração exige evidência conciliada e parecer independente.'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_inventory_official_valuation_guard BEFORE INSERT ON erp_inventory_adjustment_official_valuation
    FOR EACH ROW EXECUTE FUNCTION erp_check_inventory_official_valuation();

CREATE TRIGGER erp_inventory_official_valuation_immutable
    BEFORE UPDATE OR DELETE ON erp_inventory_adjustment_official_valuation
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
