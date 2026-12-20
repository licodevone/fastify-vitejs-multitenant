# Retenção de recebimentos de compra

A inspeção pode reter uma quantidade fisicamente identificada em um recebimento ativo da própria filial. A solicitação registra o pedido, a referência do recebimento, o SKU e a evidência da conferência. O total das retenções ativas segue o menor limite entre a quantidade recebida e o saldo genérico livre. O piloto pressupõe conferência e separação física pela equipe de qualidade.

A retenção reduz a disponibilidade para operações genéricas e protege o recebimento contra estorno até a liberação. A gerência da qualidade libera a retenção integral mediante justificativa, com identidade diferente da pessoa que a registrou. Cada registro e cada liberação ficam na trilha auditável da filial.

O saldo físico e os lançamentos do recebimento são preservados durante a retenção e a liberação. A migração `107-purchase-receipt-quarantine.sql` incorpora o estoque retido à projeção de saldo protegido.
