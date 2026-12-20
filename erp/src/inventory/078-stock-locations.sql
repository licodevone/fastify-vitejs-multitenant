CREATE TABLE erp_stock_location (
    company_id text NOT NULL,
    branch_id text NOT NULL,
    id uuid NOT NULL,
    code text NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9._/-]{0,79}$'),
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 160),
    zone text NOT NULL CHECK (char_length(btrim(zone)) BETWEEN 1 AND 80),
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (company_id, branch_id, id),
    UNIQUE (company_id, branch_id, code),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id)
);

CREATE TABLE erp_stock_location_assignment (
    company_id text NOT NULL,
    branch_id text NOT NULL,
    sku text NOT NULL,
    revision integer NOT NULL CHECK (revision > 0),
    location_id uuid NOT NULL,
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 400),
    assigned_by text NOT NULL,
    assigned_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (company_id, branch_id, sku, revision),
    FOREIGN KEY (company_id, branch_id, location_id) REFERENCES erp_stock_location (company_id, branch_id, id),
    FOREIGN KEY (company_id, sku) REFERENCES erp_product (company_id, sku)
);

CREATE FUNCTION erp_preserve_stock_location() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION USING ERRCODE = 'P7801', MESSAGE = 'Stock locations and assignment revisions are immutable';
END;
$$;

CREATE TRIGGER erp_stock_location_immutable BEFORE UPDATE OR DELETE ON erp_stock_location
    FOR EACH ROW EXECUTE FUNCTION erp_preserve_stock_location();

CREATE TRIGGER erp_stock_location_assignment_immutable BEFORE UPDATE OR DELETE ON erp_stock_location_assignment
    FOR EACH ROW EXECUTE FUNCTION erp_preserve_stock_location();
