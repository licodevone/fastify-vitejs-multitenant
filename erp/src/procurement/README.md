# Acompanhamento de entregas de fornecedores

`GET /api/procurement/supplier-delivery/export` baixa uma página do desempenho das entregas no intervalo inclusivo de aprovações `from` a `to`, com o filtro opcional `supplierId`. A consulta e o download ordenam por instante de aprovação e UUID do pedido. Envie `nextCursor` como `cursor` com os mesmos filtros para avançar, com `limit` de 1 a 100 e padrão 100. O painel usa o recorte da página exibida. O JSON inclui `schemaVersion: 1`, os filtros aplicados e as quantidades exatas por SKU. O relatório considera a situação dos recebimentos no momento do download.

No relatório de desempenho, `dueFrom` e `dueTo` filtram a data prevista de entrega com limites inclusivos e independentes. `targetStatus=WITH_TARGET` seleciona pedidos com data prevista, e `targetStatus=NO_TARGET` seleciona pedidos sem data e requer que os limites estejam ausentes. Esses filtros se aplicam antes do cursor e incluem pedidos concluídos. A consulta e o JSON informam `total` como texto decimal para todo o recorte quando algum desses filtros é usado.

Os parâmetros `lastReceiptFrom` e `lastReceiptTo` recortam o relatório pela data local do último recebimento vigente do pedido, com limites inclusivos e independentes. A seleção inclui pedidos parcialmente recebidos ou concluídos e exclui pedidos sem recebimento vigente datado. Recebimentos estornados ficam fora do cálculo. A data vem em `lastReceiptOn`, e `total` conta todo o recorte antes do cursor no painel e no JSON.

No desempenho de entregas, `receiptReversal=WITH_REVERSAL` seleciona pedidos com recebimento estornado, inclusive pedidos concluídos. Use `WITHOUT_REVERSAL` para selecionar pedidos sem estorno. Com esse filtro, o painel e o JSON exibem `reversedReceiptCount` por pedido e o total do recorte antes da paginação. A quantidade recebida e os tempos de atendimento usam os recebimentos vigentes.

`GET /api/procurement/supplier-delivery/worklist` acompanha pedidos aprovados ou recebidos parcialmente da filial. O prazo do pedido é comparado à data local da filial. A fila distingue prazo vencido, vencimento no dia, prazo futuro e ausência de prazo informado. Os pedidos aparecem por data de entrega, com os pedidos sem prazo ao final.

A fila aceita filtros combináveis por `supplierId`, `status`, UUID do pedido (`orderId`) e SKU exato ainda pendente (`sku`) antes do `limit` de 1 a 100 pedidos. A busca por SKU preserva todos os itens pendentes de cada pedido encontrado. A quantidade pendente desconta os recebimentos em situação `RECORDED`. Estornos são preservados no histórico da compra e não reduzem o saldo pendente. O resultado usa os mesmos perfis de leitura e escopo territorial do relatório de entregas.

`GET /api/procurement/supplier-delivery/worklist/export` baixa a fila vigente em JSON com `schemaVersion: 1` e os filtros efetivos em `filters`. O painel usa os filtros da última consulta. O arquivo preserva a ordenação, as quantidades exatas e o indicador de truncamento e reflete as pendências no momento do download.

A fila e a exportação aceitam `receiptProgress=AWAITING_FIRST_RECEIPT|PARTIALLY_RECEIVED`. O filtro usa a existência de recebimentos vigentes em todo o pedido e é aplicado antes da paginação e dos totais do recorte. Um pedido com todos os recebimentos estornados segue aguardando recebimento vigente. Cada linha inclui a contagem exata de recebimentos vigentes e estornados e a data do último vigente, quando houver. O painel oferece o download da conferência de recebimentos de cada compra.

A consulta e o JSON mostram `summary` com as contagens exatas de pedidos e de linhas pendentes por situação, considerando todo o recorte filtrado antes do cursor e do limite da página. Ao filtrar por SKU, entram no resumo todas as linhas pendentes dos pedidos encontrados.

Use `receiptReversal=WITH_REVERSAL` para selecionar pedidos com pelo menos um recebimento estornado ou `WITHOUT_REVERSAL` para selecionar os demais. A classificação considera todo o histórico do pedido, inclusive quando também houver recebimento vigente. A fila e o JSON combinam esse recorte com os outros filtros antes dos totais e da paginação.

Use `receiptActivity=1` para mostrar a data local do último recebimento vigente e os dias corridos desde essa data. Para pedidos sem recebimento vigente, a contagem começa na última aprovação. Recebimentos vigentes sem data ou aprovação sem data deixam a contagem indeterminada. `minReceiptIdleDays` aceita inteiros a partir de zero, ativa estes detalhes e seleciona somente idades conhecidas que atingiram o mínimo antes dos totais e da paginação.

O campo `daysOverdue` conta os dias corridos de atraso na data local da filial. É zero para prazos de hoje ou futuros e `null` para pedidos sem prazo. Os limites opcionais `minOverdueDays` e `maxOverdueDays` aceitam inteiros positivos em ordem crescente. Qualquer limite seleciona somente pedidos vencidos, incluindo os dias informados. Com `sku`, o objeto `skuSummary` mostra as quantidades pendente e em atraso desse produto no recorte integral, em texto exato, no painel e no JSON.

Com um `sku` exato, use `minPendingQuantity` e `maxPendingQuantity` para buscar pedidos pela quantidade ainda pendente daquele SKU em cada pedido. Os limites são inclusivos, em texto inteiro não negativo, com até 30 dígitos. O filtro considera apenas recebimentos vigentes e se aplica antes dos totais e da paginação. Cada pedido mantém o detalhe de todos os itens pendentes. O download preserva o intervalo e os totais do recorte.

`dueFrom` e `dueTo` filtram pela data de entrega prevista, com limites inclusivos em `AAAA-MM-DD`. Qualquer limite exclui pedidos sem prazo. A fila e o download aplicam o recorte antes dos totais e da paginação.

Quando há mais pedidos, `nextCursor` identifica o último pedido da página pela data prevista e UUID. Envie esse valor em `cursor` junto aos mesmos filtros para seguir a fila. Pedidos sem prazo permanecem no fim. O painel mantém o recorte ao navegar e baixar uma página e permite filtrar pelo UUID do fornecedor.

`GET /api/purchases/:id/receipt-review` apresenta a quantidade pedida, recebida vigente, estornada e pendente de cada SKU. O cálculo usa os recebimentos do próprio pedido e mantém as quantidades em texto para preservar a precisão dos totais. O histórico inclui as linhas, o estado e as datas disponíveis de cada recebimento. A consulta usa o acesso e o recorte por empresa e filial do detalhe da compra.

O campo `invoiceReview` separa notas vigentes (`OPEN`, `PARTIALLY_PAID`, `PAID`), bloqueadas e estornadas. O recorte por SKU apresenta as quantidades de cada grupo e as diferenças entre o pedido, os recebimentos vigentes e o faturamento vigente. As diferenças mantêm o sinal da subtração. O histórico das notas preserva as linhas e as datas disponíveis de registro e estorno.

`GET /api/purchases/:id/receipt-review/export` baixa a conferência vigente da compra em JSON. O arquivo inclui `schemaVersion: 1` e `purchaseId` junto dos dados da consulta, com as mesmas permissões e o mesmo recorte por empresa e filial.

O painel e as duas rotas aceitam `from` e `to` no formato `AAAA-MM-DD` para recortar o histórico de recebimentos e notas pela data de registro (`occurredAt`) em UTC. Os limites são inclusivos e podem ser usados separadamente, combinados com SKU, situação e identificador. Documentos históricos sem data de registro ficam fora do recorte quando há filtro por data. Os totais de cada SKU continuam refletindo toda a compra e as datas selecionadas seguem no JSON.

`reversedFrom` e `reversedTo` delimitam as datas de estorno dos recebimentos e das notas, também de forma inclusiva em UTC. Podem ser combinados com as datas de registro. Documentos sem evidência da data de estorno ficam fora do histórico filtrado, e os totais por SKU continuam cobrindo toda a compra.

`releasedFrom` e `releasedTo` selecionam as notas pelo dia em UTC em que a Controladoria registrou a liberação manual. Os limites são inclusivos e combináveis com os demais filtros do histórico da nota. Somente notas com data de liberação registrada entram no recorte, inclusive as que foram estornadas depois. O painel e o JSON conservam os recebimentos e os totais integrais dos SKUs selecionados.

Use `sku` com o código exato do item para recortar as quantidades, os recebimentos e as notas. Documentos com várias linhas exibem somente as linhas do SKU consultado e entram uma única vez nas contagens do recorte. O painel e o JSON aplicam o mesmo filtro.

O filtro `invoiceStatus` reduz o histórico de notas a vigentes (`ACTIVE`), bloqueadas (`BLOCKED`) ou estornadas (`REVERSED`). É combinável com `sku` e vale para a consulta e o download. A comparação de quantidades, as contagens por situação e os recebimentos continuam considerando todas as situações do SKU consultado.

Use `invoiceIssue=PRICE|QUANTITY|NONE` para localizar notas com divergência de preço, divergência de quantidade ou sem divergência registrada na entrada. Com `sku`, a seleção verifica somente as divergências associadas ao item consultado. A nota selecionada preserva todos os detalhes do recorte, inclusive as decisões posteriores. O painel e o JSON aplicam a seleção ao histórico de notas e mantêm os recebimentos e os totais do SKU.

Use `receiptId` e `invoiceId` para localizar documentos pelos identificadores exatos e `receiptStatus` para consultar recebimentos registrados (`RECORDED`) ou estornados (`REVERSED`). Esses filtros são combináveis e afetam apenas o histórico do documento correspondente. Os totais, as contagens e os saldos continuam cobrindo todas as situações do SKU. O download usa o mesmo recorte da consulta.

As linhas de recebimentos e notas exibem os valores unitário e total registrados como texto em unidades monetárias mínimas. O histórico da nota reúne as divergências registradas e as aceitas na liberação, com os valores esperados e informados. A conferência inclui as justificativas de liberação e estorno quando registradas. O filtro por SKU limita as linhas e as divergências exibidas e mantém as justificativas do documento.

Com `amounts=1`, a consulta e o JSON incluem `amountReview` por SKU, com valores exatos de recebimentos vigentes e estornados e de notas vigentes, bloqueadas e estornadas. Cada grupo fornece o subtotal conhecido em `knownMinor` e o número de linhas sem valor disponível em `missingLines`. A diferença entre recebimentos e notas vigentes é nula se faltar valor em alguma dessas linhas. O painel mostra os subtotais do histórico inteiro dos SKUs selecionados, independentemente dos filtros de documentos.

Com `invoiceDependency=1`, cada recebimento do recorte mostra a dependência de notas para estorno. O painel e o JSON identificam recebimentos já estornados, sem dependência de nota ou com quantidade insuficiente para manter o faturado vigente. Cada item que impede o estorno informa o saldo restante, a quantidade faturada e a falta. A análise considera todos os SKUs do recebimento, mesmo quando a consulta exibe apenas um deles. O comando de estorno reconfirma essa dependência e aplica as demais verificações de estoque, retenção de qualidade e contabilidade.

O filtro `dependencyStatus` aceita `DEPENDENT_INVOICES`, `NO_INVOICE_DEPENDENCY`, `ALREADY_REVERSED` ou `ALL`. O painel e o JSON exibem `dependencyCounts` após os demais filtros de recebimentos e antes do filtro de dependência. Os totais por SKU e o histórico de notas seguem os critérios próprios da conferência.

`GET /api/purchases/:id/timeline/export` baixa o histórico de decisões e operações da compra. O JSON inclui `schemaVersion: 1`, `purchaseId`, a situação atual e os eventos na ordem de registro. A trilha preserva autoria, perfil, data, vínculos operacionais e justificativas quando registradas. A exportação usa o mesmo acesso por empresa e filial do detalhe da compra.

As novas aprovações e rejeições registram em `reviewedPurchase` a revisão, o fornecedor, a moeda e o total em unidades monetárias mínimas que o aprovador avaliou. O histórico do painel e o JSON preservam esses valores mesmo após uma alteração do pedido. A informação fica disponível a partir da decisão que registrou esses dados.

`GET /api/purchases/:id/payments/export?paymentId=...` baixa o dossiê de um pagamento da compra. O JSON preserva os dados disponíveis no pagamento, a nota vinculada, o registro de autoria, a conciliação vigente, o histórico de desconciliações e os lançamentos de pagamento e estorno. O download usa o mesmo escopo da consulta da compra.

`GET /api/purchases/:id/invoices/export?invoiceId=...` baixa o dossiê de uma nota no histórico da conferência. O arquivo reúne a nota, suas divergências e decisões, os pagamentos vinculados, os eventos de ambos e os lançamentos de contabilização e estorno associados. O acesso segue as permissões da compra e seu escopo de empresa e filial.

Na conferência de recebimentos, abra **Conferir pagamentos da nota** ou use `GET /api/purchases/:id/invoices/payment-coverage?invoiceId=...`. O recorte considera a nota inteira e separa pagamentos a conciliar, vinculados a lançamento de extrato, conciliados por referência e estornados. Os totais usam valores exatos em unidades monetárias mínimas. A soma dos pagamentos vigentes é comparada com o valor pago registrado e com a situação da nota. Notas bloqueadas e estornadas retornam saldo a pagar nulo. O dossiê apresenta a mesma conferência em `paymentCoverage`, com o mesmo escopo de empresa e filial.

Use `reversal=1` na conferência de pagamentos para consultar `reversalDependency`. O painel lista pagamentos vigentes que impedem o estorno da nota e sinaliza os pagamentos conciliados que exigem referência de contralançamento bancário. A consulta usa o mesmo critério de dependência do comando de estorno. `download=1` exporta a conferência e suas dependências em JSON.

`GET /api/purchases/:id/invoices/bank-coverage?invoiceId=...` compara os pagamentos com os lançamentos do extrato da filial. Use `status` (`MATCHED`, `UNMATCHED`, `DIVERGENT`, `REFERENCE_ONLY` ou `REVERSED`) e `issue` para restringir os pagamentos examinados. Com filtros, o relatório mostra o recorte em `filters` e a contagem e o valor exato em `selection`, preservando o resumo de toda a nota. O painel e o JSON com `download=1` aplicam a mesma seleção.

Use `paymentId` para buscar pelo identificador exato do pagamento. Os limites inclusivos `postedFrom` e `postedTo` em `AAAA-MM-DD` filtram pela data do lançamento encontrado no extrato, inclusive quando há divergência. Com qualquer limite de data, somente pagamentos com lançamento localizado entram no recorte. Os filtros são combináveis e o resumo geral continua abrangendo toda a nota.

Use `statementEntryId` para buscar pelo UUID exato do lançamento em qualquer lado da conciliação. A seleção considera o identificador registrado no pagamento e o vínculo registrado no extrato da filial, inclusive quando divergem ou quando a referência no pagamento aponta para um lançamento ausente. O painel distingue as duas referências e o filtro atua antes da contagem do recorte e da paginação.

Use `statementAccountCode` para selecionar pagamentos pelo código exato da conta do lançamento exibido. Quando existe um lançamento identificado no pagamento, a consulta usa sua conta. Quando essa referência está ausente no extrato, usa a conta do vínculo encontrado. O painel e o JSON mostram o código no recorte, e o resumo integral da nota permanece disponível.

`paymentFrom` e `paymentTo` delimitam a data UTC do registro do pagamento, em `AAAA-MM-DD`. Esse recorte inclui pagamentos sem linha de extrato e pode ser combinado com o intervalo bancário. O painel e o JSON exibem separadamente a data UTC do pagamento (`paymentOn`) e a data da linha do extrato. Registros sem data de pagamento identificável continuam na consulta geral e ficam fora do recorte por data de pagamento.

Os limites inclusivos `minAmountMinor` e `maxAmountMinor` aplicam-se ao valor registrado no pagamento, em unidades monetárias mínimas da nota, inclusive para pagamentos sem vínculo com o extrato ou com valores divergentes. Envie os limites em texto decimal de até 30 dígitos. Use `limit` entre 1 e 100 para paginar, com `nextCursor` na requisição seguinte como `cursor`. O painel e o JSON mantêm a contagem e o valor de todo o recorte ao navegar entre as páginas.

Use `issueBreakdown=1` para obter `issueSummary` com a contagem e o valor registrado dos pagamentos por causa de divergência. O resumo usa os demais filtros da consulta e abrange todo o recorte antes do filtro por causa e da paginação. Um pagamento pode contribuir para mais de uma causa. O painel e a exportação JSON mostram o mesmo detalhamento.

Para notas bloqueadas, **Conferir liberação da nota** usa `GET /api/purchases/:id/invoices/release-readiness?invoiceId=...`. A consulta reaplica a conferência de quantidade e de preço sobre os recebimentos e faturamentos vigentes da compra. A resposta preserva as divergências do registro original em `recordedIssues` e apresenta a conferência atual em `currentIssues`, com valores e quantidades exatos em texto. O status distingue saldo físico insuficiente, diferença de preço que exige justificativa e espera pela liberação da Controladoria. A ação de liberar reaplica as verificações no momento da decisão. Use `download=1` para baixar o mesmo JSON.

Com `detail=1`, uma nota bloqueada de pedido aprovado inclui por SKU o recebido vigente, o faturado vigente, o saldo disponível, a quantidade da nota e o que falta receber. O painel e o JSON usam a mesma base da conferência atual.

Com `releaseAction=1`, o painel e o download incluem `releaseAction.allowed` e o primeiro bloqueio para o perfil autenticado. A consulta considera o perfil, a situação do pedido e da nota e o saldo físico vigente. A liberação disponível exige justificativa. O comando reavalia as condições ao registrar a decisão.

A opção **Tipo de evento** filtra o histórico no painel e inclui o mesmo recorte no download. A API recebe o parâmetro opcional `action` com a ação exata, por exemplo `receive` para recebimentos ou `approve` para aprovações. O JSON inclui `filters.action` quando o filtro é aplicado e mantém a ordem de registro.

Use `from` e `to` em `AAAA-MM-DD` para delimitar as datas UTC dos eventos. Os limites são opcionais, inclusivos e combináveis com `action`. O painel exibe os horários em UTC, e o arquivo inclui os limites em `filters` e o fuso em `timeZone`. Eventos sem data válida permanecem disponíveis na consulta sem recorte de datas.
