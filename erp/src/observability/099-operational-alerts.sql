CREATE TABLE erp_operational_alert (
    id uuid PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    reference text NOT NULL CHECK (char_length(btrim(reference)) BETWEEN 1 AND 120),
    category text NOT NULL CHECK (category IN ('DATABASE', 'HTTP', 'INTEGRATION', 'PROCESS')),
    severity text NOT NULL CHECK (severity IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
    summary text NOT NULL CHECK (char_length(btrim(summary)) BETWEEN 1 AND 400),
    evidence_reference text NOT NULL CHECK (char_length(btrim(evidence_reference)) BETWEEN 1 AND 160),
    created_by text NOT NULL CHECK (char_length(btrim(created_by)) > 0),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (id, created_by),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id)
);

CREATE UNIQUE INDEX erp_operational_alert_reference ON erp_operational_alert (company_id, branch_id, lower(reference));
CREATE INDEX erp_operational_alert_recent ON erp_operational_alert (company_id, branch_id, created_at DESC, id DESC);

CREATE TABLE erp_operational_alert_event (
    alert_id uuid NOT NULL,
    alert_created_by text NOT NULL,
    action text NOT NULL CHECK (action IN ('acknowledge', 'close')),
    actor_id text NOT NULL CHECK (actor_id <> alert_created_by AND char_length(btrim(actor_id)) > 0),
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 400),
    evidence_reference text CHECK (char_length(btrim(evidence_reference)) BETWEEN 1 AND 160),
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    requires_action text GENERATED ALWAYS AS (CASE action WHEN 'close' THEN 'acknowledge' END) STORED,
    PRIMARY KEY (alert_id, action),
    FOREIGN KEY (alert_id, alert_created_by) REFERENCES erp_operational_alert (id, created_by),
    FOREIGN KEY (alert_id, requires_action) REFERENCES erp_operational_alert_event (alert_id, action),
    CHECK (action <> 'close' OR evidence_reference IS NOT NULL)
);

CREATE TRIGGER erp_operational_alert_immutable BEFORE UPDATE OR DELETE ON erp_operational_alert
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
CREATE TRIGGER erp_operational_alert_event_immutable BEFORE UPDATE OR DELETE ON erp_operational_alert_event
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
