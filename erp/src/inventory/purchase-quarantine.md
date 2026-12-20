# Retenção de recebimentos de compra

A inspeção pode reter uma quantidade fisicamente identificada em um recebimento ativo da própria filial. A solicitação registra o pedido, a referência do recebimento, o SKU e a evidência da conferência. O total das retenções ativas segue o menor limite entre a quantidade recebida e o saldo genérico livre. O piloto pressupõe conferência e separação física pela equipe de qualidade.

A retenção reduz a disponibilidade para operações genéricas e protege o recebimento contra estorno até a liberação. A gerência da qualidade libera a retenção integral mediante justificativa, com identidade diferente da pessoa que a registrou. Cada registro e cada liberação ficam na trilha auditável da filial.

O saldo físico e os lançamentos do recebimento são preservados durante a retenção e a liberação. A migração `107-purchase-receipt-quarantine.sql` incorpora o estoque retido à projeção de saldo protegido.

A inspeção pode registrar uma amostra com tamanho, limite de unidades com defeito, unidades encontradas com defeito, método e evidência. A gerência revisa cada amostra com identidade distinta da autoria. Uma amostra acima do limite pode receber parecer de rejeição. A reinspeção exige evidência diferente, tamanho igual ou maior e limite igual ou menor, com preservação de todas as revisões.

Retenções com amostragem iniciada exigem que a revisão mais recente esteja aprovada para seguir à liberação. A aprovação da amostra mantém a retenção ativa. O fluxo anterior de liberação continua disponível quando não há amostra registrada. O critério informado representa a conferência interna aplicada àquela retenção. A migração `125-purchase-quarantine-sampling.sql` persiste as amostras e decisões em tabelas de histórico.

A consulta `GET /api/quality/purchase-quarantine/suppliers` consolida retenções por fornecedor e SKU da filial selecionada. Identifica fornecedores cadastrados pelo cadastro da empresa e agrupa fornecedores avulsos pelo nome registrado nas compras. Mostra quantidades exatas como texto, o total histórico liberado e a idade da retenção ativa mais antiga em períodos completos de 24 horas. A consulta exibe até 100 combinações e prioriza as retenções ativas mais antigas. O total histórico conta cada liberação, inclusive quando o saldo físico passou por nova retenção.

A consulta `GET /api/quality/purchase-quarantine/sampling-report` reúne evidências revisadas da filial por fornecedor e SKU. Considera a última amostra revisada de cada retenção para as quantidades examinadas, os defeitos, a conformidade com o limite e a decisão. Registra reinspeções revisadas e amostras revisadas fora do limite em contadores históricos separados. A consulta inclui retenções liberadas e aceita filtro exato por SKU. O limite varia de 1 a 100 combinações, priorizando as com mais retenções atualmente fora do limite na última amostra revisada.
