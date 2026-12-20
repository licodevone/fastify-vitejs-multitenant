ALTER TABLE erp_partner DROP CONSTRAINT erp_partner_tax_id_check;
ALTER TABLE erp_partner ADD COLUMN tax_country text NOT NULL DEFAULT 'BR';
ALTER TABLE erp_partner ADD CONSTRAINT erp_partner_tax_country_format CHECK (
    (tax_country = 'BR' AND tax_id ~ '^[A-Z0-9]{12}[0-9]{2}$') OR
    (tax_country = 'PT' AND tax_id ~ '^[0-9]{9}$')
);
