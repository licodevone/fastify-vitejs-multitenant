CREATE TABLE erp_maintenance_part_valuation_declaration (
    id uuid PRIMARY KEY,
    draft_id uuid NOT NULL REFERENCES erp_maintenance_part_posting_draft(id),
    valuation jsonb NOT NULL CHECK (jsonb_typeof(valuation) = 'object'),
    differences text[] NOT NULL,
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED')),
    reviewed_by text CHECK (reviewed_by <> created_by),
    reviewed_at timestamptz CHECK (reviewed_at >= created_at),
    review_reason text CHECK (length(btrim(review_reason)) BETWEEN 1 AND 400),
    CHECK (status <> 'APPROVED' OR cardinality(differences) = 0),
    CHECK ((status = 'PENDING' AND reviewed_by IS NULL AND reviewed_at IS NULL AND review_reason IS NULL)
        OR (status <> 'PENDING' AND reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND review_reason IS NOT NULL))
);

CREATE UNIQUE INDEX erp_maintenance_valuation_declaration_live
    ON erp_maintenance_part_valuation_declaration(draft_id) WHERE status <> 'REJECTED';
CREATE INDEX erp_maintenance_valuation_declaration_history
    ON erp_maintenance_part_valuation_declaration(draft_id, created_at DESC, id DESC);

CREATE TRIGGER erp_maintenance_valuation_declaration_immutable
    BEFORE INSERT OR UPDATE OR DELETE ON erp_maintenance_part_valuation_declaration
    FOR EACH ROW EXECUTE FUNCTION erp_guard_maintenance_posting_draft();
