CREATE TABLE erp_partner (
    id uuid PRIMARY KEY,
    company_id text NOT NULL REFERENCES erp_company (id),
    name text NOT NULL,
    tax_id text NOT NULL CHECK (tax_id ~ '^[A-Z0-9]{12}[0-9]{2}$'),
    kind text NOT NULL CHECK (kind IN ('supplier', 'customer', 'both')),
    active boolean NOT NULL DEFAULT true,
    version integer NOT NULL DEFAULT 1 CHECK (version > 0),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (company_id, tax_id)
);

CREATE INDEX erp_partner_company_id ON erp_partner (company_id, id);

CREATE TABLE erp_product (
    company_id text NOT NULL REFERENCES erp_company (id),
    sku text NOT NULL,
    name text NOT NULL,
    unit text NOT NULL,
    active boolean NOT NULL DEFAULT true,
    version integer NOT NULL DEFAULT 1 CHECK (version > 0),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (company_id, sku)
);

CREATE TABLE erp_master_change (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    company_id text NOT NULL REFERENCES erp_company (id),
    entity text NOT NULL CHECK (entity IN ('partner', 'product')),
    entity_id text NOT NULL,
    version integer NOT NULL,
    actor_id text NOT NULL,
    before_snapshot jsonb,
    after_snapshot jsonb NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (company_id, entity, entity_id, version)
);
