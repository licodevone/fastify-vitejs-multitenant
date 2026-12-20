ALTER TABLE erp_transport_record
    ADD COLUMN promised_delivery_on date;

CREATE INDEX erp_transport_record_dispatch_scope
    ON erp_transport_record (company_id, branch_id, dispatched_at, carrier_id)
    WHERE dispatched_at IS NOT NULL;

CREATE FUNCTION erp_transport_preserve_delivery_promise() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.promised_delivery_on IS DISTINCT FROM NEW.promised_delivery_on THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Transport delivery promise is immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_transport_delivery_promise_immutable BEFORE UPDATE ON erp_transport_record
    FOR EACH ROW EXECUTE FUNCTION erp_transport_preserve_delivery_promise();
