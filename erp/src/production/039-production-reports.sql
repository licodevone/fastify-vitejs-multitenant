ALTER TABLE erp_production_order ADD COLUMN produced_quantity bigint NOT NULL DEFAULT 0;

UPDATE erp_production_order
SET produced_quantity = quantity
WHERE status = 'COMPLETED';

ALTER TABLE erp_production_order
    ADD CONSTRAINT erp_production_order_progress
    CHECK (produced_quantity BETWEEN 0 AND quantity
           AND (status = 'COMPLETED') = (produced_quantity = quantity)
           AND (produced_quantity = 0 OR status IN ('RELEASED', 'COMPLETED')));

CREATE TABLE erp_production_report (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    order_id uuid NOT NULL,
    reference text CHECK (length(reference) BETWEEN 1 AND 100),
    quantity bigint NOT NULL CHECK (quantity BETWEEN 1 AND 9007199254740991),
    reported_by text NOT NULL,
    reported_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 400),
    FOREIGN KEY (company_id, order_id) REFERENCES erp_production_order (company_id, id)
);

INSERT INTO erp_production_report (id, company_id, order_id, quantity, reported_by, reported_at, reason)
SELECT id, company_id, id, quantity, completed_by, completed_at, completion_reason
FROM erp_production_order
WHERE status = 'COMPLETED';

CREATE UNIQUE INDEX erp_production_report_reference
    ON erp_production_report (company_id, order_id, lower(reference)) WHERE reference IS NOT NULL;

CREATE INDEX erp_production_report_order_history
    ON erp_production_report (company_id, order_id, reported_at DESC, id DESC);

CREATE TRIGGER erp_production_report_append_only
    BEFORE UPDATE OR DELETE ON erp_production_report
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
