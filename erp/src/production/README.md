# Ordens de produção do piloto

O planejador cria uma ordem na filial com base na revisão ativa da estrutura. O ERP congela a revisão e multiplica as quantidades diretas dos componentes pelo total de unidades planejadas. O gerente libera a ordem com justificativa. Um operador diferente do planejador e do gerente pode apontar uma quantidade e sua referência, ou concluir o saldo que resta. Cada apontamento registra o consumo proporcional dos insumos e a entrada de produto acabado na mesma transação.

`POST /api/production/orders/:id/actions/report` registra unidades boas. A ação `loss` consome os insumos proporcionais e registra unidades perdidas. Ambas recebem `quantity`, `reference` e `reason` e compartilham a unicidade da referência na ordem. A ação `complete` recebe `reason` e registra o saldo restante como unidades boas.

A ordem é concluída quando unidades boas e perdidas somam o total planejado. A inspeção avalia somente as unidades boas de uma ordem concluída. O histórico distingue `OUTPUT` e `LOSS` e apresenta quantidade, autoria, justificativa e referência. Os movimentos de produção e perda usam o identificador do apontamento. O movimento de `complete` referencia a ordem.

O gerente pode cancelar a ordem enquanto não houver apontamento. A revisão da estrutura precisa estar ativa na liberação e no primeiro apontamento. Depois do início, a ordem usa a revisão congelada, inclusive após a ativação de outra revisão. A disponibilidade dos insumos e a atividade dos cadastros são verificadas a cada apontamento. A liberação da ordem não reserva material.

A ordem usa apenas os componentes diretos da revisão congelada. Submontagens são componentes de estoque e podem ter suas próprias ordens. Permanecem pendentes roteiros, capacidade, lotes, séries, estorno de apontamentos, custo e contabilização da produção.
