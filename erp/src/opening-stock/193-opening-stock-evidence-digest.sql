ALTER TABLE erp_opening_stock_reconciliation
  ADD COLUMN evidence_digest text CHECK (evidence_digest IS NULL OR evidence_digest ~ '^[0-9a-f]{64}$');
