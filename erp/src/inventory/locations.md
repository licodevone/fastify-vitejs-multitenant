# Endereçamento físico da filial

A controladoria cadastra endereços identificados por código, nome e zona. O código é único na filial e aceita letras, números, ponto, hífen, barra e sublinhado. A equipe de estoque registra o endereço padrão de um SKU ativo da empresa e pode trocá-lo mediante justificativa. O mesmo SKU pode ter um endereço padrão distinto em outra filial.

O desenho guarda o endereço vigente e o histórico imutável de revisões, com data, responsável e justificativa. Uma nova atribuição entra em vigor ao ser registrada. O catálogo e o histórico servem à localização física de produtos. Os saldos permanecem por filial e SKU, de modo que esses registros não alteram quantidades, reservas ou movimentos. Operações de depósito, separação, transferência e contagem por endereço exigem controle de saldo por endereço.

Os métodos de gravação do módulo recebem um cliente PostgreSQL transacional. As leituras são limitadas aos primeiros 100 resultados e sinalizam recortes truncados. O histórico de um SKU começa pela atribuição mais recente.

`GET /api/stock/locations` aceita `code` e `zone` para filtrar o catálogo e os vínculos vigentes antes dos limites. O código é normalizado para maiúsculas. A zona exige correspondência exata após remover espaços externos. O filtro `sku` se aplica aos vínculos. A equipe de estoque pode usar o resultado do catálogo para escolher o endereço padrão. `GET /api/stock/locations/export` devolve o mesmo recorte com os filtros aplicados em JSON versionado.

A consulta `/api/stock/locations/coverage` lista posições da filial por SKU e usa a última revisão do endereço padrão. Aceita os filtros opcionais `sku`, `zone` e `status` (`ASSIGNED` ou `UNASSIGNED`) e um `limit` de 1 a 100. A zona tem até 80 caracteres e a consulta compara o texto exato após remover espaços externos, respeitando maiúsculas e minúsculas. Com zona informada, entram apenas posições cujo endereço vigente pertence à zona. O resumo conta as posições do recorte de SKU e zona antes do filtro de situação e do limite. Uma posição com saldo zero continua no recorte se atender aos filtros. `onHand` e `reserved` são quantidades exatas da posição da filial, retornadas como texto. O endereço continua sendo referência de armazenagem.

`GET /api/stock/locations/coverage/export` baixa `cobertura-enderecos-estoque.json` com `schemaVersion` igual a `1`, `positions`, `summary` e `truncated`. O download usa os filtros da consulta exibida no painel e resgata os dados vigentes da filial da sessão. As permissões, o limite de posições e o cálculo do resumo seguem a mesma consulta.

Quando há mais posições, a consulta e a exportação retornam `nextCursor`. A página seguinte usa esse valor como `afterSku`, com os mesmos filtros e limite. O resumo continua contando todo o recorte de SKU e zona, e o download corresponde à página exibida.

`GET /api/stock/locations/history/export?sku=…` baixa `historico-enderecos-estoque.json` com `schemaVersion: 1`, `filters.sku`, `assignments` e `truncated`. O histórico preserva endereço, área, autoria, data e justificativa das últimas 100 revisões do SKU na filial. O painel usa o SKU da última consulta concluída.

## Conferência de contagens ativas

`GET /api/stock/locations/count-review` compara a revisão de endereço padrão vigente na abertura de cada contagem ativa com a última revisão registrada. A comparação evidencia atribuição após a abertura, mudança de revisão mesmo após o retorno ao endereço original, endereço mantido e ausência de endereço padrão. Os retratos incluem código, zona, autoria e data da atribuição. A conferência usa apenas o histórico de endereçamento do SKU na filial. As quantidades físicas continuam registradas por SKU e filial.

Os filtros opcionais `sku`, `status` (`UNCHANGED`, `CHANGED`, `ASSIGNED_AFTER_OPENING` ou `UNASSIGNED`), `afterSku` e `limit` (1 a 100) controlam a lista. `openingLocationCode` e `currentLocationCode` filtram pelos códigos exatos dos respectivos endereços, normalizados para maiúsculas. `countResult` aceita `UNCOUNTED`, `MATCH`, `SHORTAGE` ou `SURPLUS`. O resumo por situação aplica SKU, códigos e resultado antes do filtro de situação do endereço e da paginação. Quando houver outra página, use `nextCursor` como `afterSku`. O sufixo `?download=1` baixa o mesmo resultado em JSON.

`expectedOnHand` preserva o saldo da filial na abertura. `countedQuantity` e `varianceQuantity` são textos exatos, com diferença negativa para falta e positiva para sobra. Ambos retornam `null` enquanto a quantidade estiver pendente. Os endereços são referências da conferência.
