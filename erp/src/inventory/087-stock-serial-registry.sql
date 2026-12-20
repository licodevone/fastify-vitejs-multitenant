CREATE TABLE erp_stock_serial (
    id uuid NOT NULL,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    sku text NOT NULL,
    serial text NOT NULL CHECK (serial ~ '^[A-Z0-9][A-Z0-9._/-]{0,119}$'),
    evidence_reference text NOT NULL CHECK (char_length(btrim(evidence_reference)) BETWEEN 1 AND 160),
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (company_id, branch_id, id),
    UNIQUE (company_id, sku, serial),
    UNIQUE (company_id, branch_id, id, created_by),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id),
    FOREIGN KEY (company_id, sku) REFERENCES erp_product (company_id, sku)
);

CREATE INDEX erp_stock_serial_branch_recent ON erp_stock_serial (company_id, branch_id, created_at DESC, id DESC);

CREATE TABLE erp_stock_serial_retirement (
    company_id text NOT NULL,
    branch_id text NOT NULL,
    serial_id uuid NOT NULL,
    created_by text NOT NULL,
    evidence_reference text NOT NULL CHECK (char_length(btrim(evidence_reference)) BETWEEN 1 AND 160),
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 400),
    retired_by text NOT NULL CHECK (retired_by <> created_by),
    retired_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (company_id, branch_id, serial_id),
    FOREIGN KEY (company_id, branch_id, serial_id, created_by) REFERENCES erp_stock_serial (company_id, branch_id, id, created_by)
);

CREATE FUNCTION erp_preserve_stock_serial() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION USING ERRCODE = 'P8701', MESSAGE = 'Stock serial evidence is immutable';
END;
$$;

CREATE TRIGGER erp_stock_serial_immutable BEFORE UPDATE OR DELETE ON erp_stock_serial
    FOR EACH ROW EXECUTE FUNCTION erp_preserve_stock_serial();

CREATE TRIGGER erp_stock_serial_retirement_immutable BEFORE UPDATE OR DELETE ON erp_stock_serial_retirement
    FOR EACH ROW EXECUTE FUNCTION erp_preserve_stock_serial();
