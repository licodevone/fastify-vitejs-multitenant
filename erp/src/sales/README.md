# Venda de mercadoria B2B

A venda registra pedido, aprovação, reserva por posição, expedição, faturamento comercial interno, recebimento manual, devolução e reembolso. As quantidades são inteiras. O valor é inteiro em unidades mínimas da moeda do pedido. A fatura tem referência à expedição e a devolução referencia a fatura.

`applySalesAction(order, action, payload, actor)` retorna o próximo agregado com os registros, eventos contábeis e efeitos de estoque. O chamador deve resolver o ator, consultar a disponibilidade real das posições e confirmar os novos efeitos de estoque junto com a gravação do pedido na mesma transação. Na reserva, informe `availableQuantity` a partir da posição bloqueada. Um efeito `RESERVE` aumenta o reservado, `RELEASE_RESERVED` baixa o reservado, `SHIP_RESERVED` baixa o físico e o reservado, e `RETURN` repõe físico. A disponibilidade é saldo físico menos reservas. Autorização por empresa e filial também se aplica à posição.

O responsável de estoque pode liberar a parte de uma reserva que ainda não foi expedida. O gestor de vendas pode cancelar um pedido sem expedições, liberando suas reservas. O diário contabiliza receita, contas a receber, entrada de recursos, devolução e reembolso. O escopo ainda depende de custeio e CMV, períodos contábeis, autorização fiscal, integração bancária e tratamento de peças devolvidas que precisam de inspeção. O faturamento é um documento comercial registrado por referência. A emissão fiscal e o recebimento ou reembolso via banco têm integrações próprias.

Execute `node --test src/sales/index.test.mjs` na raiz do ERP.

`GET /api/sales/:id/timeline/export` baixa o histórico do pedido em JSON versionado. O arquivo contém `schemaVersion: 1`, `orderId`, a situação atual e os eventos na ordem de registro, com autoria, perfil, data e referência operacional quando registrada. O download usa o mesmo acesso por empresa e filial do detalhe da venda.

O controle concilia um recebimento ou reembolso registrado pelo endpoint `POST /api/sales/:id/actions/reconcile`, com `receiptId` ou `refundId`, `statementEntryId` e `reason`. A linha do extrato deve estar livre na mesma filial e ter a moeda e o valor integral do documento. Recebimentos exigem crédito e reembolsos exigem débito. A conciliação acrescenta uma trilha à venda e preserva o lançamento contábil original.

Use `POST /api/sales/:id/actions/unreconcile` com `receiptId` ou `refundId`, `statementEntryId`, `version` e `reason` para desfazer um vínculo. Leia `version` da conciliação atual ou envie `1` para vínculos anteriores ao versionamento. O sistema valida a versão para proteger vínculos refeitos, preserva a evidência em `reconciliationHistory` e libera a linha do extrato para nova conciliação.

`GET /api/sales/returns-review` consulta devoluções aprovadas no fluxo de vendas por data local, moeda e filial. Os totais de crédito e reembolsos usam unidades monetárias mínimas e cobrem todo o recorte consultado. A data filtra a devolução. Os reembolsos vinculados e suas conciliações refletem o estado atual, inclusive quando registrados posteriormente. O crédito registrado mede a devolução comercial. Um reembolso entra como conciliado somente quando o vínculo do pedido corresponde ao débito do extrato. A consulta também apresenta o lote e a referência de conferência física quando registrados.

O crédito residual é o saldo da devolução após todos os reembolsos registrados. O valor elegível por devolução usa o menor valor entre esse saldo e o limite de reembolso disponível na fatura. O limite da fatura é compartilhado entre suas devoluções. Quando falta a evidência do limite, o indicador de elegibilidade fica indisponível. O resumo por moeda conta devoluções sem reembolso, com reembolso parcial e com reembolso integral em todo o recorte. O resumo por pedido inclui os pedidos representados na página e considera todas as suas devoluções no recorte.

O filtro `exception=REFUND_DUE` seleciona devoluções com valor elegível para reembolso. O filtro `exception=RECONCILIATION_PENDING` seleciona devoluções com reembolso registrado e ainda sem conciliação confirmada, inclusive quando a referência ao extrato não confere. Uma devolução pode atender aos dois critérios. A consulta e o download em JSON indicam o filtro aplicado e calculam os totais no recorte filtrado antes do limite da página.

`orderId` filtra pelo UUID completo de um pedido da filial. Os totais de devoluções, créditos e reembolsos incluem todas as devoluções do pedido que atendem aos filtros, inclusive as que ficam além do limite da tabela.

A consulta e a exportação aceitam `cursor`. Envie o `nextCursor` devolvido quando houver outra página, preservando os filtros e as datas efetivas `from` e `to` do relatório. A ordem é do horário mais recente para o mais antigo, com desempate crescente pelo UUID do pedido e pelo ID da devolução. O cursor preserva a precisão do horário até microssegundos. O resumo por moeda cobre todo o recorte, e o resumo de cada pedido da página inclui todas as suas devoluções nesse recorte.

`GET /api/sales/returns-review/export` baixa a conferência em JSON versionado, com o mesmo escopo e permissões e os mesmos filtros `from`, `to`, `currency`, `exception`, `orderId` e `limit`. O arquivo consulta os dados no momento do download e preserva os valores exatos, os resumos do recorte e o indicador de truncamento.

`GET /api/sales/:id/returns-review/invoices/:invoiceId` consulta o dossiê de devoluções e reembolsos da fatura de um pedido da filial. A consulta e o download em `/export` retornam JSON versionado com o saldo da fatura, a conciliação atual de cada reembolso e o histórico de seus vínculos. O valor total elegível no dossiê aplica o limite atual da fatura uma única vez ao crédito residual consolidado. Os totais monetários são strings decimais em unidades mínimas da moeda.

O dossiê considera todo o histórico da fatura. Use `limit` de 1 a 100 e o `nextCursor` da resposta para consultar outras páginas. O filtro opcional `exception` aceita `REFUND_DUE` ou `RECONCILIATION_PENDING`. O cursor é específico do pedido, da fatura e da pendência filtrada. Os campos `summary` e `refundSummaryByStatus` cobrem o recorte inteiro antes da paginação. Os campos `invoiceSummary` e `invoiceRefundSummaryByStatus` cobrem todas as devoluções da fatura. As duas distribuições apresentam contagem e valor dos reembolsos pendentes, conciliados e com vínculo bancário sem confirmação, inclusive as situações com zero.

Cada volume de uma expedição registra referência única na expedição, tipo, autoria, justificativa e itens. O estoque registra os volumes pela quantidade expedida de cada SKU e lote, incluindo o saldo expedido sem lote. A consulta informa o saldo da expedição ainda sem embalagem registrada. A embalagem preserva o registro físico original da expedição e serve como evidência interna, incluindo após devoluções. A rotina não gera movimentação de estoque nem altera documentos fiscais.

`GET /api/sales/:saleId/shipments/:shipmentId/packages/export` baixa o registro em JSON versionado. O arquivo inclui os identificadores da venda e da expedição, os volumes mais recentes, o indicador de truncamento e o saldo por SKU e lote considerando todos os volumes. O download usa as mesmas permissões e o mesmo escopo por empresa, filial e expedição da consulta.

### Conferência antes da expedição

O perfil de armazém registra uma conferência por identificador proposto de expedição, com referência, justificativa e quantidades por reserva, SKU e posição. O lote vem da reserva existente. A conferência é validada contra o saldo ainda reservado e preserva as unidades declaradas para conferência física.

A expedição com o mesmo identificador exige correspondência exata dos itens conferidos, incluindo a identificação de lote. Ao expedir, o pedido preserva o vínculo com a conferência. Cancelar uma conferência antes do despacho permite registrar outra referência para o mesmo identificador. Nesse caso, a expedição exige nova conferência. Identificadores sem histórico de conferência mantêm o comportamento anterior. A conferência é um registro de verificação e não movimenta estoque por si só.

`GET /api/sales/:saleId/dispatch-packing/export` baixa o registro de conferências em JSON versionado. O arquivo inclui o identificador da venda, as 100 conferências mais recentes com seus itens, situações e histórico de cancelamento, e a indicação de truncamento. O download usa as permissões e o escopo por empresa, filial e venda da consulta.
