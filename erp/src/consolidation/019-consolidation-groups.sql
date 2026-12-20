CREATE TABLE erp_consolidation_group (
    id text PRIMARY KEY CHECK (id ~ '^[a-z0-9][a-z0-9-]{0,59}$'),
    name text NOT NULL
);

CREATE TABLE erp_consolidation_member (
    group_id text NOT NULL REFERENCES erp_consolidation_group (id),
    company_id text NOT NULL REFERENCES erp_company (id),
    first_period date NOT NULL CHECK (EXTRACT(DAY FROM first_period) = 1),
    after_last_period date CHECK (EXTRACT(DAY FROM after_last_period) = 1 AND after_last_period > first_period),
    PRIMARY KEY (group_id, company_id),
    UNIQUE (company_id)
);

CREATE TABLE erp_consolidation_grant (
    group_id text NOT NULL,
    company_id text NOT NULL,
    branch_id text NOT NULL,
    actor_id text NOT NULL,
    revoked_at timestamptz,
    PRIMARY KEY (group_id, company_id, branch_id, actor_id),
    FOREIGN KEY (group_id, company_id) REFERENCES erp_consolidation_member (group_id, company_id),
    FOREIGN KEY (company_id, branch_id) REFERENCES erp_branch (company_id, id)
);

CREATE TABLE erp_consolidation_account (
    group_id text NOT NULL REFERENCES erp_consolidation_group (id),
    code text NOT NULL,
    name text NOT NULL,
    PRIMARY KEY (group_id, code)
);

CREATE TABLE erp_consolidation_account_map (
    group_id text NOT NULL,
    company_id text NOT NULL,
    local_account text NOT NULL,
    group_account text NOT NULL,
    PRIMARY KEY (group_id, company_id, local_account),
    FOREIGN KEY (group_id, company_id) REFERENCES erp_consolidation_member (group_id, company_id),
    FOREIGN KEY (company_id, local_account) REFERENCES erp_chart_account (company_id, code),
    FOREIGN KEY (group_id, group_account) REFERENCES erp_consolidation_account (group_id, code)
);

CREATE INDEX erp_ledger_group_period ON erp_ledger_entry (company_id, period, id);

INSERT INTO erp_consolidation_group (id, name) VALUES ('grupo-piloto', 'Grupo piloto');

INSERT INTO erp_consolidation_member (group_id, company_id, first_period)
SELECT 'grupo-piloto', id, DATE '2000-01-01' FROM erp_company WHERE id IN ('horizonte', 'vertice');

INSERT INTO erp_consolidation_grant (group_id, company_id, branch_id, actor_id)
SELECT member.group_id, branch.company_id, branch.id, 'horizonte-sp-group_controller'
FROM erp_branch branch JOIN erp_consolidation_member member ON member.company_id = branch.company_id
WHERE branch.company_id = 'horizonte' AND branch.id = 'horizonte-sp';

INSERT INTO erp_consolidation_account (group_id, code, name)
VALUES ('grupo-piloto', 'ACCOUNTS_RECEIVABLE', 'Contas a receber'),
       ('grupo-piloto', 'BANK', 'Bancos'),
       ('grupo-piloto', 'INVENTORY', 'Estoque'),
       ('grupo-piloto', 'ACCOUNTS_PAYABLE', 'Contas a pagar'),
       ('grupo-piloto', 'RECEIPT_CLEARING', 'Transição de recebimentos'),
       ('grupo-piloto', 'SALES', 'Receita de vendas'),
       ('grupo-piloto', 'SALES_RETURNS', 'Devoluções de vendas'),
       ('grupo-piloto', 'PURCHASE_PRICE_VARIANCE', 'Variação de preço de compra');

INSERT INTO erp_consolidation_account_map (group_id, company_id, local_account, group_account)
SELECT group_account.group_id, account.company_id, account.code, group_account.code
FROM erp_consolidation_account group_account
JOIN erp_consolidation_member member ON member.group_id = group_account.group_id
JOIN erp_chart_account account ON account.company_id = member.company_id AND account.code = group_account.code
WHERE account.system;
