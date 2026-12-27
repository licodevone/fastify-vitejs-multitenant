CREATE INDEX erp_transport_fiscal_preview_returned_at
    ON erp_transport_fiscal_preview (reviewed_at)
    WHERE status = 'RETURNED';
