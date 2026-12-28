CREATE TABLE erp_inventory_adjustment_posting_reversal (
    id uuid PRIMARY KEY,
    count_id uuid NOT NULL UNIQUE REFERENCES erp_inventory_adjustment_posting(count_id),
    company_id text NOT NULL,
    branch_id text NOT NULL,
    module text NOT NULL DEFAULT 'inventory_adjustment' CHECK (module = 'inventory_adjustment'),
    source_entry_id text GENERATED ALWAYS AS (id::text) STORED,
    effective_at timestamptz NOT NULL,
    reversed_by text NOT NULL CHECK (length(btrim(reversed_by)) > 0),
    reversed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400),
    FOREIGN KEY (company_id, branch_id, module, count_id, source_entry_id)
        REFERENCES erp_ledger_entry (company_id, branch_id, module, document_id, source_entry_id)
        DEFERRABLE INITIALLY DEFERRED
);

CREATE FUNCTION erp_check_inventory_adjustment_posting_reversal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM erp_inventory_adjustment_posting posting
        JOIN erp_ledger_entry original
          ON (original.company_id, original.branch_id, original.module, original.document_id, original.source_entry_id)
            = (posting.company_id, posting.branch_id, posting.module, posting.count_id, posting.source_entry_id)
        WHERE posting.count_id = NEW.count_id AND posting.company_id = NEW.company_id
            AND posting.branch_id = NEW.branch_id AND posting.posted_by <> NEW.reversed_by
            AND NEW.effective_at >= original.occurred_at
    ) THEN
        RAISE EXCEPTION 'O estorno exige lançamento original na filial, autoria distinta e data compatível.'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_inventory_adjustment_posting_reversal_guard BEFORE INSERT ON erp_inventory_adjustment_posting_reversal
    FOR EACH ROW EXECUTE FUNCTION erp_check_inventory_adjustment_posting_reversal();

CREATE TRIGGER erp_inventory_adjustment_posting_reversal_immutable BEFORE UPDATE OR DELETE ON erp_inventory_adjustment_posting_reversal
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
