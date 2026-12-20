CREATE TABLE erp_tax_rule (
    company_id text NOT NULL REFERENCES erp_company (id),
    rule_key text NOT NULL CHECK (rule_key ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$'),
    country text NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
    jurisdiction text NOT NULL CHECK (jurisdiction ~ ('^' || country || '(-[A-Z0-9]{1,12}){0,4}$')),
    capability text NOT NULL CHECK (capability = 'taxDetermination'),
    operation text NOT NULL CHECK (length(operation) BETWEEN 1 AND 80),
    regime text NOT NULL CHECK (length(regime) BETWEEN 1 AND 80),
    PRIMARY KEY (company_id, rule_key)
);

CREATE TABLE erp_tax_rule_version (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    rule_key text NOT NULL,
    version integer NOT NULL CHECK (version > 0),
    effective_from date NOT NULL,
    effective_until date CHECK (effective_until > effective_from),
    source_reference text NOT NULL CHECK (length(source_reference) BETWEEN 1 AND 400),
    source_kind text NOT NULL DEFAULT 'synthetic' CHECK (source_kind = 'synthetic'),
    environment text NOT NULL DEFAULT 'sandbox' CHECK (environment = 'sandbox'),
    rate_basis_points integer NOT NULL CHECK (rate_basis_points BETWEEN 0 AND 10000),
    status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reviewed_by text,
    reviewed_at timestamptz,
    review_reason text CHECK (length(review_reason) BETWEEN 1 AND 400),
    FOREIGN KEY (company_id, rule_key) REFERENCES erp_tax_rule (company_id, rule_key),
    UNIQUE (company_id, rule_key, version),
    CHECK (reviewed_by IS NULL OR reviewed_by <> created_by),
    CHECK (
        (status = 'PENDING' AND reviewed_by IS NULL AND reviewed_at IS NULL AND review_reason IS NULL)
        OR (status <> 'PENDING' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND review_reason IS NOT NULL)
    )
);

CREATE UNIQUE INDEX erp_tax_rule_pending_version
    ON erp_tax_rule_version (company_id, rule_key) WHERE status = 'PENDING';
CREATE INDEX erp_tax_rule_version_scope ON erp_tax_rule_version (company_id, id);

CREATE TRIGGER erp_tax_rule_series_append_only BEFORE UPDATE OR DELETE ON erp_tax_rule
FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();

CREATE FUNCTION erp_only_review_tax_rule() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Tax rule history is append-only';
    END IF;
    IF OLD.status <> 'PENDING' OR NEW.status NOT IN ('APPROVED', 'REJECTED') OR
       (to_jsonb(NEW) - ARRAY['status', 'reviewed_by', 'reviewed_at', 'review_reason'])
       IS DISTINCT FROM
       (to_jsonb(OLD) - ARRAY['status', 'reviewed_by', 'reviewed_at', 'review_reason']) THEN
        RAISE EXCEPTION 'Tax rule history is append-only';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_tax_rule_review_once BEFORE UPDATE OR DELETE ON erp_tax_rule_version
FOR EACH ROW EXECUTE FUNCTION erp_only_review_tax_rule();
