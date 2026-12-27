CREATE INDEX erp_tax_catalog_publication_rejected_at
    ON erp_tax_catalog_publication (reviewed_at)
    WHERE status = 'REJECTED';
