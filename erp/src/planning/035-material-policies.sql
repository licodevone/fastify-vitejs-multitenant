CREATE TABLE erp_material_policy (
    company_id text NOT NULL,
    branch_id text NOT NULL,
    sku text NOT NULL,
    version integer NOT NULL CHECK (version > 0),
    effective_from date NOT NULL,
    safety_stock bigint NOT NULL CHECK (safety_stock BETWEEN 0 AND 9007199254740991),
    lead_time_days bigint NOT NULL CHECK (lead_time_days BETWEEN 0 AND 9007199254740991),
    active boolean NOT NULL,
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400),
    actor_id text NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (company_id, branch_id, sku, version),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id),
    FOREIGN KEY (company_id, sku) REFERENCES erp_product (company_id, sku)
);

CREATE INDEX erp_material_policy_effective
    ON erp_material_policy (company_id, branch_id, sku, effective_from DESC, version DESC);
