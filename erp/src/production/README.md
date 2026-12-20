# Ordens de produção do piloto

O planejador cria uma ordem na filial com base na revisão ativa da estrutura. O ERP congela a revisão e multiplica as quantidades diretas dos componentes pelo total de unidades planejadas. O gerente libera a ordem com justificativa. Um operador diferente do planejador e do gerente pode apontar uma quantidade e sua referência, ou concluir o saldo que resta. Cada apontamento registra o consumo proporcional dos insumos e a entrada de produto acabado na mesma transação.

Quando existe roteiro ativo, suas etapas e durações ficam congeladas na ordem. Enquanto a ordem estiver liberada, o operador registra minutos efetivos por etapa em `POST /api/production/orders/:id/route-execution`, com `stepSequence`, `actualMinutes`, `reference` e `reason`. A referência é única na ordem e a mesma etapa aceita vários apontamentos. O `GET` na mesma rota lista os totais por etapa e os registros mais recentes, com paginação por `cursor`. Os tempos servem à comparação com o roteiro e são independentes dos movimentos de estoque e do encerramento da ordem.

`POST /api/production/orders/:id/actions/report` registra unidades boas. A ação `loss` consome os insumos proporcionais e registra unidades perdidas. Ambas recebem `quantity`, `reference` e `reason` e compartilham a unicidade da referência na ordem. A ação `complete` recebe `reason` e registra o saldo restante como unidades boas.

As ações `report` e `complete` aceitam `lotCode` opcional de até 80 caracteres ASCII alfanuméricos, com ponto, hífen, sublinhado ou barra após o primeiro caractere. O código fica gravado em maiúsculas e identifica um único apontamento positivo por empresa, filial e SKU. `GET /api/production/lots?sku=AA&lotCode=LOTE-001` encontra a ordem, as revisões, a quantidade e os movimentos de consumo dos insumos correspondentes. Apontamentos antigos e perdas podem ser consultados pelo histórico da ordem.

A ordem é concluída quando unidades boas e perdidas somam o total planejado. A inspeção avalia somente as unidades boas de uma ordem concluída. O histórico distingue `OUTPUT` e `LOSS` e apresenta quantidade, autoria, justificativa e referência. Os movimentos usam o identificador do apontamento. A primeira ação `complete` conserva o identificador da ordem como identificador do apontamento.

O gerente pode usar `reverse-loss` com `reportId` e `reason` para estornar uma perda da própria filial uma única vez. A ordem fica liberada para novos apontamentos se ainda não houver inspeção. O estorno restaura os insumos do movimento original com um movimento compensatório próprio e preserva o apontamento, os produtos acabados e a autoria da decisão.

O gerente pode cancelar a ordem quando não houver unidades boas ou perdas por estornar. A revisão da estrutura precisa estar ativa na liberação e no primeiro apontamento. Depois do início, a ordem usa a revisão congelada, inclusive após a ativação de outra revisão. A disponibilidade dos insumos e a atividade dos cadastros são verificadas a cada apontamento. A liberação da ordem não reserva material.

A ordem usa apenas os componentes diretos da revisão congelada. Submontagens são componentes de estoque e podem ter suas próprias ordens. Permanecem pendentes o vínculo de lotes com expedições e transferências, números de série, estorno de unidades boas, custo e contabilização da produção.

## Saldo reconciliado por lote

O apontamento identifica a fabricação original. O saldo do lote começa desconhecido, pois o histórico anterior pode conter saídas sem identificação. O controlador pode reconciliar uma contagem física com `initialize`, inclusive zero. A quantidade é limitada à produção do lote e ao saldo livre da posição principal que ainda não foi atribuído a outro lote.

O estoquista registra a baixa identificada com `issue`. A mesma transação reduz o saldo do lote e o estoque físico da filial e grava o movimento `production_lot_issue`. O controlador pode retirar a atribuição com `release`, devolvendo as unidades ao saldo disponível sem identificação de lote, sem alterar a quantidade física. Cada operação guarda autor, quantidade e justificativa.

O saldo atribuído a um lote fica protegido de reservas e baixas genéricas. A consulta da posição agregada inclui essas unidades no saldo físico. A consulta por lote informa o saldo `unassignedAvailable` que pode ser utilizado pelos fluxos genéricos. A baixa por lote pertence à trilha operacional de estoque.

O controlador pode registrar a data de validade de um lote contado uma única vez, com autoria, horário e justificativa. O lote permanece válido durante toda a data informada no fuso operacional da filial. Lotes sem data mantêm o fluxo anterior. Após o vencimento, reservas e expedições ficam bloqueadas, inclusive expedições já reservadas. É possível liberar reservas ou receber uma devolução vinculada ao lote. A baixa de unidades vencidas é identificada e exige justificativa, além de respeitar bloqueios de qualidade e reservas ainda abertas. A quantidade vencida permanece protegida no estoque físico até a baixa.
