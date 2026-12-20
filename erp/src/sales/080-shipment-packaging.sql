CREATE TABLE erp_shipment_package (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    sale_id uuid NOT NULL,
    shipment_id text NOT NULL CHECK (char_length(btrim(shipment_id)) BETWEEN 1 AND 120),
    reference text NOT NULL CHECK (char_length(btrim(reference)) BETWEEN 1 AND 120),
    kind text NOT NULL CHECK (kind IN ('BOX', 'PALLET', 'BAG', 'OTHER')),
    items jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array' AND jsonb_array_length(items) BETWEEN 1 AND 100),
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (company_id, branch_id, sale_id) REFERENCES erp_sales_order (company_id, branch_id, id)
);

CREATE UNIQUE INDEX erp_shipment_package_reference
    ON erp_shipment_package (company_id, branch_id, sale_id, shipment_id, lower(reference));

CREATE INDEX erp_shipment_package_history
    ON erp_shipment_package (company_id, branch_id, sale_id, shipment_id, created_at DESC, id DESC);

CREATE FUNCTION erp_preserve_shipment_package() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION USING ERRCODE = 'P8001', MESSAGE = 'Shipment package evidence is immutable';
END;
$$;

CREATE TRIGGER erp_shipment_package_immutable BEFORE UPDATE OR DELETE ON erp_shipment_package
    FOR EACH ROW EXECUTE FUNCTION erp_preserve_shipment_package();
