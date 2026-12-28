ALTER TABLE erp_ledger_entry DROP CONSTRAINT erp_ledger_entry_module_check;
ALTER TABLE erp_ledger_entry ADD CONSTRAINT erp_ledger_entry_module_check CHECK (
    module IN ('purchase', 'sales', 'opening_balance', 'correction', 'depreciation', 'asset_acquisition',
        'asset_disposal', 'result_closing', 'project_indirect_cost', 'inventory_adjustment')
);

CREATE TABLE erp_inventory_adjustment_posting (
    count_id uuid PRIMARY KEY REFERENCES erp_inventory_adjustment_official_valuation(count_id),
    company_id text NOT NULL,
    branch_id text NOT NULL,
    module text NOT NULL DEFAULT 'inventory_adjustment' CHECK (module = 'inventory_adjustment'),
    source_entry_id text GENERATED ALWAYS AS (count_id::text) STORED,
    posted_by text NOT NULL CHECK (length(btrim(posted_by)) > 0),
    posted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400),
    FOREIGN KEY (company_id, branch_id, module, count_id, source_entry_id)
        REFERENCES erp_ledger_entry (company_id, branch_id, module, document_id, source_entry_id)
        DEFERRABLE INITIALLY DEFERRED
);

CREATE FUNCTION erp_check_inventory_adjustment_posting() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM erp_inventory_count count_row
        JOIN erp_inventory_adjustment_official_valuation valuation ON valuation.count_id = count_row.id
        WHERE count_row.id = NEW.count_id AND count_row.company_id = NEW.company_id
            AND count_row.branch_id = NEW.branch_id AND valuation.recorded_by <> NEW.posted_by
    ) THEN
        RAISE EXCEPTION 'O lançamento exige valoração registrada na filial e segregação de funções.'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_inventory_adjustment_posting_guard BEFORE INSERT ON erp_inventory_adjustment_posting
    FOR EACH ROW EXECUTE FUNCTION erp_check_inventory_adjustment_posting();

CREATE TRIGGER erp_inventory_adjustment_posting_immutable
    BEFORE UPDATE OR DELETE ON erp_inventory_adjustment_posting
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();
