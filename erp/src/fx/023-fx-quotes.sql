CREATE TABLE erp_fx_series (
    company_id text NOT NULL REFERENCES erp_company (id),
    base_currency text NOT NULL CHECK (base_currency ~ '^[A-Z]{3}$'),
    quote_currency text NOT NULL CHECK (quote_currency ~ '^[A-Z]{3}$' AND quote_currency <> base_currency),
    rate_date date NOT NULL,
    source text NOT NULL CHECK (length(source) BETWEEN 1 AND 120),
    PRIMARY KEY (company_id, base_currency, quote_currency, rate_date, source)
);

CREATE TABLE erp_fx_quote (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    base_currency text NOT NULL,
    quote_currency text NOT NULL,
    rate_date date NOT NULL,
    source text NOT NULL,
    rate numeric(24, 12) NOT NULL CHECK (rate > 0),
    version integer NOT NULL CHECK (version > 0),
    status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reviewed_by text,
    reviewed_at timestamptz,
    review_reason text CHECK (length(review_reason) BETWEEN 1 AND 400),
    UNIQUE (company_id, base_currency, quote_currency, rate_date, source, version),
    FOREIGN KEY (company_id, base_currency, quote_currency, rate_date, source)
        REFERENCES erp_fx_series (company_id, base_currency, quote_currency, rate_date, source),
    CHECK (reviewed_by IS NULL OR reviewed_by <> created_by),
    CHECK (
        (status = 'PENDING' AND reviewed_by IS NULL AND reviewed_at IS NULL AND review_reason IS NULL)
        OR (status <> 'PENDING' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND review_reason IS NOT NULL)
    )
);

CREATE UNIQUE INDEX erp_fx_pending_version
    ON erp_fx_quote (company_id, base_currency, quote_currency, rate_date, source) WHERE status = 'PENDING';
CREATE INDEX erp_fx_published_version
    ON erp_fx_quote (company_id, base_currency, quote_currency, rate_date, source, version DESC) WHERE status = 'APPROVED';
CREATE INDEX erp_fx_quote_scope ON erp_fx_quote (company_id, id);

CREATE FUNCTION erp_only_review_fx_quote() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'FX quotation history is append-only';
    END IF;
    IF OLD.status <> 'PENDING' OR NEW.status NOT IN ('APPROVED', 'REJECTED') OR
       ROW(OLD.id, OLD.company_id, OLD.base_currency, OLD.quote_currency, OLD.rate_date,
           OLD.source, OLD.rate, OLD.version, OLD.created_by, OLD.created_at)
       IS DISTINCT FROM
       ROW(NEW.id, NEW.company_id, NEW.base_currency, NEW.quote_currency, NEW.rate_date,
           NEW.source, NEW.rate, NEW.version, NEW.created_by, NEW.created_at) THEN
        RAISE EXCEPTION 'FX quotation history is append-only';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_fx_review_once
    BEFORE UPDATE OR DELETE ON erp_fx_quote FOR EACH ROW EXECUTE FUNCTION erp_only_review_fx_quote();
