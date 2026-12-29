# Orçamento de compras do piloto

O gerente orçamentário cadastra centros de custo e limites por filial, competência e moeda. Um aprovador diferente do autor autoriza cada limite com justificativa. O orçamento aprovado permanece fixo no piloto.

O vínculo opcional de um pedido identifica centro de custo e competência. O envio para aprovação reserva o valor do pedido, na própria moeda, e o limite é travado durante o cálculo de saldo. A aprovação transforma a reserva em compromisso. Recebimento, fatura e pagamento preservam o compromisso. Revisão, rejeição e cancelamento que o fluxo de compras autorize liberam a reserva ou o compromisso e preservam a trilha da revisão. Um pedido reenviado após alteração precisa reservar novamente.

O painel permite baixar o cadastro em `GET /api/budget/registry/export`. O JSON versionado contém a página de limites da filial e os centros de custo, com situação, autoria e valores em unidades monetárias mínimas. O download consulta os dados vigentes em um mesmo retrato do banco e mantém as permissões da consulta do cadastro.

`GET /api/budget/registry` e a exportação aceitam filtros combináveis por situação (`status=DRAFT|APPROVED`), código exato do centro de custo (`costCenterCode`), competência (`period=AAAA-MM`) e moeda (`currency`). Os filtros são aplicados antes do limite de 100 dotações. O código também restringe a lista de centros de custo. O arquivo registra os filtros usados.

`minLimitMinor` e `maxLimitMinor` filtram pelo limite total da dotação em uma faixa inclusiva, antes da contagem e do cursor. Informe inteiros não negativos em texto, em unidades monetárias mínimas. Combine com moeda para consultar valores comparáveis.

Use `limit` de 1 a 100 e envie `nextCursor` como `cursor` com os mesmos filtros para seguir pela competência decrescente, centro de custo e moeda. A consulta paginada e o JSON informam `total` como texto decimal para o recorte completo e incluem os centros de custo das dotações da página.

Use `approvalAction=1` no cadastro e na exportação para consultar a disponibilidade de aprovação por dotação. `approvalAction` informa `allowed` e o primeiro `blocker` de perfil, autoria ou situação, conforme as regras do comando de aprovação. O painel usa esse diagnóstico para apresentar a ação ao perfil autenticado.

## Conferência do uso de orçamento aprovado

O serviço `getBudgetUsage(db, actor, budgetId)` consulta um limite aprovado na filial do gerente, do aprovador orçamentário ou da controladoria. A competência e a moeda são as do limite. A consulta informa reservas, compromissos, liberações e disponibilidade em unidades monetárias mínimas, com totais exatos para todo o histórico e até 100 revisões no detalhamento.

Somente os pedidos com compromisso ativo e vínculo confirmado com a revisão atual contribuem para a conferência financeira. A consulta separa o valor de notas contabilizadas e vigentes, notas bloqueadas, pagamentos ativos e saldo a pagar. A diferença entre o faturado e o compromisso ajuda a identificar compras ainda sem nota ou com variação de valor. Revisões ativas com dados de origem ausentes ou divergentes permanecem nos totais de reserva e compromisso e são sinalizadas no detalhamento.

A conferência acompanha os documentos de compras ligados ao orçamento, inclusive quando os pagamentos ocorrem em outra competência. Os pagamentos representam saídas registradas e a verificação da despesa por competência segue a apuração do razão. Alteração de limite, rateio e consolidação de despesas realizadas por conta contábil seguem pendentes.

Em **Execução orçamentária por competência**, os mesmos perfis da conferência de uso consultam todas as dotações aprovadas da filial. `GET /api/budget/period-usage?period=AAAA-MM` aceita `currency` opcional e agrupa por moeda. Mostra limites, reservas, compromissos, liberações, saldo disponível, valores faturados, pagos, a pagar, notas bloqueadas e vínculos divergentes. A competência é a da dotação, e a execução reflete o estado atual dos documentos vinculados. Valores e contagens saem como textos decimais exatos. O sufixo `/export` baixa o mesmo quadro em JSON versionado.

Use `costCenterCode` para consultar um código exato antes dos totais. Com `byCenter=1`, o painel e o JSON também mostram os valores por centro de custo e moeda, incluindo dotações aprovadas sem alocação. Os totais por moeda continuam disponíveis no mesmo recorte.

Use `compareTo=AAAA-MM` para comparar com uma competência anterior. Os mesmos filtros são aplicados às duas competências. `comparison` traz os totais da referência e as diferenças exatas por moeda, calculadas como o valor consultado menos o valor de referência. Uma moeda ausente em um dos lados contribui com zero para a diferença. As duas competências usam a situação dos documentos no momento da consulta.

Com `compareTo` e `byCenter=1`, `comparison.centers` traz a execução da referência por centro de custo e moeda, e `comparison.centerDifferences` compara cada combinação com a competência consultada. Combinações presentes em apenas uma competência aparecem na comparação com zero para o outro lado. O painel mostra esses dois detalhamentos no mesmo recorte do JSON.

O painel permite baixar a execução do orçamento em `GET /api/budget/allocations/:id/usage/export`. O JSON com `schemaVersion: 1` usa a mesma consulta, com as permissões da filial, os valores exatos em texto e o indicador de truncamento. O arquivo reflete a execução vigente no momento do download.

A conferência filtra as revisões por `status` (`RESERVED`, `COMMITTED` ou `RELEASED`) antes da paginação. O parâmetro `limit` aceita de 1 a 100 revisões. Use `nextCursor` como `cursor` para avançar por UUID da compra e revisão decrescente dentro da compra. O painel baixa a página exibida com os mesmos filtros e os totais de toda a dotação.

Os filtros `purchaseId` e `sourceStatus` selecionam o UUID da compra e a situação de seu vínculo com a dotação (`MATCHED`, `DIVERGENT` ou `NOT_APPLICABLE`). Com qualquer um deles, `filteredCount` conta as revisões do recorte antes do cursor. Os valores acumulados continuam abrangendo toda a dotação.

`minAmountMinor` e `maxAmountMinor` filtram o valor original alocado à revisão, inclusive nos limites. Informe inteiros não negativos em texto de até 30 dígitos, em unidades monetárias mínimas. No painel e na exportação, os filtros podem ser combinados com situação, compra e vínculo de origem. A contagem e o resumo do recorte são apurados antes da paginação.

Use `filteredSummary=1` para resumir as alocações do recorte por situação, com quantidade de revisões, valor alocado e quantidade de vínculos divergentes. As contagens e os valores são textos decimais exatos. O painel e a exportação aplicam os filtros antes da paginação e preservam os totais de toda a dotação.

## Dossiê da alocação por revisão da compra

Em **Conferir uso**, cada revisão permite abrir o histórico de reserva, compromisso e liberação. O histórico mostra os autores e as datas registrados e a ação de compra que motivou a liberação. A API consulta a revisão em `GET /api/budget/allocations/:id/usage/purchases/:purchaseId/revisions/:revision`, inclusive quando ela estiver além das primeiras 100 linhas do painel. Use `/export` ao final do caminho para baixar o dossiê em JSON com `schemaVersion: 1`.

O dossiê exige uma dotação aprovada da mesma empresa e filial e mantém os perfis da conferência de uso. A resposta inclui os mesmos valores financeiros e a mesma conferência do vínculo da linha correspondente. `sourceMatches` é `null` nas revisões liberadas, cuja origem atual deixou de participar da conferência. As etapas ainda não registradas têm autor e data nulos.

## Partidas das notas vinculadas à dotação

A consulta `GET /api/budget/allocations/:id/invoice-ledger` considera as notas vigentes de compras comprometidas cujo vínculo com a dotação confere. O lançamento original precisa pertencer à compra, à nota e à moeda, estar vigente e ter as partidas balanceadas e o crédito líquido de contas a pagar igual ao valor da nota. Uma alocação com vínculo divergente fica na contagem de compras a conferir.

O painel e o JSON resumem notas com totais conferidos, faltantes ou divergentes. As partidas das notas conferidas são somadas por conta e pela competência do lançamento, que pode diferir da competência da dotação. O detalhe inclui até 100 notas com pendência. Os valores em unidades monetárias mínimas são textos decimais exatos. O parâmetro `download=1` baixa o mesmo relatório.

Use `minInvoiceMinor` e `maxInvoiceMinor` para limitar as pendências pelo valor total da nota na moeda da dotação. Cada limite é inclusivo, opcional e aceita um inteiro não negativo de até 30 dígitos em unidades monetárias mínimas. Os limites podem ser combinados com a situação, são aplicados antes da paginação e determinam `filteredCount`. O resumo, os saldos e as despesas conferidas abrangem a dotação inteira.

Quando a compra conserva as partidas de origem, a conferência compara a posição, a conta, o débito e o crédito de cada partida com o razão. Uma diferença exclui o lançamento dos saldos conferidos, mesmo que os totais fechem. `lineVerification` resume a comparação, incluindo os registros históricos sem partidas de origem, que conservam a conferência pelos totais; `lineStatus` identifica o resultado nas exceções.

A fila de pendências aceita `exceptionStatus=MISSING|MISMATCH`, `limit` de 1 a 100 e o `nextCursor` da página anterior como `cursor`. `filteredCount` abrange todas as notas com pendência no filtro. A paginação mantém o resumo geral e os saldos das notas conferidas. O painel e o JSON consultam a mesma página.

Com `expenseDetails=1`, `expenseEvidence` reúne as partidas com origem conferida em contas classificadas como despesa no plano atual da empresa. A tabela mostra débito, crédito, despesa líquida e quantidade de notas por conta e competência do razão. `unavailableSourceCount` conta as notas com totais conferidos cujas partidas de origem estão indisponíveis. A seção considera a dotação inteira, inclusive ao filtrar ou paginar as pendências.
