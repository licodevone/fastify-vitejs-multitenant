CREATE TABLE erp_intercompany_reconciliation (
    id uuid PRIMARY KEY,
    group_id text NOT NULL REFERENCES erp_consolidation_group (id),
    period date NOT NULL CHECK (EXTRACT(DAY FROM period) = 1),
    snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
    evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'array' AND jsonb_array_length(evidence) = 2),
    reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 1000),
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    UNIQUE (group_id, id),
    UNIQUE (id, created_by)
);

CREATE TABLE erp_intercompany_reconciliation_decision (
    reconciliation_id uuid PRIMARY KEY,
    created_by text NOT NULL,
    actor_id text NOT NULL CHECK (actor_id <> created_by),
    status text NOT NULL CHECK (status IN ('APPROVED', 'REJECTED')),
    reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 1000),
    decided_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    FOREIGN KEY (reconciliation_id, created_by) REFERENCES erp_intercompany_reconciliation (id, created_by)
);

CREATE TABLE erp_intercompany_reconciliation_claim (
    group_id text NOT NULL,
    reconciliation_id uuid NOT NULL,
    entry_id bigint NOT NULL,
    line_number integer NOT NULL,
    PRIMARY KEY (group_id, entry_id, line_number),
    FOREIGN KEY (group_id, reconciliation_id) REFERENCES erp_intercompany_reconciliation (group_id, id),
    FOREIGN KEY (entry_id, line_number) REFERENCES erp_ledger_line (entry_id, line_number)
);

CREATE INDEX erp_intercompany_reconciliation_period
    ON erp_intercompany_reconciliation (group_id, period, created_at DESC, id DESC);

CREATE INDEX erp_intercompany_reconciliation_claim_record
    ON erp_intercompany_reconciliation_claim (reconciliation_id);

CREATE FUNCTION erp_reject_intercompany_reconciliation_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Intercompany reconciliation history is append-only';
END;
$$;

CREATE TRIGGER erp_intercompany_reconciliation_append_only
    BEFORE UPDATE OR DELETE ON erp_intercompany_reconciliation
    FOR EACH ROW EXECUTE FUNCTION erp_reject_intercompany_reconciliation_mutation();

CREATE TRIGGER erp_intercompany_reconciliation_decision_append_only
    BEFORE UPDATE OR DELETE ON erp_intercompany_reconciliation_decision
    FOR EACH ROW EXECUTE FUNCTION erp_reject_intercompany_reconciliation_mutation();

INSERT INTO erp_consolidation_grant (group_id, company_id, branch_id, actor_id)
SELECT member.group_id, branch.company_id, branch.id, 'horizonte-sp-group_reviewer'
FROM erp_branch branch JOIN erp_consolidation_member member ON member.company_id = branch.company_id
WHERE member.group_id = 'grupo-piloto' AND branch.company_id = 'horizonte' AND branch.id = 'horizonte-sp';
