CREATE TABLE erp_production_lot_expiry (
    report_id uuid PRIMARY KEY REFERENCES erp_production_lot_stock (report_id),
    expires_on date NOT NULL,
    reason text NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 400),
    recorded_by text NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TRIGGER erp_production_lot_expiry_append_only
    BEFORE UPDATE OR DELETE ON erp_production_lot_expiry
    FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();

CREATE FUNCTION erp_lot_business_date(p_company_id text, p_branch_id text) RETURNS date
LANGUAGE sql STABLE AS $$
    SELECT (transaction_timestamp() AT TIME ZONE
        CASE WHEN branch.jurisdiction = 'PT' OR branch.jurisdiction LIKE 'PT-%' THEN 'Europe/Lisbon'
             ELSE coalesce(policy.time_zone, CASE WHEN branch.jurisdiction = 'BR' OR branch.jurisdiction LIKE 'BR-%'
                  THEN 'America/Sao_Paulo' ELSE 'UTC' END) END)::date
    FROM erp_branch branch LEFT JOIN erp_accounting_policy policy ON policy.company_id = branch.company_id
    WHERE branch.company_id = p_company_id AND branch.id = p_branch_id;
$$;

CREATE FUNCTION erp_guard_expired_production_lot_stock() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF (NEW.reserved > OLD.reserved OR (NEW.quantity < OLD.quantity AND NEW.reserved < OLD.reserved))
       AND EXISTS (SELECT 1 FROM erp_production_lot_expiry expiry WHERE expiry.report_id = OLD.report_id
         AND expiry.expires_on < erp_lot_business_date(OLD.company_id, OLD.branch_id)) THEN
        RAISE EXCEPTION USING ERRCODE = 'P7501', MESSAGE = 'Expired production lot cannot be reserved or shipped';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_production_lot_expiry_protection
    BEFORE UPDATE OF quantity, reserved ON erp_production_lot_stock
    FOR EACH ROW EXECUTE FUNCTION erp_guard_expired_production_lot_stock();
