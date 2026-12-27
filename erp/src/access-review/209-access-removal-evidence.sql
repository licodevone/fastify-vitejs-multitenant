CREATE TABLE erp_access_removal_evidence (
    review_id uuid PRIMARY KEY REFERENCES erp_access_review (id),
    reference text NOT NULL CHECK (length(btrim(reference)) BETWEEN 1 AND 120),
    recorded_by text NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE FUNCTION erp_guard_access_removal_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP <> 'INSERT' THEN
        RAISE EXCEPTION 'Access removal evidence cannot be changed' USING ERRCODE = '23514';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM erp_access_review review
        WHERE review.id = NEW.review_id AND review.decision = 'remove'
          AND NEW.recorded_by NOT IN (review.persona_id, review.decided_by)
          AND NEW.recorded_at >= review.decided_at
    ) THEN
        RAISE EXCEPTION 'Access removal evidence requires an independent declaration after the recommendation' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_access_removal_evidence_guard
    BEFORE INSERT OR UPDATE OR DELETE ON erp_access_removal_evidence
    FOR EACH ROW EXECUTE FUNCTION erp_guard_access_removal_evidence();
