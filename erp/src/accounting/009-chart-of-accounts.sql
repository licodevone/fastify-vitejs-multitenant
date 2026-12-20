CREATE TABLE erp_chart_account (
    company_id text NOT NULL REFERENCES erp_company (id),
    code text NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9._-]{0,39}$'),
    name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
    type text NOT NULL CHECK (type IN ('ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE')),
    parent_code text,
    postable boolean NOT NULL,
    active boolean NOT NULL DEFAULT true,
    system boolean NOT NULL DEFAULT false,
    version integer NOT NULL DEFAULT 1 CHECK (version > 0),
    PRIMARY KEY (company_id, code),
    FOREIGN KEY (company_id, parent_code) REFERENCES erp_chart_account (company_id, code),
    CHECK (parent_code IS DISTINCT FROM code),
    CHECK (NOT system OR (postable AND active))
);

CREATE INDEX erp_chart_account_parent
    ON erp_chart_account (company_id, parent_code) WHERE parent_code IS NOT NULL;

CREATE TABLE erp_chart_account_revision (
    company_id text NOT NULL,
    code text NOT NULL,
    version integer NOT NULL CHECK (version > 0),
    actor_id text NOT NULL,
    reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 400),
    snapshot jsonb NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (company_id, code, version),
    FOREIGN KEY (company_id, code) REFERENCES erp_chart_account (company_id, code)
);

CREATE TRIGGER erp_chart_revision_append_only BEFORE UPDATE OR DELETE ON erp_chart_account_revision
FOR EACH ROW EXECUTE FUNCTION erp_reject_ledger_mutation();

INSERT INTO erp_chart_account (company_id, code, name, type, parent_code, postable, system)
SELECT company.id, starter.code, starter.name, starter.type, starter.parent_code, starter.postable, starter.postable
FROM erp_company company
CROSS JOIN (VALUES
    ('1', 'Ativo', 'ASSET', NULL, false),
    ('2', 'Passivo', 'LIABILITY', NULL, false),
    ('3', 'Patrimônio líquido', 'EQUITY', NULL, false),
    ('4', 'Receita', 'REVENUE', NULL, false),
    ('5', 'Despesa', 'EXPENSE', NULL, false),
    ('ACCOUNTS_RECEIVABLE', 'Contas a receber', 'ASSET', '1', true),
    ('BANK', 'Bancos', 'ASSET', '1', true),
    ('INVENTORY', 'Estoque', 'ASSET', '1', true),
    ('ACCOUNTS_PAYABLE', 'Contas a pagar', 'LIABILITY', '2', true),
    ('RECEIPT_CLEARING', 'Transição de recebimentos', 'LIABILITY', '2', true),
    ('SALES', 'Receita de vendas', 'REVENUE', '4', true),
    ('SALES_RETURNS', 'Devoluções de vendas', 'REVENUE', '4', true),
    ('PURCHASE_PRICE_VARIANCE', 'Variação de preço de compra', 'EXPENSE', '5', true)
) starter(code, name, type, parent_code, postable);

INSERT INTO erp_chart_account_revision (company_id, code, version, actor_id, reason, snapshot)
SELECT company_id, code, version, 'system:migration-009', 'Cadastro inicial de contas do piloto',
       jsonb_build_object('code', code, 'name', name, 'type', type, 'parentCode', parent_code,
                          'postable', postable, 'active', active, 'system', system, 'version', version)
FROM erp_chart_account ORDER BY company_id, code;
