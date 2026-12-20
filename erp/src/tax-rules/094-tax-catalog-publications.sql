CREATE TABLE erp_tax_catalog_publication (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    rule_version_id uuid NOT NULL REFERENCES erp_tax_rule_version (id),
    regulatory_change_id uuid REFERENCES erp_regulatory_change (id),
    environment text NOT NULL DEFAULT 'sandbox' CHECK (environment = 'sandbox'),
    reference text NOT NULL CHECK (length(reference) BETWEEN 1 AND 120),
    evidence_reference text NOT NULL CHECK (length(evidence_reference) BETWEEN 1 AND 160),
    reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 400),
    status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'CONFIRMED', 'REJECTED')),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reviewed_by text CHECK (reviewed_by <> created_by),
    reviewed_at timestamptz CHECK (reviewed_at >= created_at),
    review_reason text CHECK (length(review_reason) BETWEEN 1 AND 400),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id),
    CHECK ((status = 'PENDING' AND reviewed_by IS NULL AND reviewed_at IS NULL AND review_reason IS NULL)
        OR (status <> 'PENDING' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND review_reason IS NOT NULL))
);

CREATE UNIQUE INDEX erp_tax_catalog_publication_reference
    ON erp_tax_catalog_publication (company_id, branch_id, lower(reference));
CREATE UNIQUE INDEX erp_tax_catalog_publication_active
    ON erp_tax_catalog_publication (company_id, branch_id, rule_version_id) WHERE status <> 'REJECTED';
CREATE INDEX erp_tax_catalog_publication_scope
    ON erp_tax_catalog_publication (company_id, branch_id, created_at DESC, id DESC);

CREATE FUNCTION erp_only_review_tax_catalog_publication() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Tax catalog publication history is append-only';
    END IF;
    IF OLD.status <> 'PENDING' OR NEW.status NOT IN ('CONFIRMED', 'REJECTED') OR
       (to_jsonb(NEW) - ARRAY['status', 'reviewed_by', 'reviewed_at', 'review_reason'])
       IS DISTINCT FROM
       (to_jsonb(OLD) - ARRAY['status', 'reviewed_by', 'reviewed_at', 'review_reason']) THEN
        RAISE EXCEPTION 'Tax catalog publication history is append-only';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_tax_catalog_publication_review_once BEFORE UPDATE OR DELETE ON erp_tax_catalog_publication
FOR EACH ROW EXECUTE FUNCTION erp_only_review_tax_catalog_publication();
