# Ordens de produção do piloto

O planejador cria uma ordem na filial com base na revisão ativa da estrutura. O ERP congela a revisão e multiplica as quantidades diretas dos componentes pelo total de unidades planejadas. O gerente libera a ordem com justificativa. Um operador diferente do planejador e do gerente pode apontar uma quantidade e sua referência, ou concluir o saldo que resta. Cada apontamento registra o consumo proporcional dos insumos e a entrada de produto acabado na mesma transação.

`POST /api/production/orders/:id/actions/report` recebe `quantity`, `reference` e `reason`. A referência deve ser única na ordem. `complete` preserva o comando anterior com `reason` e conclui só o saldo restante. A ordem fica liberada até atingir a quantidade total, quando passa a concluída e fica elegível para inspeção. O histórico apresenta a quantidade, a autoria, a justificativa e a referência de cada registro. O movimento de um apontamento referencia o identificador do apontamento. O movimento de `complete` referencia a ordem.

O gerente pode cancelar a ordem enquanto nenhuma unidade tiver sido produzida. A revisão da estrutura precisa estar ativa na liberação e no primeiro apontamento. Depois do início, a ordem usa a revisão congelada, inclusive após a ativação de outra revisão. A disponibilidade dos insumos e a atividade dos cadastros são verificadas a cada apontamento. A liberação da ordem não reserva material.

A ordem usa apenas os componentes diretos da revisão congelada. Submontagens são componentes de estoque e podem ter suas próprias ordens. Permanecem pendentes roteiros, capacidade, lotes, séries, perdas, estorno de apontamentos, custo e contabilização da produção.
