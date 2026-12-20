CREATE TABLE erp_bill_of_materials (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    sku text NOT NULL,
    revision integer NOT NULL CHECK (revision > 0),
    status text NOT NULL CHECK (status IN ('DRAFT', 'ACTIVE', 'RETIRED')),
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
    UNIQUE (company_id, id),
    CHECK ((status IN ('ACTIVE', 'RETIRED')) = (activated_by IS NOT NULL)),
    CHECK ((activated_by IS NULL) = (activated_at IS NULL) AND (activated_at IS NULL) = (activation_reason IS NULL)),
    CHECK (activated_by IS DISTINCT FROM created_by),
    CHECK ((status = 'RETIRED') = (retired_by IS NOT NULL)),
    CHECK ((retired_by IS NULL) = (retired_at IS NULL) AND (retired_at IS NULL) = (retirement_reason IS NULL))
);

CREATE UNIQUE INDEX erp_bill_of_materials_one_active
    ON erp_bill_of_materials (company_id, sku) WHERE status = 'ACTIVE';

CREATE TABLE erp_bill_of_materials_component (
    company_id text NOT NULL,
    bill_id uuid NOT NULL,
    sku text NOT NULL,
    quantity bigint NOT NULL CHECK (quantity BETWEEN 1 AND 9007199254740991),
    PRIMARY KEY (company_id, bill_id, sku),
    FOREIGN KEY (company_id, bill_id) REFERENCES erp_bill_of_materials (company_id, id),
    FOREIGN KEY (company_id, sku) REFERENCES erp_product (company_id, sku)
);
