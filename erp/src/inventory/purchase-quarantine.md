# Retenção de recebimentos de compra

A inspeção pode reter uma quantidade fisicamente identificada em um recebimento ativo da própria filial. A solicitação registra o pedido, a referência do recebimento, o SKU e a evidência da conferência. O total das retenções ativas segue o menor limite entre a quantidade recebida e o saldo genérico livre. O piloto pressupõe conferência e separação física pela equipe de qualidade.

A retenção reduz a disponibilidade para operações genéricas e protege o recebimento contra estorno até a liberação. A gerência da qualidade libera a retenção integral mediante justificativa, com identidade diferente da pessoa que a registrou. Cada registro e cada liberação ficam na trilha auditável da filial.

O saldo físico e os lançamentos do recebimento são preservados durante a retenção e a liberação. A migração `107-purchase-receipt-quarantine.sql` incorpora o estoque retido à projeção de saldo protegido.

A consulta `GET /api/quality/purchase-quarantine/suppliers` consolida retenções por fornecedor e SKU da filial selecionada. Identifica fornecedores cadastrados pelo cadastro da empresa e agrupa fornecedores avulsos pelo nome registrado nas compras. Mostra quantidades exatas como texto, o total histórico liberado e a idade da retenção ativa mais antiga em períodos completos de 24 horas. A consulta exibe até 100 combinações e prioriza as retenções ativas mais antigas. O total histórico conta cada liberação, inclusive quando o saldo físico passou por nova retenção.
