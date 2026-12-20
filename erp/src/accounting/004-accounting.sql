CREATE TABLE erp_accounting_policy (
    company_id text PRIMARY KEY REFERENCES erp_company (id),
    time_zone text NOT NULL
);

INSERT INTO erp_accounting_policy (company_id, time_zone)
SELECT id, 'America/Sao_Paulo' FROM erp_company;

CREATE TABLE erp_accounting_period (
    company_id text NOT NULL REFERENCES erp_accounting_policy (company_id),
    period date NOT NULL CHECK (EXTRACT(DAY FROM period) = 1),
    status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CLOSED')),
    PRIMARY KEY (company_id, period)
);

CREATE TABLE erp_accounting_period_action (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    company_id text NOT NULL,
    period date NOT NULL,
    action text NOT NULL CHECK (action IN ('close', 'reopen')),
    actor_id text NOT NULL,
    reason text NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (company_id, period) REFERENCES erp_accounting_period (company_id, period)
);

CREATE TABLE erp_ledger_entry (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    period date NOT NULL,
    module text NOT NULL CHECK (module IN ('purchase', 'sales')),
    document_id uuid NOT NULL,
    source_entry_id text NOT NULL,
    source_type text NOT NULL,
    source_reference text NOT NULL,
    reversal_of text,
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    occurred_at timestamptz NOT NULL,
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id),
    FOREIGN KEY (company_id, period) REFERENCES erp_accounting_period (company_id, period),
    UNIQUE (company_id, branch_id, module, document_id, source_entry_id),
    FOREIGN KEY (company_id, branch_id, module, document_id, reversal_of)
        REFERENCES erp_ledger_entry (company_id, branch_id, module, document_id, source_entry_id)
        DEFERRABLE INITIALLY DEFERRED
);

CREATE INDEX erp_ledger_entry_scope ON erp_ledger_entry (company_id, branch_id, period, occurred_at, id);

CREATE TABLE erp_ledger_line (
    entry_id bigint NOT NULL REFERENCES erp_ledger_entry (id),
    line_number integer NOT NULL CHECK (line_number > 0),
    account text NOT NULL CHECK (length(account) > 0),
    debit_minor bigint NOT NULL CHECK (debit_minor BETWEEN 0 AND 9007199254740991),
    credit_minor bigint NOT NULL CHECK (credit_minor BETWEEN 0 AND 9007199254740991),
    PRIMARY KEY (entry_id, line_number),
    CHECK ((debit_minor > 0 AND credit_minor = 0) OR (credit_minor > 0 AND debit_minor = 0))
);

CREATE TEMP TABLE erp_ledger_backfill ON COMMIT DROP AS
SELECT document.company_id, document.branch_id, document.module, document.id AS document_id,
       journal.entry, (journal.entry->>'occurredAt')::timestamptz AS occurred_at,
       date_trunc('month', (journal.entry->>'occurredAt')::timestamptz AT TIME ZONE policy.time_zone)::date AS period
FROM (
    SELECT company_id, branch_id, 'purchase' AS module, id, snapshot FROM erp_purchase
    UNION ALL
    SELECT company_id, branch_id, 'sales' AS module, id, snapshot FROM erp_sales_order
) document
JOIN erp_accounting_policy policy USING (company_id)
CROSS JOIN LATERAL jsonb_array_elements(document.snapshot->'journal') journal(entry);

INSERT INTO erp_accounting_period (company_id, period)
SELECT DISTINCT company_id, period FROM erp_ledger_backfill;

INSERT INTO erp_ledger_entry (
    company_id, branch_id, period, module, document_id, source_entry_id, source_type, source_reference,
    reversal_of, currency, occurred_at
)
SELECT company_id, branch_id, period, module, document_id, entry->>'id',
       coalesce(entry->>'sourceType', entry->>'kind'), coalesce(entry->>'sourceId', entry->>'reference'),
       entry->>'reversalOf', entry->>'currency', occurred_at
FROM erp_ledger_backfill;

INSERT INTO erp_ledger_line (entry_id, line_number, account, debit_minor, credit_minor)
SELECT posted.id, line.number, line.value->>'account',
       (line.value->>'debitMinor')::bigint, (line.value->>'creditMinor')::bigint
FROM erp_ledger_backfill legacy
JOIN erp_ledger_entry posted
  ON posted.company_id = legacy.company_id AND posted.branch_id = legacy.branch_id
 AND posted.module = legacy.module AND posted.document_id = legacy.document_id
 AND posted.source_entry_id = legacy.entry->>'id'
CROSS JOIN LATERAL jsonb_array_elements(legacy.entry->'lines') WITH ORDINALITY line(value, number);

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM erp_ledger_entry entry
        LEFT JOIN erp_ledger_line line ON line.entry_id = entry.id
        GROUP BY entry.id
        HAVING count(line.entry_id) < 2 OR sum(line.debit_minor) <> sum(line.credit_minor)
    ) THEN
        RAISE EXCEPTION 'Existing journal contains missing or unbalanced lines';
    END IF;
END;
$$;

CREATE FUNCTION erp_reject_ledger_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Posted accounting history is append-only';
END;
$$;

CREATE TRIGGER erp_ledger_entry_append_only BEFORE UPDATE OR DELETE ON erp_ledger_entry
FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();

CREATE TRIGGER erp_ledger_line_append_only BEFORE UPDATE OR DELETE ON erp_ledger_line
FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();

CREATE TRIGGER erp_accounting_period_action_append_only BEFORE UPDATE OR DELETE ON erp_accounting_period_action
FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
