# Endereçamento físico da filial

A controladoria cadastra endereços identificados por código, nome e zona. O código é único na filial e aceita letras, números, ponto, hífen, barra e sublinhado. A equipe de estoque registra o endereço padrão de um SKU ativo da empresa e pode trocá-lo mediante justificativa. O mesmo SKU pode ter um endereço padrão distinto em outra filial.

O desenho guarda o endereço vigente e o histórico imutável de revisões, com data, responsável e justificativa. Uma nova atribuição entra em vigor ao ser registrada. O catálogo e o histórico servem à localização física de produtos. Os saldos permanecem por filial e SKU, de modo que esses registros não alteram quantidades, reservas ou movimentos. Operações de depósito, separação, transferência e contagem por endereço exigem controle de saldo por endereço.

Os métodos de gravação do módulo recebem um cliente PostgreSQL transacional. As leituras são limitadas aos primeiros 100 resultados e sinalizam recortes truncados. O histórico de um SKU começa pela atribuição mais recente.
