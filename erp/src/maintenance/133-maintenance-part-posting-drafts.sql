CREATE TABLE erp_maintenance_part_posting_draft (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    order_id uuid NOT NULL,
    sku text NOT NULL,
    basis_id uuid NOT NULL REFERENCES erp_maintenance_part_cost_basis(id),
    mapping_id uuid NOT NULL REFERENCES erp_maintenance_part_account_mapping(id),
    posting_date date NOT NULL,
    snapshot jsonb NOT NULL,
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
    reviewed_by text CHECK (reviewed_by <> created_by),
    reviewed_at timestamptz CHECK (reviewed_at >= created_at),
    review_reason text CHECK (length(btrim(review_reason)) BETWEEN 1 AND 400),
    FOREIGN KEY (company_id, branch_id, order_id) REFERENCES erp_maintenance_order(company_id, branch_id, id),
    FOREIGN KEY (company_id, sku) REFERENCES erp_product(company_id, sku),
    CHECK ((
        jsonb_typeof(snapshot) = 'object'
        AND snapshot #>> '{row,sku}' = sku
        AND snapshot #>> '{row,basis,id}' = basis_id::text
        AND snapshot #>> '{row,mapping,id}' = mapping_id::text
        AND (snapshot #>> '{accountingPeriod,date}')::date = posting_date
        AND snapshot #>> '{accountingPeriod,status}' = 'OPEN'
        AND snapshot #>> '{row,status}' = 'MAPPED'
        AND jsonb_array_length(snapshot #> '{row,candidateLines}') = 2
    ) IS TRUE),
    CHECK ((status = 'PENDING' AND reviewed_by IS NULL AND reviewed_at IS NULL AND review_reason IS NULL)
        OR (status <> 'PENDING' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND review_reason IS NOT NULL))
);

CREATE UNIQUE INDEX erp_maintenance_posting_draft_pending
    ON erp_maintenance_part_posting_draft(order_id, sku) WHERE status = 'PENDING';
CREATE UNIQUE INDEX erp_maintenance_posting_draft_approved
    ON erp_maintenance_part_posting_draft(order_id, sku, basis_id, mapping_id, posting_date) WHERE status = 'APPROVED';
CREATE INDEX erp_maintenance_posting_draft_queue
    ON erp_maintenance_part_posting_draft(company_id, branch_id, created_at, id) WHERE status = 'PENDING';
CREATE INDEX erp_maintenance_posting_draft_history
    ON erp_maintenance_part_posting_draft(order_id, created_at DESC, id DESC);

CREATE FUNCTION erp_guard_maintenance_posting_draft() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Maintenance posting draft history is immutable';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'PENDING' THEN
            RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Maintenance posting draft starts pending';
        END IF;
        RETURN NEW;
    END IF;
    IF OLD.status <> 'PENDING' OR NEW.status = 'PENDING'
       OR (to_jsonb(OLD) - ARRAY['status','reviewed_by','reviewed_at','review_reason'])
          IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['status','reviewed_by','reviewed_at','review_reason']) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Maintenance posting draft history is immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_maintenance_posting_draft_history BEFORE INSERT OR UPDATE OR DELETE
    ON erp_maintenance_part_posting_draft FOR EACH ROW EXECUTE FUNCTION erp_guard_maintenance_posting_draft();
