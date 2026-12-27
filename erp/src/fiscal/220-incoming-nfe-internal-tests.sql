CREATE TABLE erp_incoming_nfe_internal_test (
    id uuid PRIMARY KEY,
    document_id uuid NOT NULL REFERENCES erp_incoming_nfe (id),
    reference text NOT NULL CHECK (reference ~ '^[A-Z][A-Z0-9._/-]{2,79}$'),
    outcome text NOT NULL CHECK (outcome IN ('PASSED', 'FAILED')),
    readiness jsonb NOT NULL CHECK ((readiness->>'verification' = 'unverified'
        AND readiness->>'status' = 'READY_FOR_INTERNAL_TEST'
        AND readiness->>'documentId' = document_id::text) IS TRUE),
    recorded_by text NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (document_id, reference)
);

CREATE INDEX erp_incoming_nfe_internal_test_history
    ON erp_incoming_nfe_internal_test (document_id, recorded_at DESC, id DESC);

CREATE FUNCTION erp_preserve_incoming_nfe_internal_test() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'NF-e internal test history is immutable' USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER erp_incoming_nfe_internal_test_immutable BEFORE UPDATE OR DELETE ON erp_incoming_nfe_internal_test
    FOR EACH ROW EXECUTE FUNCTION erp_preserve_incoming_nfe_internal_test();
