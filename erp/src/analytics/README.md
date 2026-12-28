# Indicadores operacionais por filial

`getOperationalAnalytics(db, actor)` retorna a posição atual da filial para os perfis de controle e gestão contábil. Empresa e filial vêm da sessão. Uma única consulta PostgreSQL lê os módulos e calcula os totais sob a mesma visão dos dados. `updatedAt` registra o início dessa consulta em UTC quando serializado na API.

| Área | Indicadores do piloto |
| --- | --- |
| Compras | Pedidos por status, valor dos pedidos ativos, saldo de notas abertas, valor de notas bloqueadas e pagamentos com conciliação registrada e vigente no ERP. |
| Vendas | Pedidos por status, valor dos pedidos ativos, saldo de faturas a receber, saldo de reembolso e recebimentos brutos registrados. |
| Produção | Ordens por status e quantidades solicitadas e concluídas por SKU. Ordens canceladas entram na contagem de status e ficam fora da quantidade solicitada. |
| Qualidade | Inspeções por resultado, tratativas por etapa e unidades inspecionadas ou com defeito. |
| Manutenção | Ordens por status, ativos cadastrados e indisponibilidades em andamento. |

Valores de compras e vendas ficam separados por moeda. Todos os valores monetários são strings de inteiros em unidades monetárias mínimas. Rascunhos entram no valor de pedidos e pedidos cancelados ficam fora. O valor de pedido é distinto de faturamento, e recebimentos brutos de vendas permanecem antes dos reembolsos. Quantidades agregadas também usam strings de inteiros, para preservar precisão abaixo e acima do limite do JavaScript.

Ausência de movimentos aparece como contadores zerados, objetos de status vazios ou listas vazias. O catálogo `definitions` retorna o significado das métricas junto dos dados. Os resultados conferem estados operacionais persistidos. Conciliação bancária externa, relatórios contábeis oficiais, consolidação entre empresas e desempenho em escala corporativa exigem verificação própria.

## Série histórica mensal

`getHistoricalAnalytics(db, actor, { from, to })` consulta até 24 meses inclusivos informados como `AAAA-MM`. A consulta usa os mesmos perfis e escopo do painel atual, uma única visão dos dados e limites mensais no fuso da filial. A competência atual tem `complete: false`. A API rejeita competências futuras.

`GET /api/analytics/operations/history/export` usa os mesmos filtros e permissões e baixa o JSON `historico-indicadores-operacionais.json`. O pacote contém `schemaVersion: 1` e `history` com a série consultada, incluindo o indicador de competência parcial. Moedas, quantidades e valores conservam as representações da consulta.

| Medida | Origem e data |
| --- | --- |
| Produção por SKU | Quantidade declarada em apontamentos de produção na data do apontamento. |
| Inspeções e unidades avaliadas ou defeituosas | Inspeção registrada pela qualidade na data da execução. |
| Ordens de manutenção solicitadas | Data da solicitação registrada na ordem. |
| Pagamentos de compras, recebimentos e reembolsos de vendas | Valores brutos lançados na conta `BANK` para cada tipo de evento no razão, separados por moeda e data do lançamento. |

A série usa contagens e valores inteiros exatos em strings. Um mês com `hasEvents: false` indica ausência de eventos incluídos no sistema. Uma lista vazia por moeda ou SKU tem o mesmo significado para aquela dimensão. Reembolsos aparecem em medida própria. Estornos, posições bancárias e saldos por competência demandam consultas próprias.

Com `compare=1`, a consulta e o JSON incluem `comparison` com a variação entre os dois meses completos mais recentes do intervalo. Cada medida é o valor do mês mais recente menos o anterior. As quantidades produzidas permanecem separadas por SKU e os movimentos de caixa por moeda. Valores ausentes em um dos meses entram como zero. Se a seleção tiver menos de duas competências completas, `comparison` é nulo.

Para escolher as bases da comparação, informe `baselineMonth` e `targetMonth` juntos. Devem ser meses completos no fuso da filial, dentro do intervalo e em ordem crescente. Os meses podem ser não consecutivos. O painel e o JSON apresentam a mesma seleção.

`productSku` restringe produção e qualidade ao código exato do produto. `cashCurrency` restringe os movimentos de caixa à moeda selecionada. Os filtros preservam o calendário da consulta e os indicadores de manutenção da filial e são aplicados também à comparação e ao JSON.

Use `cashSummary=1` para totalizar os movimentos de caixa do intervalo por moeda. O campo `netMinor` subtrai as compras pagas e os reembolsos das vendas recebidas, com as mesmas origens da série. O líquido aparece por mês e na variação entre competências selecionadas. O total cobre também os meses parciais do recorte e preserva o filtro de moeda. Os valores são inteiros decimais em unidades monetárias mínimas.

Use `qualitySummary=1` para totalizar inspeções, unidades inspecionadas e defeitos no intervalo. `defectRateBasisPoints`, por mês e no total, divide as unidades com defeito pelas inspecionadas e trunca em pontos-base inteiros. O total usa as quantidades acumuladas, incluindo meses parciais, e respeita `productSku`. A taxa fica nula sem inspeção de unidades. `defectRateChangeBasisPoints` compara as taxas de dois meses e fica nulo se faltar uma das taxas. O painel mostra a taxa em porcentagem e a variação em pontos percentuais.
