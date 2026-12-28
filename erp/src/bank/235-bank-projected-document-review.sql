CREATE TABLE erp_bank_projected_document_review (
    statement_entry_id uuid PRIMARY KEY REFERENCES erp_bank_statement_entry (id),
    document jsonb NOT NULL CHECK (jsonb_typeof(document) = 'object'),
    reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 400),
    reviewed_by text NOT NULL CHECK (length(btrim(reviewed_by)) > 0),
    reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE FUNCTION erp_check_bank_projected_document_review() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    entry erp_bank_statement_entry%ROWTYPE;
BEGIN
    SELECT * INTO entry FROM erp_bank_statement_entry WHERE id = NEW.statement_entry_id FOR UPDATE;
    IF NOT FOUND OR entry.matched_purchase_id IS NOT NULL OR entry.matched_sale_id IS NOT NULL
        OR entry.imported_by = NEW.reviewed_by
        OR (NEW.document->>'currency') IS DISTINCT FROM entry.currency
        OR (NEW.document->>'amountMinor') IS DISTINCT FROM entry.amount_minor::text
        OR (entry.direction = 'CREDIT' AND (NEW.document->>'field') IS DISTINCT FROM 'collectibleMinor')
        OR (entry.direction = 'DEBIT' AND NOT coalesce(
            (NEW.document->>'field') IN ('payableMinor', 'blockedPayableMinor', 'refundableMinor'), false))
    THEN
        RAISE EXCEPTION 'Projected document review requires an independent review of a free exact statement line'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER erp_bank_projected_document_review_guard
    BEFORE INSERT ON erp_bank_projected_document_review
    FOR EACH ROW EXECUTE FUNCTION erp_check_bank_projected_document_review();

CREATE TRIGGER erp_bank_projected_document_review_immutable
    BEFORE UPDATE OR DELETE ON erp_bank_projected_document_review
    FOR EACH ROW EXECUTE FUNCTION erp_preserve_bank_balance_evidence();
