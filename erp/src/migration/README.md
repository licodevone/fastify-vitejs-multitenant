# Importação de cadastros existentes

O piloto importa até 100 linhas de parceiros e produtos por lote JSON. O perfil de dados mestres é obrigatório, e a empresa é a do usuário autenticado. Identifique a empresa antes de importar e preserve o arquivo de origem para conciliação.

```json
{
  "partners": [
    { "name": "Fornecedor de teste", "taxId": "04.252.011/0001-10", "kind": "supplier" }
  ],
  "products": [
    { "sku": "FILTRO-001", "name": "Filtro industrial", "unit": "UN" }
  ]
}
```

- Consulte a prévia. Ela lista as ocorrências por coleção e posição da linha, começando em 1. A validação inclui o leiaute, o CNPJ, o SKU e as chaves repetidas no arquivo ou existentes na empresa. A prévia não grava dados.
- Corrija a origem e reenvie até que a prévia aceite o lote. A aplicação valida novamente e grava por meio dos mesmos caminhos do cadastro manual, com trilha de auditoria. Conflitos concorrentes abortam toda a importação. Chaves existentes nunca são sobrescritas.
- Compare o relatório de registros criados com as linhas de origem. A repetição da mesma operação segue a regra de idempotência da API. Um novo lote que contenha cadastros já importados é bloqueado pela chave cadastral.

## Conferência independente

Cada nova importação grava o identificador do lote, as contagens por coleção e a referência da primeira versão de cadastro produzida por cada linha. A trilha contém posição, coleção, SKU ou identificador interno do parceiro. Preserve o arquivo original no processo de migração e use a referência correspondente na decisão de conferência.

A controladoria pode aprovar ou rejeitar o lote da própria filial, com justificativa e referência de evidência. A aprovação verifica a correspondência de todas as referências com a trilha de inserção do cadastro. Revisões posteriores do cadastro não alteram a evidência de origem do lote. A decisão registra o resultado da conferência, e correções cadastrais seguem o fluxo de dados mestres.

O painel mostra quais linhas têm correspondência na trilha cadastral, o identificador do evento de origem e a data do evento. O detalhamento está disponível em `GET /api/catalog/imports/batches/:id?audit=true` e no dossiê com `GET /api/catalog/imports/batches/:id/export?audit=true`. A conferência usa a versão inicial e a autoria do lote em cada linha, sem incluir os dados do cadastro gravados nos eventos. O total de correspondências conta registros distintos.

`GET /api/catalog/imports/batches` aceita `status=PENDING`, `status=APPROVED` ou `status=REJECTED`. O parâmetro opcional `q` busca um trecho literal do identificador do lote ou da referência da evidência de revisão, sem distinção entre maiúsculas e minúsculas. Os filtros podem ser combinados e são aplicados antes do limite de 100 lotes da filial.

O parâmetro `composition` aceita `PARTNERS` para lotes somente de parceiros, `PRODUCTS` para lotes somente de produtos e `MIXED` para lotes com os dois cadastros. `importedFrom` e `importedTo` filtram a data da importação em UTC com limites inclusivos em `AAAA-MM-DD`. O painel e a exportação aplicam o mesmo recorte.

`reviewedFrom` e `reviewedTo` filtram a data da decisão de conferência em UTC com os mesmos limites inclusivos. Informe um ou os dois limites e combine com os demais filtros. O recorte por data de revisão inclui lotes aprovados ou rejeitados que possuam decisão no período. Lotes pendentes aparecem na consulta sem esse recorte.

Use `asOf=AAAA-MM-DD` para consultar a fila e o JSON com os lotes, pareceres e eventos de origem registrados até o fim do dia em UTC. Lotes que receberam parecer depois do corte aparecem pendentes, e a busca por referência considera somente pareceres disponíveis no corte. O mesmo limite vale para a cobertura, os diagnósticos e a paginação. No painel histórico, o link de cada lote identifica o download do dossiê atual.

`minPendingHours` seleciona lotes que aguardam parecer há pelo menos o número indicado de horas completas, de 0 a 87600. Em consultas históricas, a espera é medida até o último instante de `asOf` em UTC. O painel e o JSON aplicam esse filtro antes da contagem, dos diagnósticos de origem e da paginação.

`GET /api/catalog/imports/batches/export` baixa os metadados da fila em JSON versionado. O arquivo inclui identificadores, contagens, situação e datas, com indicação de truncamento. Os filtros da consulta são reaplicados. O campo `filters.searchApplied` indica se a busca foi usada sem divulgar o termo digitado, que pode conter uma referência de evidência.

A fila no painel, na API e no JSON aceita `limit` de 1 a 100 e `cursor` com o UUID retornado em `nextCursor`. A consulta avança pela data de importação e pelo UUID, e `filteredCount` informa o total do recorte antes de aplicar a página. A situação do lote é lida no momento da consulta e pode mudar após uma revisão.

`GET /api/catalog/imports/batches/:id/export` baixa o dossiê JSON com `schemaVersion: 1` e o detalhe do lote. O arquivo reúne as contagens, a autoria, as referências por linha e a decisão de conferência quando disponível. Os perfis de dados mestres e controladoria podem baixar lotes da própria filial.

**Comparar com cadastro atual** localiza na empresa os produtos e parceiros referenciados pelo lote da filial. Cada linha indica a versão importada, a versão e a atividade atuais e a situação da comparação (`UNCHANGED`, `REVISED` ou `MISSING`). O relatório preserva a ordem do lote e emite somente metadados cadastrais. A consulta em `GET /api/catalog/imports/batches/:id/comparison` também permite download JSON versionado com `download=1`. A decisão de conferência continua usando a trilha de inserção do cadastro.

O painel e o JSON podem combinar os filtros de situação (`status`), coleção (`collection=partners|products`) e atividade atual (`active=true|false`). Cadastros ausentes têm atividade desconhecida. Com filtros ou parâmetros de paginação, a resposta mantém `counts` para o lote inteiro e acrescenta `filteredCount` em texto e `nextCursor`. Use `limit` de 1 a 100 e passe `nextCursor` em `cursor` com os mesmos filtros para consultar a próxima página. A paginação usa a posição original da linha no lote.

**Ocorrências de corte** cruza a trilha de origem com o cadastro atual dos lotes da filial. `GET /api/catalog/imports/batches/:id/cutover` admite os filtros combináveis `collection=partners|products` e `issue=AUDIT_MISSING|RECORD_MISSING|RECORD_INACTIVE|RECORD_REVISED`. O resumo cobre todo o lote, e os filtros restringem as linhas do relatório. Cada linha pode ter mais de uma ocorrência. O relatório identifica a coleção, a linha, o cadastro, as versões, o evento de origem e os tipos de ocorrência. A opção `download=1` baixa o mesmo recorte em JSON com `schemaVersion: 1`.

Com `cutoffDate=AAAA-MM-DD`, a conferência usa o último evento de cada cadastro registrado até o fim da data em UTC. As ocorrências mostram `cutoffVersion` e `cutoffEventId`, e a situação do lote considera só decisões registradas até o corte. Se o lote tiver sido importado depois da data, a consulta retorna `409 MASTER_IMPORT_BATCH_AFTER_CUTOFF`. A conferência histórica usa os eventos disponíveis na trilha de auditoria do ERP.

`limit` aceita de 1 a 100 linhas com ocorrências. A resposta paginada inclui `filteredCount`, com o total do recorte em texto, e `nextCursor`, a posição da última linha no lote quando houver outra página. Use essa posição em `cursor` mantendo `collection`, `issue` e `cutoffDate`. O resumo integral do lote e a posição da página são preservados no download.

`entityId` localiza um UUID de parceiro ou SKU completo, sem distinção de maiúsculas e antes da paginação. Combine com `collection` para distinguir identificadores dos dois tipos. O painel solicita `detail=1` para incluir `changedFields` com os nomes dos campos que diferem entre o evento de origem e o evento da versão consultada. O valor é uma lista vazia quando os campos são iguais e `null` se algum dos eventos estiver ausente. Os valores cadastrais não saem na resposta ou no download.

O serviço de aplicação precisa ser chamado dentro da transação aberta pelo módulo consumidor. Configurações de parceiros de outros países, saldos de abertura, estoque em mãos, documentos históricos e outras entidades permanecem no roteiro de migração.

O filtro `changedField` seleciona ocorrências pelo campo alterado (atividade, tipo, nome, país fiscal, identificador fiscal ou unidade). Com esse filtro ou `fieldSummary=1`, o relatório inclui os nomes dos campos na página e conta, em `fieldSummary`, as linhas alteradas, sem alteração ou sem evidência suficiente, além da frequência de cada campo. Essas contagens respeitam os demais filtros, antes de aplicar o campo selecionado ou a paginação. A consulta e o download mostram somente os nomes dos campos.

## Comparar duas datas de corte

`GET /api/catalog/imports/batches/:id/cutover-comparison` compara as ocorrências do lote no fim de duas datas inclusivas em UTC, informadas em `from` e `to`. A consulta mostra a situação da revisão em cada data e as ocorrências adicionadas, resolvidas ou mantidas por cadastro. Uma linha pode aparecer em mais de uma contagem. `collection` restringe a coleção e `movement=added|resolved|persisting` filtra o detalhe, mantendo as contagens antes desse filtro e da paginação. Use `limit` de 1 a 100 e o valor de `nextCursor` como `cursor` para avançar. O painel e `download=1` usam a mesma consulta e mostram apenas metadados cadastrados.

## Cobertura da trilha de origem

No registro de importações, use `evidenceCoverage=1` para contar os registros distintos com evidência de inserção e os registros sem vínculo de origem por lote. `evidenceStatus=COMPLETE|PARTIAL|MISSING` ativa a conferência e filtra os lotes pela cobertura. O painel e a exportação mostram a distribuição em `evidenceSummary` antes desse filtro e da paginação, considerando os demais filtros da filial. A consulta traz contagens e metadados dos lotes.

O dossiê do lote aceita `originDiagnostics=1` na consulta e na exportação. A tabela e o JSON distinguem uma versão importada não inicial, uma inserção não localizada, um evento inicial que contém versão anterior e uma inserção de autoria divergente. O resumo conta linhas por causa. A consulta mostra os metadados das linhas e não inclui os valores nem os autores dos eventos que não correspondem à importação.

Na fila de lotes, `originIssueSummary=1` mostra as mesmas causas por lote em `originIssueCounts`. O filtro `originIssue` aceita `NON_INITIAL_VERSION`, `INSERTION_NOT_FOUND`, `INITIAL_EVENT_NOT_INSERTION` ou `AUTHOR_MISMATCH` e mantém lotes com pelo menos uma linha na causa selecionada. O painel e o JSON mostram o total de lotes e linhas por causa em `originIssueSummary`, antes desse filtro e da paginação, respeitando os outros filtros do recorte.

## Comparação de qualidade entre lotes

`GET /api/catalog/imports/batches/:id/quality-comparison` consulta dois lotes da mesma filial em uma data comum de corte UTC. Informe `otherBatchId` e `cutoffDate`. O resultado informa quantidades de cadastros, situação de revisão no corte, cobertura de auditoria e ocorrências por tipo. As diferenças usam o lote comparado menos o de referência. Taxas são arredondadas ao ponto-base mais próximo e usam como denominador os cadastros de cada lote. O resultado contém metadados agregados, sem linhas cadastrais. O painel suporta seleção dos lotes e `download=1` retorna a mesma comparação em JSON.

## Contagens declaradas do legado

`GET /api/catalog/imports/batches/:id/source-count` compara a quantidade do lote com as contagens declaradas na extração do legado. Informe `expectedPartners` e `expectedProducts`, inclusive zero para coleções vazias, e `cutoffDate` no formato AAAA-MM-DD. A data inclui o dia completo em UTC. A diferença de cada coleção usa a quantidade importada menos a declarada, e uma divergência em uma coleção não compensa a da outra. O diagnóstico mantém separados o resultado das contagens, a cobertura da trilha de origem, as ocorrências no corte e o parecer independente. A consulta do painel e o JSON em `download=1` incluem somente contagens e metadados. Use os totais da extração que corresponde ao lote consultado. A consulta compara declarações numéricas e preserva a decisão registrada do lote.

Para uma extração dividida em vários lotes, use `GET /api/catalog/imports/batches/source-count` com os mesmos campos e `batchIds` contendo de dois a dez UUIDs distintos separados por vírgula. Todos os lotes devem pertencer à empresa e à filial da sessão e ter sido importados até o corte. A contagem declarada de cada coleção é comparada com seus registros distintos. A resposta também mostra as linhas repetidas e as ocorrências por linha, além da cobertura e da revisão de cada lote na data de corte. O painel permite selecionar os lotes pela fila e baixar o resultado em JSON com `download=1`.

## Manifesto de origem por identificador

`POST /api/catalog/imports/batches/source-manifest` confere a composição de um a dez lotes da mesma filial em uma data de corte UTC. Informe `batchIds` como UUIDs separados por vírgula, `cutoffDate`, `partners` com objetos `{ taxCountry, taxId }` e `products` com SKUs. O manifesto admite até 1.000 chaves distintas no total. Use uma lista vazia quando a extração não contém uma coleção.

A conferência usa o identificador normalizado do parceiro na trilha inicial do lote e o SKU gravado na importação. O resultado distingue substituições que preservam a contagem, identificadores repetidos em lotes e casos inconclusivos por falta de evidência de origem do parceiro. Posições do manifesto se referem a cada lista enviada a partir de 1. Linhas dos lotes usam o UUID do lote e a posição na coleção. O painel e o JSON exportável mantêm essas posições, os totais e os resultados separados de trilha, revisão e ocorrências no corte. O serviço consulta os lotes em um único retrato e preserva os identificadores do manifesto apenas durante o processamento da consulta.

O perfil de dados mestres pode registrar a conferência com `POST /api/catalog/imports/batches/source-manifest/evidence`. Informe os campos do manifesto, `sourceReference` para identificar a extração e a chave de idempotência. O ERP consulta o corte e preserva um retrato imutável com metadados, totais, posições e verificações. O manifesto bruto fica fora do dossiê e do registro de idempotência.

O painel e `GET /api/catalog/imports/batches/source-manifest/evidence` listam as evidências da filial em páginas de até 50 itens, com `nextCursor`. O dossiê individual aceita `download=1`. A controladoria registra um único parecer independente pela rota `POST .../evidence/:id/review`, com `decision` e `reason`. A aprovação exige correspondência integral do manifesto, trilha completa, lotes aprovados e ausência de ocorrências no corte registrado. Uma nova extração ou data de corte gera outra evidência e mantém o histórico do parecer original.

Na fila, use `asOf=AAAA-MM-DD` para ver as evidências e os pareceres existentes até o fim desse dia em UTC. Essa data descreve o histórico do registro, enquanto `cutoffDate` é a data usada na conferência original do manifesto. O filtro opcional `status=PENDING|APPROVED|REJECTED` usa o parecer disponível nessa data. Com um desses filtros, `total` informa a quantidade do recorte antes da paginação. A fila e o dossiê individual aceitam `asOf` e `download=1`. O painel apresenta o recorte histórico para consulta, com as decisões disponíveis na visão atual.

`result=ALL|MATCHES|DIVERGENT|INCONCLUSIVE` exibe `manifestResult` e permite filtrar pelo resultado original da comparação, separadamente do parecer. Uma coleção inconclusiva torna o conjunto inconclusivo. Em sua ausência, qualquer divergência torna o resultado divergente. A fila e o JSON calculam `total` depois dos filtros e antes do cursor, preservando a evidência original.

O filtro `failedCheck` localiza evidências em que uma verificação de prontidão foi registrada como reprovada na conferência original. Selecione `manifestMatches`, `originEvidenceComplete`, `recordsWithoutOccurrences` ou `independentReviewApproved`. O filtro combina com o parecer, o resultado da comparação e a data histórica, com o mesmo recorte no painel e no JSON.

Use `cutoffFrom` e `cutoffTo` para localizar evidências pela data de corte original da conferência do manifesto. Os limites são inclusivos em UTC e podem ser informados separadamente. Com `asOf`, o intervalo continua filtrando a data original e o parecer reflete a situação histórica. A lista e o JSON aplicam o intervalo ao total e ao cursor.

`createdFrom` e `createdTo` selecionam evidências pela data UTC em que foram registradas. Cada limite é inclusivo e opcional. A lista e o JSON aplicam esse intervalo antes dos totais e do cursor, em conjunto com o corte histórico e os demais filtros.

`reviewedFrom` e `reviewedTo` selecionam as evidências pela data UTC do parecer, com limites inclusivos e independentes. O painel mostra a data do parecer e o JSON registra os filtros aplicados. Em uma consulta histórica, somente pareceres disponíveis até `asOf` podem entrar no recorte. O intervalo de parecer se aplica ao total e ao cursor.
