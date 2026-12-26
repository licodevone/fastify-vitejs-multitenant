ALTER TABLE erp_bank_statement_import_receipt
    ADD COLUMN line_evidence jsonb,
    ADD CHECK (line_evidence IS NULL OR
        (jsonb_typeof(line_evidence) = 'array' AND jsonb_array_length(line_evidence) = inserted + repeated));
