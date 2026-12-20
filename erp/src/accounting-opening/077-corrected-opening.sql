ALTER TABLE erp_accounting_opening
    ADD COLUMN correction_id uuid REFERENCES erp_accounting_correction (id);

DROP INDEX erp_accounting_opening_applied_currency;
CREATE UNIQUE INDEX erp_accounting_opening_applied_currency
    ON erp_accounting_opening (company_id, branch_id, currency)
    WHERE status = 'APPLIED' AND correction_id IS NULL;

CREATE UNIQUE INDEX erp_accounting_opening_live_replacement
    ON erp_accounting_opening (correction_id)
    WHERE status <> 'REJECTED' AND correction_id IS NOT NULL;

CREATE OR REPLACE FUNCTION erp_guard_accounting_opening() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.correction_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM erp_accounting_correction correction
            WHERE correction.id = NEW.correction_id AND correction.company_id = NEW.company_id
              AND correction.branch_id = NEW.branch_id AND correction.status = 'APPROVED'
              AND correction.currency = NEW.currency AND correction.period <= NEW.period
        ) THEN
            RAISE EXCEPTION 'The opening replacement requires an approved reversal in the same scope and currency'
                USING ERRCODE = '23514', CONSTRAINT = 'erp_accounting_opening_replacement_source';
        END IF;
        RETURN NEW;
    END IF;

    IF TG_OP = 'DELETE' OR OLD.status <> 'DRAFT' OR NEW.status = 'DRAFT'
        OR ROW(OLD.id, OLD.company_id, OLD.branch_id, OLD.reference, OLD.period, OLD.currency, OLD.lines,
               OLD.created_by, OLD.created_at, OLD.correction_id)
            IS DISTINCT FROM
           ROW(NEW.id, NEW.company_id, NEW.branch_id, NEW.reference, NEW.period, NEW.currency, NEW.lines,
               NEW.created_by, NEW.created_at, NEW.correction_id)
    THEN
        RAISE EXCEPTION 'The opening balance snapshot is immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_accounting_opening_replacement_guard BEFORE INSERT ON erp_accounting_opening
FOR EACH ROW EXECUTE FUNCTION erp_guard_accounting_opening();
