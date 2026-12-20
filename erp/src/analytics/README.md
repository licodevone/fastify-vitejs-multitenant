# Indicadores operacionais por filial

`getOperationalAnalytics(db, actor)` retorna a posição atual da filial para os perfis de controle e gestão contábil. Empresa e filial vêm da sessão. Uma única consulta PostgreSQL lê os módulos e calcula os totais sob a mesma visão dos dados. `updatedAt` registra o início dessa consulta em UTC quando serializado na API. O relatório não calcula séries históricas.

| Área | Indicadores do piloto |
| --- | --- |
| Compras | Pedidos por status, valor dos pedidos ativos, saldo de notas abertas, valor de notas bloqueadas e pagamentos com conciliação registrada e vigente no ERP. |
| Vendas | Pedidos por status, valor dos pedidos ativos, saldo de faturas a receber, saldo de reembolso e recebimentos brutos registrados. |
| Produção | Ordens por status e quantidades solicitadas e concluídas por SKU. Ordens canceladas entram na contagem de status e ficam fora da quantidade solicitada. |
| Qualidade | Inspeções por resultado, tratativas por etapa e unidades inspecionadas ou com defeito. |
| Manutenção | Ordens por status, ativos cadastrados e indisponibilidades em andamento. |

Valores de compras e vendas ficam separados por moeda. Todos os valores monetários são strings de inteiros em unidades monetárias mínimas. Rascunhos entram no valor de pedidos e pedidos cancelados ficam fora. O valor de pedido é distinto de faturamento, e recebimentos brutos de vendas permanecem antes dos reembolsos. Quantidades agregadas também usam strings de inteiros, para preservar precisão abaixo e acima do limite do JavaScript.

Ausência de movimentos aparece como contadores zerados, objetos de status vazios ou listas vazias. O catálogo `definitions` retorna o significado das métricas junto dos dados. Os resultados conferem estados operacionais persistidos. Conciliação bancária externa, relatórios contábeis oficiais, consolidação entre empresas e desempenho em escala corporativa exigem verificação própria.
