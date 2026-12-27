CREATE TABLE erp_inventory_posting_evidence_record (
    id uuid PRIMARY KEY,
    count_id uuid NOT NULL REFERENCES erp_inventory_count(id),
    report jsonb NOT NULL CHECK ((report->>'status' = 'DOCUMENTARY_READY'
        AND report->>'officialValuation' = 'PENDING' AND report->>'countId' = count_id::text) IS TRUE),
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400),
    recorded_by text NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX erp_inventory_posting_evidence_history ON erp_inventory_posting_evidence_record(count_id, recorded_at DESC, id DESC);

CREATE TRIGGER erp_inventory_posting_evidence_immutable BEFORE UPDATE OR DELETE ON erp_inventory_posting_evidence_record
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
