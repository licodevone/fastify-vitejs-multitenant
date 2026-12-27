# Saldo físico de abertura

O almoxarifado informa referência, data de corte e até 100 SKUs com quantidades inteiras positivas. A prévia sinaliza referências repetidas, linhas problemáticas, produtos inativos e posições já utilizadas. A prévia não escreve saldos nem cria posições. O lote guarda as linhas originais para conferência.

O controle, com identidade diferente de quem criou o lote, aplica ou rejeita com justificativa. Na aplicação, as posições são travadas na ordem dos SKUs e todas as linhas passam por nova verificação. Uma posição com saldo, reserva ou qualquer movimento anterior impede a aplicação do lote, inclusive se o saldo atual for zero. Cada movimento aponta para o lote de origem. A data de corte registra a referência da migração. O instante do movimento é o da aplicação.

O piloto carrega quantidades na posição de estoque da filial. Valoração, contabilidade, lotes, séries, saldos de terceiros e migração de documentos de origem continuam fora deste recorte.

`GET /api/stock/opening-batches` aceita o filtro opcional `status` com os valores `DRAFT`, `APPLIED` e `REJECTED` e busca opcional `q` por trecho literal da referência, sem distinção entre maiúsculas e minúsculas. A situação e a busca são combinadas antes do limite de 100 registros da empresa e filial. A busca aceita até 100 caracteres após remover espaços das extremidades.

`GET /api/stock/opening-batches/export` baixa em JSON com `schemaVersion: 1` os últimos 100 lotes no mesmo recorte. O arquivo registra a busca e a situação em `filters` quando a busca é preenchida e preserva as permissões da consulta, data de corte, linhas, quantidades inteiras, situação, autoria e decisão.

## Conferência de lotes aplicados

A equipe de estoque pode registrar a conferência de um lote aplicado com referência da evidência física e justificativa. O registro compara as linhas esperadas com os movimentos do próprio lote por filial, origem e SKU. Cada linha deve ter um único movimento de carga, com a quantidade indicada e reserva igual a zero. A conferência distingue linhas ausentes, divergentes e inesperadas. Movimentos posteriores com outra origem ficam fora desse recorte.

A gerência contábil revisa a conferência de forma independente de quem criou, aplicou ou conferiu o lote. A aprovação exige evidência idêntica à registrada e ausência de diferenças. A rejeição preserva a evidência original e permite registrar uma nova conferência. Os valores por linha são retornados como strings de inteiros exatos e cada conferência preserva até 250 linhas, com a contagem total de diferenças.

`listOpeningStockReconciliations` apresenta até 100 conferências e prioriza pendências na fila da gerência contábil. A decisão registra evidência administrativa e preserva o saldo operacional.

`GET /api/stock/opening-reconciliations` aceita filtros combináveis por situação (`status=PENDING|APPROVED|REJECTED`), UUID exato do lote (`batchId`) e presença de divergências no confronto registrado (`differences=WITH_DIFFERENCES|WITHOUT_DIFFERENCES`). A fila filtra antes do limite de 100 registros e informa truncamento no recorte. A consulta e o download por lote continuam apresentando o histórico do lote.

Na fila gerencial, `cutoffFrom` e `cutoffTo` delimitam a data de corte de forma inclusiva. `limit` aceita de 1 a 100 conferências. Com `limit` ou `cursor`, a fila ordena por data de registro e UUID em ordem decrescente, informa `total` antes da paginação e retorna `nextCursor` para a próxima página. O painel usa 25 registros por página. O download gerencial preserva o intervalo, os demais filtros e o total do recorte.

`GET /api/stock/opening-coverage` mostra a situação da última conferência de cada lote aplicado, com datas de registro e revisão e contagem de divergências registradas. Os filtros `from` e `to` recortam a data de corte do lote de forma inclusiva. O filtro opcional `status` aceita `UNCHECKED`, `PENDING`, `APPROVED` e `REJECTED`. O resumo conta todos os lotes aplicados no período, incluindo os sem conferência, e permanece igual ao filtrar por situação ou navegar pelas páginas de 50 resultados. Cada página usa data de corte e UUID em ordem decrescente, e `cursor` recebe o valor de `nextCursor` com os filtros mantidos. O painel abre o histórico do lote, de onde é possível comparar a evidência registrada com os movimentos atuais. Use `download=1` para baixar o mesmo JSON da página.

O filtro `differences` em `/api/stock/opening-coverage` aceita `WITH_DIFFERENCES` e `WITHOUT_DIFFERENCES` e considera o que foi registrado na última conferência. Ambas as opções exigem que o lote já tenha sido conferido. `matchingCount` informa o total após os filtros e antes da paginação, em texto, no painel e no JSON.

`reviewedFrom` e `reviewedTo` filtram a data UTC da revisão da última conferência, com limites inclusivos e independentes. Os filtros podem ser combinados com o período de corte e com as demais opções. A página, `matchingCount` e o JSON consideram a seleção. O resumo preserva os totais do período de corte. Conferências sem revisão ficam fora do recorte por data de revisão.

A gerência contábil pode baixar o resumo da fila em `GET /api/stock/opening-reconciliations/export`. O JSON versionado mantém o filtro, a ordenação e o indicador de truncamento da consulta. Cada entrada inclui os identificadores da conferência e do lote, a data de corte, a situação, a contagem de divergências e as datas de registro e revisão.

O painel permite baixar a conferência de um lote aplicado em `GET /api/stock/opening-batches/:id/reconciliations/export`. O JSON com `schemaVersion: 1` e `batchId` usa as permissões, a ordenação e os limites da consulta por lote. Preserva as quantidades e os identificadores de movimento como texto, a contagem de diferenças e os sinais de truncamento das conferências e das linhas.

Na fila e no histórico do lote, **Comparar com movimentos atuais** consulta `GET /api/stock/opening-batches/:id/reconciliations/:reconciliationId/comparison`. Os perfis autorizados do lote consultam, em um retrato consistente, a referência, a data de corte e a contagem total de divergências registrada e atual. A comparação informa `MATCHED`, `CHANGED` ou `PARTIAL` quando as linhas disponíveis são iguais com truncamento. O detalhe por SKU mostra os dois lados das diferenças observadas em até 250 linhas de cada evidência. Uma linha ausente em um recorte truncado pode estar além do limite. Use `download=1` na mesma rota para baixar o JSON versionado. A aprovação revalida a mesma evidência completa no momento da decisão.

Novas conferências com mais de 250 linhas preservam um resumo criptográfico de todo o recorte. Nesses casos `completeComparison: true` indica que a comparação detecta mudanças também fora das linhas exibidas. Uma conferência antiga sem esse resumo mantém resultado `PARTIAL` quando as linhas disponíveis conferem e há truncamento.

**Inspecionar evidência atual por SKU** consulta `GET /api/stock/opening-batches/:id/current-evidence`. O painel e o JSON mostram todos os SKUs do lote aplicado e dos movimentos de abertura em páginas ordenadas pelo SKU. `sku` compara o código exato e `result` aceita `MATCHED`, `MISSING`, `MISMATCHED` e `UNEXPECTED`. Use `nextCursor` no parâmetro `cursor` para seguir no mesmo recorte e `limit` de 1 a 100, com padrão de 50. O resumo conserva os totais do lote e o número de linhas filtradas antes da paginação. `download=1` baixa o JSON da página. A inspeção consulta os movimentos de abertura vigentes e preserva a evidência registrada na conferência.

O painel usa `diagnostics=1` para apresentar os códigos `causes` por SKU e `causeCounts` para o lote inteiro. O parâmetro `cause` restringe as linhas e também inclui esse diagnóstico. Os códigos aceitos são `MISSING_MOVEMENT`, `UNEXPECTED_MOVEMENT`, `MULTIPLE_MOVEMENTS`, `QUANTITY_MISMATCH` e `RESERVATION_MISMATCH`. Um SKU pode contribuir para várias causas. A comparação de quantidade exige uma linha esperada e um movimento registrado, e a divergência de reserva indica soma diferente de zero.
