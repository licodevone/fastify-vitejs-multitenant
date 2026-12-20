ALTER TABLE erp_fixed_asset
    ADD CONSTRAINT erp_fixed_asset_branch_identity UNIQUE (company_id, branch_id, id);

CREATE TABLE erp_maintenance_asset_link (
    company_id text NOT NULL,
    branch_id text NOT NULL,
    asset_code text NOT NULL,
    fixed_asset_id uuid NOT NULL,
    linked_by text NOT NULL,
    linked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (company_id, branch_id, asset_code),
    UNIQUE (company_id, branch_id, fixed_asset_id),
    FOREIGN KEY (company_id, branch_id, asset_code) REFERENCES erp_maintenance_asset (company_id, branch_id, code),
    FOREIGN KEY (company_id, branch_id, fixed_asset_id) REFERENCES erp_fixed_asset (company_id, branch_id, id)
);

CREATE TABLE erp_maintenance_asset_link_request (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    asset_code text NOT NULL,
    fixed_asset_id uuid NOT NULL,
    asset_tag text NOT NULL,
    asset_name text NOT NULL,
    action text NOT NULL CHECK (action IN ('link', 'detach')),
    status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400),
    requested_by text NOT NULL,
    requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reviewed_by text CHECK (reviewed_by <> requested_by),
    reviewed_at timestamptz,
    review_reason text CHECK (length(btrim(review_reason)) BETWEEN 1 AND 400),
    FOREIGN KEY (company_id, branch_id, asset_code) REFERENCES erp_maintenance_asset (company_id, branch_id, code),
    FOREIGN KEY (company_id, branch_id, fixed_asset_id) REFERENCES erp_fixed_asset (company_id, branch_id, id),
    CHECK ((status = 'PENDING' AND reviewed_by IS NULL AND reviewed_at IS NULL AND review_reason IS NULL)
        OR (status <> 'PENDING' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND review_reason IS NOT NULL))
);

CREATE UNIQUE INDEX erp_maintenance_asset_link_pending
    ON erp_maintenance_asset_link_request (company_id, branch_id, asset_code) WHERE status = 'PENDING';

CREATE INDEX erp_maintenance_asset_link_history
    ON erp_maintenance_asset_link_request (company_id, branch_id, requested_at DESC, id DESC);

CREATE FUNCTION erp_preserve_maintenance_asset_link_request() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF OLD.status = 'PENDING' AND NEW.status IN ('APPROVED', 'REJECTED')
           AND (to_jsonb(NEW) - ARRAY['status','reviewed_by','reviewed_at','review_reason'])
             = (to_jsonb(OLD) - ARRAY['status','reviewed_by','reviewed_at','review_reason']) THEN
            RETURN NEW;
        END IF;
    END IF;
    RAISE EXCEPTION 'Maintenance asset link history is immutable' USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER erp_preserve_maintenance_asset_link_request
    BEFORE UPDATE OR DELETE ON erp_maintenance_asset_link_request
    FOR EACH ROW EXECUTE FUNCTION erp_preserve_maintenance_asset_link_request();
