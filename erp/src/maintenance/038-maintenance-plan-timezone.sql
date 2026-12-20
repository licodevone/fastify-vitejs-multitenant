ALTER TABLE erp_maintenance_plan ADD COLUMN time_zone text;

UPDATE erp_maintenance_plan AS plan
SET time_zone = CASE WHEN branch.jurisdiction = 'PT' OR branch.jurisdiction LIKE 'PT-%' THEN 'Europe/Lisbon'
                     ELSE COALESCE(policy.time_zone,
                                   CASE WHEN branch.jurisdiction = 'BR' OR branch.jurisdiction LIKE 'BR-%'
                                        THEN 'America/Sao_Paulo' ELSE 'UTC' END)
                END
FROM erp_branch AS branch
LEFT JOIN erp_accounting_policy AS policy ON policy.company_id = branch.company_id
WHERE branch.company_id = plan.company_id AND branch.id = plan.branch_id;

ALTER TABLE erp_maintenance_plan ALTER COLUMN time_zone SET NOT NULL;
