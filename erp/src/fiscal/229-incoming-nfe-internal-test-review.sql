CREATE TABLE erp_incoming_nfe_internal_test_review (
    test_id uuid PRIMARY KEY REFERENCES erp_incoming_nfe_internal_test (id),
    decision text NOT NULL CHECK (decision IN ('confirm', 'reject')),
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400),
    reviewed_by text NOT NULL CHECK (length(btrim(reviewed_by)) > 0),
    reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE FUNCTION erp_guard_incoming_nfe_internal_test_review() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM erp_incoming_nfe_internal_test
        WHERE id = NEW.test_id AND recorded_by <> NEW.reviewed_by
          AND (NEW.decision = 'reject' OR outcome = 'PASSED')
          AND NEW.reviewed_at >= recorded_at
    ) THEN
        RAISE EXCEPTION 'NF-e internal test review requires independent review of a recorded result' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_incoming_nfe_internal_test_review_guard BEFORE INSERT ON erp_incoming_nfe_internal_test_review
    FOR EACH ROW EXECUTE FUNCTION erp_guard_incoming_nfe_internal_test_review();

CREATE TRIGGER erp_incoming_nfe_internal_test_review_immutable BEFORE UPDATE OR DELETE ON erp_incoming_nfe_internal_test_review
    FOR EACH ROW EXECUTE FUNCTION erp_preserve_incoming_nfe_internal_test();
