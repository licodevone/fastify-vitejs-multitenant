CREATE TABLE erp_bank_statement_reconciliation_event (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    statement_entry_id uuid NOT NULL REFERENCES erp_bank_statement_entry (id),
    action text NOT NULL CHECK (action IN ('MATCHED', 'UNMATCHED')),
    document_type text NOT NULL CHECK (document_type IN ('PURCHASE_PAYMENT', 'SALE_RECEIPT', 'SALE_REFUND')),
    order_id uuid NOT NULL,
    document_id text NOT NULL CHECK (length(document_id) > 0),
    actor_id text NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX erp_bank_statement_reconciliation_event_entry
    ON erp_bank_statement_reconciliation_event (statement_entry_id, id DESC);

CREATE FUNCTION erp_guard_bank_statement_reconciliation_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Bank statement reconciliation events are immutable';
END;
$$;

CREATE TRIGGER erp_guard_bank_statement_reconciliation_event
    BEFORE UPDATE OR DELETE ON erp_bank_statement_reconciliation_event
    FOR EACH ROW EXECUTE FUNCTION erp_guard_bank_statement_reconciliation_event();
