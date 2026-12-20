CREATE TABLE erp_quality_specification (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    sku text NOT NULL,
    revision integer NOT NULL CHECK (revision > 0),
    status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'ACTIVE', 'RETIRED')),
    min_sample_quantity bigint NOT NULL CHECK (min_sample_quantity BETWEEN 1 AND 9007199254740991),
    max_defective_quantity bigint NOT NULL CHECK (max_defective_quantity BETWEEN 0 AND min_sample_quantity - 1),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    creation_reason text NOT NULL CHECK (length(creation_reason) BETWEEN 1 AND 400),
    activated_by text,
    activated_at timestamptz,
    activation_reason text,
    retired_by text,
    retired_at timestamptz,
    retirement_reason text,
    UNIQUE (company_id, branch_id, sku, revision),
    UNIQUE (company_id, branch_id, sku, id),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id),
    FOREIGN KEY (company_id, sku) REFERENCES erp_product (company_id, sku),
    CHECK ((status = 'DRAFT' AND activated_by IS NULL AND activated_at IS NULL AND activation_reason IS NULL)
           OR (status <> 'DRAFT' AND activated_by IS NOT NULL AND activated_by <> created_by
               AND activated_at IS NOT NULL AND activation_reason IS NOT NULL)),
    CHECK ((status = 'RETIRED' AND retired_by IS NOT NULL AND retired_at IS NOT NULL AND retirement_reason IS NOT NULL)
           OR (status <> 'RETIRED' AND retired_by IS NULL AND retired_at IS NULL AND retirement_reason IS NULL))
);

CREATE UNIQUE INDEX erp_quality_specification_one_active
    ON erp_quality_specification (company_id, branch_id, sku) WHERE status = 'ACTIVE';

ALTER TABLE erp_quality_inspection
    ADD COLUMN specification_id uuid,
    ADD COLUMN specification_revision integer,
    ADD COLUMN min_sample_quantity bigint,
    ADD COLUMN max_defective_quantity bigint,
    ADD FOREIGN KEY (company_id, branch_id, sku, specification_id)
        REFERENCES erp_quality_specification (company_id, branch_id, sku, id),
    ADD CHECK ((specification_id IS NULL AND specification_revision IS NULL
                AND min_sample_quantity IS NULL AND max_defective_quantity IS NULL)
               OR (specification_id IS NOT NULL AND specification_revision IS NOT NULL AND specification_revision > 0
                   AND min_sample_quantity IS NOT NULL AND min_sample_quantity > 0
                   AND max_defective_quantity IS NOT NULL AND max_defective_quantity BETWEEN 0 AND min_sample_quantity - 1
                   AND inspected_quantity >= min_sample_quantity)),
    DROP COLUMN result,
    ADD COLUMN result text GENERATED ALWAYS AS
        (CASE WHEN defective_quantity > coalesce(max_defective_quantity, 0) THEN 'FAIL' ELSE 'PASS' END) STORED;

CREATE TRIGGER erp_quality_inspection_append_only
    BEFORE UPDATE OR DELETE ON erp_quality_inspection
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
