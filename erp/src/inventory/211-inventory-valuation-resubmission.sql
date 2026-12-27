ALTER TABLE erp_inventory_adjustment_valuation_reconciliation
    ADD COLUMN supersedes_id uuid UNIQUE REFERENCES erp_inventory_adjustment_valuation_reconciliation(id);

CREATE FUNCTION erp_check_inventory_valuation_predecessor() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.supersedes_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM erp_inventory_adjustment_valuation_reconciliation previous
        WHERE previous.id = NEW.supersedes_id AND previous.company_id = NEW.company_id
          AND previous.branch_id = NEW.branch_id AND previous.count_id = NEW.count_id
          AND previous.basis_id = NEW.basis_id AND previous.status = 'REJECTED'
    ) THEN
        RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Inventory valuation predecessor must be rejected and match the scope and basis';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_inventory_valuation_predecessor
    BEFORE INSERT ON erp_inventory_adjustment_valuation_reconciliation
    FOR EACH ROW EXECUTE FUNCTION erp_check_inventory_valuation_predecessor();
