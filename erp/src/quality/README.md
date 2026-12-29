# Qualidade de produção

O inspetor trabalha com ordens concluídas na filial. Uma ordem recebe uma única inspeção e o responsável pela conclusão da produção não pode inspecioná-la. O tratamento corretivo mantém autoria, atribuição, resolução e histórico.

`GET /api/quality/inspections` lista as 100 inspeções mais recentes da filial. O filtro opcional `result` aceita `PASS` (aprovada) ou `FAIL` (reprovada) e pode ser combinado com `productionOrderId`. Os filtros são aplicados antes do limite.

`productionOrderId` e `inspectionId` buscam pelo UUID exato da ordem e da inspeção. Eles podem ser combinados entre si e com os demais filtros. O painel mostra os UUIDs completos em **Ver identificadores** e mantém a consulta no download JSON.

`GET /api/quality/inspections/export` baixa a mesma lista em JSON com `schemaVersion: 1`, os filtros aplicados e `truncated: true` quando o recorte contém mais de 100 inspeções.

Para paginar a consulta ou a exportação, envie `limit` de 1 a 100. Quando houver mais inspeções, reaplique os filtros e envie o `nextCursor` recebido como `cursor`. A última página devolve `nextCursor: null`. O painel baixa em JSON a página que está exibindo.

O painel e o JSON agrupam o recorte completo por resultado e situação do tratamento. O campo `summary` inclui contagem de inspeções, totais exatos das unidades inspecionadas e com defeito em textos decimais, além da data e hora UTC da inspeção mais antiga. Os filtros afetam o resumo e a paginação só recorta a lista detalhada.

`sku` seleciona o código exato do produto. `treatmentStatus` aceita `OPEN` (aguardando responsável), `ASSIGNED` (em tratamento) e `RESOLVED` (resolvido). Ambos podem ser combinados com resultado e ordem de produção e são aplicados antes do limite.

`specification` aceita o UUID da revisão registrada na inspeção ou `DEFAULT` para o critério padrão. O filtro inclui inspeções feitas sob revisões hoje retiradas. A seleção se aplica aos totais, à paginação e ao JSON. **Ver identificadores** mostra o UUID da revisão quando houver.

`sampleCoverage` aceita `AT_MINIMUM` ou `ABOVE_MINIMUM` para selecionar inspeções no mínimo registrado ou acima dele. O painel mostra o mínimo registrado em cada inspeção e usa uma unidade quando vale o critério padrão. A seleção se aplica antes dos totais e da paginação e é preservada no JSON.

Use `minExcessDefects` para selecionar inspeções com pelo menos essa quantidade de unidades defeituosas acima da tolerância registrada. Informe um inteiro positivo. Inspeções sem especificação registrada usam tolerância zero. O painel e o JSON mostram `excessDefects` por inspeção e no resumo do recorte, em texto decimal. O cálculo e o filtro usam os critérios gravados na inspeção e incluem todo o recorte antes da paginação.

Use `minDefectRateBps` e `maxDefectRateBps` para selecionar pela proporção de unidades defeituosas entre as inspecionadas. Os limites opcionais e inclusivos aceitam inteiros de 0 a 10000 pontos-base, em que 100 corresponde a 1%. A comparação usa a proporção exata de cada inspeção antes dos totais e da paginação. O painel e a exportação preservam o mesmo recorte.

`treatmentOwnerId` seleciona o identificador exato do responsável atual pelo tratamento. O filtro pode ser combinado com os demais e não altera as permissões da inspeção. O painel exibe o responsável na lista e oferece os responsáveis conhecidos da filial como opções de busca.

`assignedDays` seleciona tratamentos em andamento com pelo menos o número informado de períodos completos de 24 horas desde a atribuição mais recente. Aceita inteiros de 0 a 3650. A reatribuição reinicia essa contagem, e o campo retorna `null` antes da primeira atribuição e após a resolução. O painel mostra os dias desde a atribuição atual junto da idade total do tratamento pendente. O filtro é aplicado ao resumo e à lista antes da paginação e é preservado na exportação JSON.

`inspectedFrom` e `inspectedTo` filtram a data da inspeção em UTC no formato AAAA-MM-DD. Os dois limites são inclusivos, opcionais e combináveis com os demais filtros. O painel exibe a data UTC de cada inspeção e o JSON mantém o intervalo selecionado.

`GET /api/quality/inspections/:id/export` baixa o dossiê versionado de uma inspeção da filial, com a especificação registrada, a amostra e o histórico de atribuição e resolução. O detalhe `GET /api/quality/inspections/:id` e o dossiê aceitam `asOf=AAAA-MM-DD` para reconstituir o tratamento e suas idades até o fim da data em UTC. Inspeções registradas após o corte retornam 404. O painel usa o mesmo corte da fila nos downloads por inspeção.

Na fila, **Ver histórico do tratamento** consulta o dossiê ao abrir e mostra os eventos na ordem de registro, com data, autoria, responsável e notas. O painel preserva o download e os controles de atribuição e resolução.

O inspetor cadastra uma revisão de especificação por SKU e filial e a gerência decide a ativação. Cada revisão fixa a amostra mínima e a quantidade máxima de unidades defeituosas tolerada. Ativar uma revisão substitui a anterior sem apagar o histórico. A gerência também pode retirar a revisão vigente.

`GET /api/quality/specifications/export` baixa o cadastro da filial em JSON com `schemaVersion: 1`. A exportação preserva o filtro opcional `sku` em `filters`, aplica as permissões da consulta e indica truncamento quando há mais de 100 revisões. O arquivo inclui situação, critérios, autoria e justificativas das revisões.

Use `summary=1` na consulta e na exportação de especificações para obter as contagens de revisões ativas, retiradas e em rascunho, em texto decimal. Os totais cobrem todo o recorte antes do cursor. Com `asOf`, as contagens usam a situação no fim do dia UTC consultado. O painel solicita esse resumo ao abrir a lista e ao aplicar filtros.

Use `revision` para localizar um número exato de revisão. O painel e o JSON combinam esse filtro com SKU, situação e data de corte antes de calcular o resumo e a paginação.

A consulta e o JSON aceitam `asOf=AAAA-MM-DD` para ver as revisões e os eventos até o fim do dia informado em UTC. O filtro `status` considera a situação naquela data, e a paginação usa somente revisões já cadastradas no corte. No painel histórico, os eventos ficam disponíveis para conferência, e as decisões sobre revisões ficam na consulta atual.

A consulta e o JSON combinam `sku` com `status` (`DRAFT`, `ACTIVE` ou `RETIRED`) antes da paginação. Se houver mais revisões, envie o `nextCursor` da página em `cursor` com os mesmos filtros. A ordenação usa data de criação e UUID, e o cursor precisa pertencer à filial. `limit` permite reduzir a página de 100 revisões. O painel exporta o recorte exibido.

`GET /api/quality/specifications/:id/dossier` reúne os critérios e eventos registrados da revisão da filial, a comparação com a revisão cadastrada de maior número inferior do mesmo SKU e os totais exatos das inspeções vinculadas. As diferenças representam os critérios da revisão consultada menos os da anterior. `previousRevision` e `variation` são nulos na primeira revisão. O painel abre o dossiê por revisão e baixa o mesmo JSON versionado com `download=1`.

O registro da inspeção aplica a especificação vigente do SKU e grava uma cópia dos critérios usados. Se o cliente envia o identificador mostrado na consulta e a revisão já mudou, o registro pede uma atualização da consulta. A amostra deve atingir o mínimo vigente e respeitar a quantidade produzida. Um resultado acima da tolerância abre tratamento corretivo. Sem especificação vigente, o limite padrão é zero defeitos. Nenhuma dessas operações altera o estoque.

O inspetor pode simular o resultado no painel ou em `POST /api/quality/inspections/preview` com o UUID da ordem, quantidades inspecionada e defeituosa e o UUID opcional da especificação. A prévia usa as regras da inspeção e retorna a revisão vigente, a amostra mínima, o limite de defeitos, o resultado e se haveria abertura de tratamento corretivo. Simular não registra inspeção nem tratamento. O registro posterior volta a validar a ordem e a revisão.

`GET /api/quality/inspections/:id/specification-comparison` compara os critérios registrados na inspeção com a revisão vigente do mesmo SKU na filial. A simulação usa a amostra original e retorna `PASS`, `FAIL` ou `INSUFFICIENT_SAMPLE`. Quando falta especificação vigente, aplica o padrão de uma unidade de amostra e zero defeitos tolerados. O painel diferencia resultado histórico e simulado e permite baixar a comparação em JSON com `download=1`.

Com `asOf=AAAA-MM-DD`, a comparação usa a revisão ativa no fim da data UTC. A inspeção precisa ter sido registrada até o corte. O painel transmite a data escolhida na fila ao abrir a comparação e ao baixar o JSON.

O histórico corretivo no painel usa `GET /api/quality/inspections/:id/treatment-evidence`. A consulta confronta a sequência dos eventos, a última atribuição e a resolução com o tratamento atual da filial. Com `asOf=AAAA-MM-DD`, a consulta verifica a consistência dos eventos até o fim da data UTC e do estado reconstituído a partir deles. O relatório inclui a contagem de atribuições e, quando a trilha resolvida for consistente, os minutos completos entre abertura e resolução. Use `download=1` para baixar o JSON versionado.

Use `treatmentActions=1` para incluir as decisões de atribuição (`assign`) e resolução (`resolve`) com `allowed` e `blocker` para o perfil autenticado. Os critérios de perfil, situação e responsabilidade são os mesmos usados pelos comandos. O painel usa o diagnóstico para oferecer as ações junto ao histórico. Com `asOf`, o diagnóstico indica `QUALITY_TREATMENT_HISTORICAL_READ_ONLY` para ambas as ações.

Na fila `GET /api/quality/inspections` e no `/export`, `resolvedFrom` e `resolvedTo` selecionam pela data de resolução do tratamento, com limites inclusivos em UTC. A consulta aplica os limites antes do resumo e da paginação e preserva o mesmo recorte no JSON.

Use `asOf=AAAA-MM-DD` para consultar a fila no fim da data indicada em UTC. A consulta inclui inspeções registradas até o corte e recupera a situação, a atribuição e a resolução do tratamento pelo horário da trilha de eventos. Os filtros, totais, idades e metas usam o mesmo corte. O painel exibe o recorte para consulta e o JSON registra a data entre os filtros. Novos eventos usam o mesmo horário das respectivas transições registradas no tratamento.

Use `minResolutionHours` e `maxResolutionHours` para selecionar tratamentos resolvidos por faixa inclusiva de horas completas entre a inspeção e a resolução. Cada limite é opcional e aceita valores inteiros de 0 a 87600. O painel e o JSON exibem `treatment.resolutionHours` e a maior duração de cada grupo do resumo, `maxResolutionHours`, como textos decimais. O resumo abrange o recorte completo antes do cursor. Com `asOf`, a resolução precisa estar disponível ao fim da data de corte em UTC.

Use `targetResolutionHours` de 1 a 87600 para avaliar uma meta interna de resolução desde o instante da inspeção. A consulta compara o prazo com o momento da resolução ou, para ações pendentes, com o momento da consulta. O limite é inclusivo. O painel e o JSON mostram `treatment.resolutionTargetStatus` e `resolutionTargetSummary`, com contagens de todo o recorte filtrado antes da paginação. Quando uma meta está informada, `resolutionTargetStatus` pode selecionar `PENDING_ON_TIME`, `PENDING_OVERDUE`, `RESOLVED_ON_TIME` ou `RESOLVED_LATE`.

`assignedFrom` e `assignedTo` selecionam a data da atribuição mais recente, também com limites inclusivos em UTC. O filtro inclui tratamentos já resolvidos que tenham sido atribuídos dentro do intervalo. Use `treatmentStatus=ASSIGNED` para selecionar somente tratamentos em andamento. A fila e o JSON calculam o resumo antes da paginação.

`assignmentScope` aceita `ALL`, `UNASSIGNED`, `ASSIGNED_ONCE` ou `REASSIGNED`. As três últimas opções selecionam tratamentos com zero, um ou pelo menos dois registros de atribuição. O filtro inclui tratamentos resolvidos e pode ser combinado com a situação e o responsável atual. A fila e o JSON mostram `treatment.assignmentCount` em texto decimal. `assignmentSummary` distribui todos os tratamentos após os demais filtros, antes do filtro de histórico e da paginação. Inspeções sem tratamento aparecem somente com `ALL` e ficam fora dessa distribuição.

`GET /api/quality/inspections/specification-usage` agrupa as inspeções pelo SKU e pela revisão registrada, incluindo o critério padrão. `inspectedFrom` e `inspectedTo` são obrigatórios, inclusivos, em UTC e limitados a 366 dias. `sku` é opcional e exato. A consulta mostra inspeções, reprovações, unidades inspecionadas, unidades com defeito e tratamentos atualmente pendentes. Os totais de todo o recorte são exatos em texto. A página tem até 100 grupos. Use `nextOffset` como `offset` para avançar e `download=1` para baixar a mesma página.

Os filtros opcionais `result=PASS|FAIL` e `specification` (UUID da revisão registrada ou `DEFAULT` para o critério padrão) podem ser combinados com o SKU e as datas. O recorte é aplicado antes do resumo e da paginação e acompanha a exportação JSON.

Use `asOf` para contar as inspeções já registradas e os tratamentos pendentes ao fim da data indicada em UTC. O relatório usa a revisão gravada na inspeção e a última transição corretiva disponível até o corte. O painel, os totais, a paginação e a exportação JSON usam a mesma data de referência.

## Bloqueio físico de lote contado

O inspetor pode bloquear o saldo identificado de um lote de fabricação já contado. A referência de inspeção é opcional e, quando informada, deve pertencer à ordem que originou o lote. Se a inspeção vinculada falhou, a liberação exige tratamento corretivo resolvido. A gerência da qualidade registra a liberação com identidade distinta da pessoa que bloqueou o lote.

O bloqueio impede baixa, expedição, novas reservas e remoção do saldo do controle de lotes. Reservas de venda existentes podem ser desfeitas e devoluções podem retornar ao lote, que permanece bloqueado. O bloqueio não altera contagens ou reservas e o histórico preserva os motivos, horários e participantes de cada decisão.

## Ações corretivas de fornecedores

`GET /api/quality/supplier-corrective-actions` aceita `assigneeId`, `deadline`, `sku` e `sampleId` em conjunto. A consulta aplica os filtros das ações antes do limite de 100 registros. A exportação JSON da fila usa o mesmo escopo, inclusive a restrição dos operadores às próprias ações. A gerência consulta as amostras elegíveis para atribuição na filial.
