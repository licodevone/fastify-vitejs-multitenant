CREATE TABLE erp_access_removal_verification (
    review_id uuid PRIMARY KEY REFERENCES erp_access_removal_evidence (review_id),
    note text NOT NULL CHECK (length(btrim(note)) BETWEEN 1 AND 500),
    verified_by text NOT NULL CHECK (length(btrim(verified_by)) > 0),
    verified_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE FUNCTION erp_guard_access_removal_verification() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP <> 'INSERT' THEN
        RAISE EXCEPTION 'Access removal verification cannot be changed' USING ERRCODE = '23514';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM erp_access_removal_evidence evidence
        JOIN erp_access_review review ON review.id = evidence.review_id
        WHERE evidence.review_id = NEW.review_id
          AND NEW.verified_by NOT IN (review.persona_id, review.decided_by, evidence.recorded_by)
          AND NEW.verified_at >= evidence.recorded_at
    ) THEN
        RAISE EXCEPTION 'Access removal verification requires an independent verifier after recording evidence' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_access_removal_verification_guard
    BEFORE INSERT OR UPDATE OR DELETE ON erp_access_removal_verification
    FOR EACH ROW EXECUTE FUNCTION erp_guard_access_removal_verification();
