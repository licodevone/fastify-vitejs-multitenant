CREATE TABLE erp_manufacturing_routing (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    sku text NOT NULL,
    revision integer NOT NULL CHECK (revision > 0),
    status text NOT NULL CHECK (status IN ('DRAFT', 'ACTIVE', 'RETIRED')),
    steps jsonb NOT NULL CHECK (jsonb_typeof(steps) = 'array' AND jsonb_array_length(steps) BETWEEN 1 AND 50),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    activated_by text,
    activated_at timestamptz,
    activation_reason text,
    retired_by text,
    retired_at timestamptz,
    retirement_reason text,
    FOREIGN KEY (company_id, sku) REFERENCES erp_product (company_id, sku),
    UNIQUE (company_id, sku, revision),
    CHECK ((status IN ('ACTIVE', 'RETIRED')) = (activated_by IS NOT NULL)),
    CHECK ((activated_by IS NULL) = (activated_at IS NULL) AND (activated_at IS NULL) = (activation_reason IS NULL)),
    CHECK (activated_by IS DISTINCT FROM created_by),
    CHECK ((status = 'RETIRED') = (retired_by IS NOT NULL)),
    CHECK ((retired_by IS NULL) = (retired_at IS NULL) AND (retired_at IS NULL) = (retirement_reason IS NULL))
);

CREATE UNIQUE INDEX erp_manufacturing_routing_one_active
    ON erp_manufacturing_routing (company_id, sku) WHERE status = 'ACTIVE';

CREATE FUNCTION erp_protect_manufacturing_routing() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF (NEW.id, NEW.company_id, NEW.sku, NEW.revision, NEW.steps, NEW.created_by, NEW.created_at)
       IS DISTINCT FROM (OLD.id, OLD.company_id, OLD.sku, OLD.revision, OLD.steps, OLD.created_by, OLD.created_at)
       OR NOT ((OLD.status = 'DRAFT' AND NEW.status = 'ACTIVE')
               OR (OLD.status = 'ACTIVE' AND NEW.status = 'RETIRED'
                   AND (NEW.activated_by, NEW.activated_at, NEW.activation_reason)
                       IS NOT DISTINCT FROM (OLD.activated_by, OLD.activated_at, OLD.activation_reason))) THEN
        RAISE EXCEPTION 'Manufacturing routing revision is immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_manufacturing_routing_version_guard
    BEFORE UPDATE ON erp_manufacturing_routing
    FOR EACH ROW EXECUTE FUNCTION erp_protect_manufacturing_routing();

CREATE TRIGGER erp_manufacturing_routing_delete_guard
    BEFORE DELETE ON erp_manufacturing_routing
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();

ALTER TABLE erp_production_order ADD COLUMN routing_snapshot jsonb;

CREATE TRIGGER erp_production_routing_snapshot_guard
    BEFORE UPDATE OF routing_snapshot ON erp_production_order
    FOR EACH ROW WHEN (OLD.routing_snapshot IS DISTINCT FROM NEW.routing_snapshot)
    EXECUTE FUNCTION erp_reject_ledger_mutation();
