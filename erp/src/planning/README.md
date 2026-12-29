# Planeamento de materiais

`planMaterialRequirements(input)` simula um plano determinístico com quantidades inteiras e datas civis. O chamador fornece a data-base, as necessidades independentes da parcela já comprometida por reservas e o recorte de estoque e estruturas da filial. O cálculo devolve sugestões e as respetivas origens e não grava pedidos ou ordens.

| Entrada | Campos |
| --- | --- |
| `asOf` | Data-base `AAAA-MM-DD` |
| `demands` | Lista com `sku`, `quantity`, `dueDate` e `reference` opcional |
| `stock` | Lista opcional com `sku`, `onHand` e `reserved` opcional |
| `boms` | Lista opcional com `sku`, `outputQuantity` por lote com padrão 1 e `components` com `sku` e `quantity` por lote |
| `policies` | Lista opcional com `sku`, `safetyStock` e `leadTimeDays` em dias corridos, ambos com padrão 0 |
| `scheduledReceipts` | Lista opcional com `sku`, `quantity`, `dueDate` e `reference` opcional |

O saldo inicial é o estoque físico líquido das reservas. Cada SKU consome o saldo cronologicamente, com recebimentos programados disponíveis na data informada. O estoque de segurança é um alvo a partir da data-base. O motor arredonda faltas de itens com estrutura para lotes inteiros e gera demanda dependente na data de liberação do item pai. Agrega estruturas partilhadas antes de compensar o saldo de cada componente. Itens sem estrutura resultam em sugestões de compra. Quantidades são calculadas exatamente e rejeitadas se excederem a precisão suportada pelo contrato JSON.

`suggestions` contém quantidade, data pretendida, data de liberação, indicador de atraso e vínculo à demanda. Uma liberação anterior à data-base indica um plano em atraso. `items` contém a evolução de saldo por SKU, recebimentos programados e planeados e referências das origens. Quantidades planeadas em atraso representam necessidades a tratar e não disponibilidade confirmada. Recebimentos com data anterior à data-base devem ser reconciliados no saldo inicial antes da simulação.

O cálculo usa as estruturas fornecidas pelo chamador para toda a janela. Capacidade finita, dias úteis, compras mínimas, estruturas alternativas ou futuras, previsão estatística e confirmação do fornecedor requerem etapas próprias.

O painel oferece `POST /api/planning/materials/export` com os dados da última prévia. O download em JSON contém `schemaVersion: 1`, o `scenario` com data-base, demandas, políticas informadas e recebimentos programados e o `plan` recalculado. O arquivo registra os campos de entrada usados pelo motor e mantém os mesmos controles por perfil, empresa, filial e limite de quantidades da prévia. O download consulta o estoque, as estruturas ativas e as políticas vigentes no momento do cálculo, em leitura consistente. A simulação é somente leitura.

Na prévia, na comparação, na seleção e na geração de políticas, `bomAsOf=AAAA-MM-DD` seleciona as estruturas vigentes ao fim dessa data em UTC, inclusive para componentes fabricados. `plan.bomBasis` na prévia e `scenario.bomBasis` nas comparações informam o corte, os identificadores e as revisões selecionadas. A exportação preserva essa informação. O cenário usa o saldo atual da filial. Para registrar uma proposta de reposição, execute a avaliação com as estruturas atuais.

Em **Conferir compras em aberto**, o planejamento consulta a quantidade remanescente dos pedidos aprovados e parcialmente recebidos para o SKU. A quantidade deduz os recebimentos registrados e considera estornos. A consulta `GET /api/planning/materials/purchase-receipts` exige `sku`, `asOf` e `through`. Distingue datas no horizonte inclusivo, datas anteriores à data-base e entregas sem previsão. `window` (`IN_HORIZON`, `OVERDUE` ou `UNDATED`) filtra os detalhes sem alterar o resumo. Os totais de todos os pedidos do recorte são textuais e exatos. Os primeiros 100 pedidos acompanham a exportação pelo sufixo `/export`. O resultado serve de evidência para as premissas de recebimento do cenário.

O painel exibe quantidades pendentes por fornecedor para identificar de quais compras a cobertura depende. Use `supplierBreakdown=1` para obter até 100 grupos ordenados pela quantidade prevista no horizonte, com contagem total de grupos e indicação de truncamento. Pedidos sem fornecedor vinculado formam um único grupo. Use `supplierId` com o UUID do fornecedor vinculado para restringir pedidos, totais, cobertura e exportação àquele fornecedor. O agrupamento soma todos os pedidos desse recorte, inclusive os que ficaram fora da página de pedidos ou do filtro `window`.

O painel pagina os pedidos pela data prevista e pelo UUID, com pedidos sem data no final. A API aceita `limit` de 1 a 100 e `cursor` igual a `nextCursor` da página anterior no mesmo recorte. Quando um dos parâmetros é informado, `filteredCount` traz o número de pedidos da janela de detalhe antes do cursor, como texto, e o JSON exporta a página consultada. O resumo e a cobertura continuam considerando o horizonte completo.

Com `demandQuantity`, um inteiro positivo de até 30 dígitos, a consulta retorna `coverage` com a demanda declarada, o total a receber no horizonte e a quantidade ainda sem cobertura por compras. O cálculo usa as datas inclusivas do horizonte, mantendo os mesmos totais em qualquer filtro de detalhe. Os estados possíveis são `COVERED`, `PARTIAL` e `NO_PURCHASE_RECEIPTS`. O painel envia a demanda do cenário e preserva o parâmetro no JSON. O saldo de estoque e os pedidos em atraso ou sem data ficam fora desse cálculo de cobertura.

Quando os recebimentos previstos cobrem a demanda, `coverageDate` indica a primeira data em que o total acumulado alcança a quantidade solicitada e mostra as quantidades acumuladas antes dessa data e até ela. O cálculo inclui todos os pedidos elegíveis, inclusive os omitidos pelo filtro ou pelo limite da tabela. O campo é `null` quando o horizonte não cobre a demanda e fica ausente quando não se informa `demandQuantity`.

Com `requiredBy` no formato `AAAA-MM-DD` dentro do horizonte e uma `demandQuantity`, o relatório retorna `coverageByRequiredDate`. O objeto mostra a data, as quantidades esperadas até o dia inclusive e depois dele no mesmo horizonte, a demanda descoberta na data e a situação da cobertura nessa data. O painel permite ajustar a data de necessidade e o fim do horizonte e o download inclui o mesmo recorte. Filtros e limites dos detalhes não alteram essas quantidades.

Com `timeline=1` e `demandQuantity`, o painel e o JSON exibem `coverageTimeline` com a quantidade esperada no dia, o acumulado e a demanda ainda sem cobertura para cada data com compra prevista no horizonte. A lista mostra as primeiras 100 datas em ordem cronológica, informa o total de datas e sinaliza truncamento. A série usa todos os pedidos elegíveis, independentemente da página e do filtro de detalhe.

`POST /api/planning/materials/compare` recebe o cenário da prévia, uma lista `alternativePolicies` e um `objective`. Use `FEWEST_LATE_SUGGESTIONS` para comparar a quantidade de sugestões com liberação anterior à data-base ou `FEWEST_PURCHASE_SUGGESTIONS` para comparar a quantidade de linhas de compra sugeridas. Cada SKU informado na alternativa deve integrar o plano base e tem sua política inteira substituída na alternativa. Os demais preservam os parâmetros da base.

Os dois planos usam o mesmo estoque disponível, as mesmas estruturas, demandas e entregas programadas. O relatório JSON versionado apresenta essas premissas, as políticas e versões utilizadas, as sugestões e as contagens de cada cenário. `preferred` aponta o cenário com a menor contagem no objetivo selecionado, com `TIE` em caso de empate. A preferência avalia apenas o indicador escolhido em dois cenários informados. O cálculo é somente leitura.

`POST /api/planning/materials/select` avalia o cenário base e até oito candidatos na mesma leitura consistente. Além dos parâmetros da prévia e do `objective`, a entrada exige `maxLateSuggestions` entre 0 e 50.000 e `candidates`, com um a oito registros. Cada registro tem `id` único de até 40 caracteres alfanuméricos, hífen ou sublinhado, e `policies` com uma a oito substituições por SKU do cenário base. O identificador `BASE` é reservado. Cada candidato altera a política completa dos SKUs indicados e parte da mesma política base para os demais.

O relatório informa métricas, premissas e políticas aplicadas. O campo opcional `maxPurchaseSuggestions` aceita um inteiro de 0 a 50.000 e limita o número de linhas de compra sugeridas. O cenário é elegível quando atende ao limite de atrasos e ao de compras, se informado. O relatório inclui o limite de compras quando aplicável e a lista `violations` de cada cenário, com os códigos `MAX_LATE_SUGGESTIONS_EXCEEDED` e `MAX_PURCHASE_SUGGESTIONS_EXCEEDED` quando ultrapassados. Entre os elegíveis, o cálculo minimiza a contagem do objetivo principal. Se informado, `secondaryObjective` minimiza a contagem de um objetivo diferente entre os empatados no principal e aparece no relatório. O campo aceita os mesmos códigos de `objective`. `SELECTED` indica um único melhor cenário e `TIE` lista em `bestIds` todos os cenários ainda empatados. `INFEASIBLE` indica que nenhum cenário atende aos limites. `selectedId` é nulo em caso de empate ou inviabilidade. O cálculo compara somente os candidatos fornecidos e o cenário base, sem gravar políticas nem propostas de compra.

`POST /api/planning/materials/generate` recebe os mesmos parâmetros da seleção, com `grid` no lugar de `candidates`. A grade contém um `sku` do cenário, `safetyStocks` e `leadTimeDays`. Cada lista contém inteiros não negativos distintos, e seu produto gera de uma a oito combinações. Os valores são ordenados de forma crescente. Cada combinação recebe um identificador `G1`, `G2` e assim por diante, em ordem de estoque de segurança e prazo em dias corridos. O relatório acrescenta a grade normalizada e `generatedCandidates` à seleção executada sobre esses candidatos e o cenário base.

## Políticas por filial

`GET /api/planning/policies` lista a última versão registrada de cada SKU. Use `?prefix=CX` para filtrar por prefixo ou `?sku=CX-01` para consultar o histórico de um SKU. Os parâmetros opcionais `effectiveFrom` e `effectiveTo` delimitam o início de vigência das revisões no formato AAAA-MM-DD, incluindo as datas informadas. A consulta por prefixo apresenta a última revisão registrada de cada SKU dentro do intervalo. A página traz até 100 registros. Para avançar, mantenha os filtros e envie `nextCursor` no parâmetro `cursor`. O parâmetro `limit` aceita valores de 1 a 100. Planejadores e gerentes de produção podem consultar as políticas.

`GET /api/planning/policies/export` baixa uma página da consulta em JSON com `schemaVersion: 1`, `filters`, `policies`, `truncated` e `nextCursor`. A exportação aceita os mesmos filtros e aplica as permissões por perfil, empresa e filial. O objeto `filters` registra `sku`, `prefix`, `cursor` e `limit`, além dos limites de vigência informados. Os campos `sku`, `prefix` e `cursor` ficam com valor `null` quando omitidos e o limite padrão é 100. Para baixar a página seguinte, repita os filtros e envie o `nextCursor` como `cursor`. O download consulta os registros disponíveis no momento da exportação.

`GET /api/planning/policies/compare?sku=CX-01&from=2026-12-10&to=2026-12-16` retorna a revisão vigente em cada data. Cada lado traz a data solicitada e a política correspondente. Uma data anterior a qualquer vigência retorna política nula. Se uma retirada estiver vigente, a resposta mostra a revisão com `active: false`. O campo `changed` indica diferença entre as revisões selecionadas.

`GET /api/planning/policies/compare/export` baixa a comparação em JSON com `schemaVersion: 1`. O arquivo usa o SKU e as datas da última consulta do painel e preserva os perfis de leitura, o escopo da filial e a trilha das revisões. As políticas vigentes para as datas selecionadas são consultadas no momento do download.

Cada linha do registro oferece um dossiê JSON em `GET /api/planning/policies/revision/export?sku=CX-01&version=2`. O arquivo preserva a versão escolhida e a sua antecessora na ordem de registro, com autoria, justificativa e os campos de planejamento alterados. A primeira versão tem `previous: null` e uma lista de alterações vazia. O download respeita os perfis e o escopo da filial.

O gerente de produção inclui uma revisão em `POST /api/planning/policies` com os campos `sku`, `version`, `effectiveFrom`, `safetyStock`, `leadTimeDays` e `reason`. Use `version: 0` para o primeiro registro e a última versão retornada para revisões seguintes. A gravação acrescenta uma versão com autor e data. Para retirar a política a partir de uma data, registre uma revisão com `active: false`, estoque e prazo iguais a zero. Duas gravações concorrentes com a mesma versão esperada produzem uma única revisão.

A simulação usa a data-base `asOf` para escolher a vigência aplicável a cada SKU do cenário e a seus componentes. Revisões na mesma data usam a versão mais alta. Uma política informada pelo chamador substitui a política inteira do SKU na simulação, e políticas de SKUs alheios ao cenário ficam fora do cálculo. `policyVersions` identifica as versões persistidas selecionadas, inclusive uma retirada que tenha entrado em vigor. Os parâmetros da simulação e os registros de política não alteram estoque, compras ou ordens de produção.

## Propostas de reposição

O planejador envia um cenário de demanda, estoque de segurança e recebimentos previstos para gerar uma proposta. O servidor recalcula as sugestões com o estoque disponível, as estruturas de produto e as políticas vigentes na filial. O lote registra a referência, a justificativa, os dados do cenário e as sugestões com suas origens. Um cenário já coberto pelo estoque e pelos recebimentos previstos não gera proposta.

A gerência da mesma filial revisa a proposta com justificativa. A decisão é única e fica na trilha junto com o autor e a data. Mudanças no estoque ou nas políticas depois do registro exigem um novo cenário para avaliação.

`POST /api/planning/proposals/from-selection` permite ao planejador registrar a opção vencedora como proposta pendente. Informe `reference`, `reason`, `expectedSelectedId` e `selection`. O campo `selection` aceita os parâmetros de seleção com candidatos explícitos ou de geração por grade. O cálculo é refeito com os dados atuais da filial e exige vencedor único com o mesmo identificador exibido anteriormente. Mudança de vencedor, empate e cenário inviável impedem a gravação. A proposta congela a política efetiva do vencedor, as sugestões e as evidências da seleção em `plan.selection`, incluindo objetivos, limites, candidatos avaliados, saldos e estruturas utilizados. A compra ou a produção segue o fluxo separado após revisão independente.

`GET /api/planning/proposals/:id/selection-review` permite ao planejador e à gestão de produção conferir uma proposta da filial. O cálculo usa a data-base, demandas, recebimentos, políticas explicitamente informadas, critérios e alternativas originais junto dos saldos, estruturas e políticas cadastradas consultados no momento da conferência. O relatório compara o vencedor e as sugestões e indica correspondência, mudança ou indisponibilidade. Empate e inviabilidade exibem o resultado recalculado sem sugestões de um vencedor. Propostas manuais e propostas cuja seleção antecede o registro das premissas retornam um motivo explícito de indisponibilidade. A consulta preserva a proposta e a revisão existente.

Quando houver vencedor no recálculo, `suggestionDiff` resume sugestões incluídas, removidas e alteradas. O filtro opcional `differenceStatus` aceita `ADDED`, `REMOVED` ou `CHANGED` e se aplica antes do limite de 100 diferenças. O resumo continua cobrindo todos os tipos. `filteredCount` e `truncated` descrevem o recorte selecionado. O JSON inclui `filters.differenceStatus` e o horário UTC da consulta (`checkedAt`) no mesmo relatório da comparação. A comparação associa linhas pelo SKU, ação e data de necessidade. A data de liberação, quantidade e situação de atraso aparecem nos valores anterior e atual, e `changedFields` identifica mudanças nesses valores e nas premissas da sugestão. Uma mudança na data de necessidade aparece como uma linha removida e outra incluída. Sem vencedor recalculado, `suggestionDiff` é nulo.

`POST /api/planning/proposals/selection-review` aceita `proposalIds` com um a cinco identificadores distintos. A conferência mantém a ordem informada e usa a mesma fotografia da filial em todo o lote. O JSON versionado pode ser baixado diretamente da resposta e inclui a data e a hora UTC da consulta, os identificadores do recorte, a data-base e os critérios e limites usados. O relatório resume correspondências, mudanças e indisponibilidades, com a identificação do cenário registrado e recalculado e os indicadores de mudança. Propostas substituídas, rejeitadas, manuais ou sem premissas registradas são classificadas como indisponíveis. Um identificador ausente ou fora da filial retorna 404 para todo o lote.

`GET /api/planning/proposals/:id/replacement-chain` e `/replacement-chain/export` consultam a trilha de substituições na filial da proposta. O dossiê versionado traz referências, data-base, cenário selecionado, justificativas e autoria da criação e da revisão. A cadeia segue os vínculos gravados, com até 25 elos em cada direção a partir da proposta consultada e indicação de truncamento ou ciclo detectado. Propostas sem vínculos, inclusive legadas, aparecem como uma única entrada.

`GET /api/planning/proposals/:id/replacement-comparison` e `/replacement-comparison/export` comparam a proposta substituída e a sucessora direta da mesma filial. O relatório usa as sugestões originalmente registradas em cada proposta. Mostra identificação, situação, data-base e cenário selecionado de ambas, além de mudanças de quantidade e datas. O filtro opcional `differenceStatus` aceita `ADDED`, `REMOVED` e `CHANGED` e é aplicado antes do limite de 100 diferenças. O resumo totaliza todas as diferenças e o relatório informa o horário UTC da consulta.

`POST /api/planning/proposals/:id/replacement` permite ao planejador reapresentar uma proposta pendente ou aprovada da filial quando as sugestões ou o vencedor mudaram. Envie somente `reference` e `reason`. A operação usa as premissas originais e exige um único cenário vencedor. A nova proposta entra pendente com `plan.selection.replacesProposalId`. A original preserva cenário e revisão, passa a exibir `replacementProposalId` e fica bloqueada para aprovação e conversão. Uma proposta que já gerou compra ou ordem não pode ser reapresentada por esse caminho. Nesse caso, as necessidades restantes exigem um novo planejamento para evitar repetir linhas convertidas.

A conversão de propostas aprovadas com premissas registradas também recalcula a seleção na transação, antes de criar a requisição de compra ou a ordem de produção. Mudança de vencedor ou de sugestões, empate atual e inviabilidade impedem a conversão com `REPLENISHMENT_SELECTION_CHANGED`. Um recálculo indisponível retorna `REPLENISHMENT_SELECTION_UNAVAILABLE`. A verificação interna de compras usa somente o escopo da proposta e a requisição mantém a autoria do solicitante. Conversões parciais em rascunho não alteram os saldos físicos. Movimentações efetivas posteriores são consideradas nas próximas conversões e podem exigir nova proposta. Conversões anteriores permanecem vinculadas e a proteção mantém o fluxo existente para propostas manuais e legadas sem premissas.

A aprovação de uma proposta com premissas originais registradas recalcula a seleção dentro da transação de revisão. O vencedor e as sugestões devem coincidir com o registro da proposta. Uma mudança retorna `409 REPLENISHMENT_SELECTION_CHANGED`. A impossibilidade de recalcular retorna `409 REPLENISHMENT_SELECTION_UNAVAILABLE`. Propostas manuais e seleções legadas sem essas premissas seguem a revisão existente. A gestão de produção pode rejeitar qualquer proposta pendente elegível para decisão.

`GET /api/planning/proposals` aceita os filtros combináveis `status` (`PENDING`, `APPROVED` ou `REJECTED`), `replacement` (`CURRENT` para propostas sem sucessora ou `REPLACED` para propostas substituídas), `reference` (trecho literal sem distinção entre maiúsculas e minúsculas) e `sku` (SKU exato em uma das sugestões gravadas). A consulta filtra na filial ativa antes do limite de 100. A listagem geral prioriza as pendentes de revisão. `total` informa em texto a contagem exata do recorte inteiro, inclusive quando a lista está truncada.

`GET /api/planning/proposals/export` baixa o mesmo recorte em JSON versionado. O arquivo inclui `filters.status`, os demais filtros informados, as propostas com seus cenários, sugestões e vínculos de produção, `total` e `truncated`. O painel usa os filtros da última consulta concluída no link de download.

`reviewedFrom` e `reviewedTo` filtram pela data do parecer em UTC, com limites inclusivos no formato `AAAA-MM-DD`. Basta informar um dos limites para excluir propostas sem parecer. O intervalo se combina com situação, reapresentação, referência e SKU antes da contagem e da paginação.

`createdFrom` e `createdTo` filtram pela data de registro da proposta em UTC, com limites inclusivos e independentes. O filtro pode ser combinado com o intervalo do parecer e inclui propostas pendentes quando os demais filtros permitem. O painel e o JSON preservam o recorte antes da contagem, do resumo de sugestões e da paginação.

`suggestionAction=PURCHASE|MANUFACTURE|ALL` e `suggestionSchedule=LATE|ON_TIME|UNKNOWN` filtram as sugestões congeladas no momento da proposta. Se informar também `sku`, ação e prazo devem corresponder à mesma sugestão. O prazo usa a data-base da proposta. Registros sem indicação de prazo ficam em `UNKNOWN`. A lista mantém o conteúdo integral de cada proposta e inclui `suggestionSummary` com as contagens exatas, por ação e prazo, das linhas correspondentes e das propostas distintas em todo o recorte antes da paginação.

Lista e exportação aceitam `limit` de 1 a 100 e `cursor` com o UUID de uma proposta da filial. Com paginação, as propostas são ordenadas da mais recente para a mais antiga por data de criação e UUID. Use `nextCursor` para avançar mantendo os filtros. A revisão ou reapresentação da proposta que serve de cursor não altera sua posição. O JSON exporta a página selecionada e conserva a contagem de todo o recorte filtrado.

Depois da aprovação, o planejador pode converter uma sugestão de fabricação da própria filial em uma ordem em rascunho. Envie `lineNumber` e `reason` para `POST /api/planning/proposals/:id/production-orders`. O número da linha começa em 1 e corresponde à posição em `plan.suggestions`. O SKU e a quantidade vêm da proposta congelada, e a ordem registra a estrutura ativa no momento da conversão. A resposta associa a linha ao identificador da ordem. A lista de propostas inclui os vínculos em `productionConversions`, com autor, data e justificativa. A aprovação e a conversão preservam o processo de liberação da ordem. Cada linha pode gerar uma única ordem, mesmo sob concorrência. As sugestões de compra seguem para tratamento separado.

`POST /api/planning/proposals/:id/production-orders/preview` usa os mesmos campos e consulta a estrutura, o roteiro e o saldo agregado da filial numa única leitura consistente. Quando a prévia é válida, `stock.components` informa, por insumo, o saldo físico, a reserva, a diferença entre ambos e a falta estimada para a quantidade necessária. Os saldos são inteiros em texto e uma posição inexistente conta como zero. O saldo agregado é informativo. A disponibilidade por lote é conferida no consumo, e a falta estimada não impede a criação do rascunho.

O botão **Baixar prévia em JSON** exporta a resposta versionada que está no painel, incluindo a estrutura, os saldos da filial e a falta estimada ou o motivo do bloqueio. O download usa a mesma fotografia da consulta exibida, sem recalcular os saldos.

A prévia registra a filial e o início da transação de consulta em UTC, inclusive quando há um bloqueio. Em uma prévia apta, o painel e o JSON também mostram a referência da proposta e as datas de necessidade e liberação planejadas na sugestão aprovada.

Na fotografia agregada, `positionRecorded` distingue uma posição com saldo zero da ausência de cadastro para o insumo na filial. O quadro `summary` divide os componentes entre saldo suficiente (`covered`), saldo insuficiente em posição cadastrada (`shortWithPosition`) e posição ausente (`withoutPosition`). As três contagens correspondem à estrutura da ordem na prévia.

Cada insumo também informa a unidade de medida do cadastro (`unit`) e a quantidade exigida por unidade produzida (`quantityPerUnit`), em texto inteiro, da revisão de estrutura usada na prévia. A tabela mostra esses campos ao lado da necessidade total da ordem, que continua em `draft.components[].quantity`.

Quando a estrutura tem insumos cobertos e itens com falta ou sem posição, o painel permite concentrar a tabela nestes últimos. O quadro e o JSON da prévia preservam todos os insumos da consulta.

A consulta `GET /api/planning/proposals/purchases` mostra ao perfil de solicitante as sugestões de compra já aprovadas na própria filial, com o número estável de cada linha e os vínculos já registrados. O solicitante seleciona o fornecedor cadastrado, informa preço unitário em unidades mínimas da moeda e justifica a conversão em `POST /api/planning/proposals/:id/purchases`. A moeda padrão é BRL.

`POST /api/planning/proposals/:id/purchases/preview` usa os mesmos dados da conversão e permite ao solicitante conferir a sugestão com o fornecedor ativo e o preço informado. A prévia retorna as linhas e totais em unidades monetárias mínimas, em texto, ou um bloqueio operacional. Ela consulta a atualidade e os vínculos da proposta sem criar requisição. A conversão revalida as condições antes de gravar.

`GET /api/planning/proposals/purchases/export` baixa essa consulta em JSON com `schemaVersion: 1`, `proposals` e `truncated`. O arquivo inclui as linhas aprovadas e seus vínculos de conversão por número de linha, com autoria, data e justificativa. O download consulta a filial ativa com as mesmas permissões e o limite de 100 propostas.

A fila e o JSON aceitam `sku` exato e `conversionStatus` (`PENDING` ou `CONVERTED`). Os filtros restringem as linhas de compra e seus vínculos antes do limite de propostas. Os números das linhas preservam a posição na proposta aprovada.

O filtro `asOf` reconstitui a fila ao fim da data UTC. A aprovação e os vínculos de compra precisam ter ocorrido até o corte. Uma substituição registrada depois do corte deixa a proposta original visível no histórico. Os totais e o cursor usam o mesmo corte e o painel histórico oferece consulta e exportação.

`dueFrom` e `dueTo` restringem as linhas pela data da necessidade, com limites inclusivos combináveis com SKU e conversão. Informe `limit` entre 1 e 100 para obter `total`, a contagem integral de propostas com linhas no recorte, e `nextCursor`. Envie o cursor como `cursor` para avançar pela data de aprovação decrescente e UUID, mantendo os filtros. O painel e o JSON mostram a mesma página.

`convertedFrom` e `convertedTo` selecionam linhas pela data UTC em que a conversão em compra foi registrada, com limites inclusivos. Linhas pendentes ficam fora desse recorte. Com `asOf`, entram apenas conversões já registradas até o corte. Os critérios se aplicam à mesma linha antes da contagem e da paginação e ficam registrados nos filtros do JSON.

O SKU e a quantidade são lidos da proposta aprovada. A conversão exige SKU ativo e cria uma requisição em rascunho em nome do solicitante autenticado. A compra segue o fluxo normal de envio e aprovação. O vínculo com a proposta é único por linha, registra a autoria e a justificativa e é persistido na mesma transação que a requisição. Cancelar a requisição preserva esse vínculo.

## Simulação de capacidade

`POST /api/planning/capacity` recebe `orderIds` e `shifts`. Planejadores e gerentes de produção podem consultar até 100 ordens da própria filial, em rascunho ou liberadas. Cada elemento de `shifts` traz uma data civil `date` e a capacidade total `minutes`, de 0 a 1440 minutos. A consulta aceita até 366 datas únicas, processadas em ordem cronológica. Datas omitidas têm capacidade indisponível.

Use `priority: "EARLIEST_DEADLINE"` para alocar primeiro as ordens com a menor `latestDate` informada em `availability`. Ordens sem prazo vêm por último. Use `priority: "SHORTEST_REMAINING"` para alocar primeiro as ordens com o menor número de minutos a executar, calculado a partir dos apontamentos e das etapas encerradas. Ordens sem roteiro aparecem ao fim. Empates preservam a sequência de `orderIds`. Com `priority: "REQUEST_ORDER"` ou sem o parâmetro, vale a sequência de `orderIds`. O painel permite escolher a prioridade, e o JSON mostra a opção usada quando ela foi informada. As janelas de disponibilidade e as reservas valem para todas as prioridades.

Cada data pode incluir `reservedMinutes` para registrar minutos já comprometidos, como um turno parcial ou uma parada prevista. O número deve ser inteiro entre zero e `minutes`. A simulação desconta esses minutos antes de alocar as ordens e informa a reserva por dia e no total quando declarada. O painel pode baixar as premissas e o resultado exibido em JSON.

No painel, uma ordem selecionada pode receber uma data inicial, um prazo final ou ambos. A API aceita a mesma premissa em `availability`, uma lista opcional de objetos com `orderId`, `earliestDate` e `latestDate` no formato AAAA-MM-DD. Cada ordem pode aparecer uma vez e os limites são inclusivos. A capacidade fora da janela fica disponível para outras ordens. O resultado inclui os limites informados e, quando há prazos, `ordersMissingDeadline` conta as ordens com roteiro e demanda que ficou sem alocação até a data limite.

Para cada ordem, a simulação lê o roteiro congelado e subtrai de cada etapa em aberto os minutos já registrados. O restante tem mínimo zero. Uma etapa encerrada tem demanda restante zero, mesmo se terminou antes do tempo estimado. Os minutos reais continuam no total registrado da ordem, e o excedente de uma etapa não compensa as demais. A duração do roteiro é tratada como estimativa da ordem inteira e não é multiplicada pela quantidade de unidades. Ordens sem roteiro são sinalizadas separadamente porque a demanda de tempo é desconhecida.

O resultado distribui os minutos restantes por data, informa a capacidade livre e indica os minutos sem capacidade no horizonte escolhido. O cálculo usa uma única reserva teórica de capacidade para as ordens selecionadas. Disponibilidade de máquinas e operadores, dependências, setup e ordens externas ao cenário exigem análise própria. A consulta não agenda produção, não grava apontamentos e não movimenta estoque.
## Agenda finita por recurso

A gerência de manufatura cadastra recursos identificados por código único da filial. O planejamento pode reservar um intervalo exclusivo de um recurso para uma etapa do roteiro congelado de uma ordem em rascunho ou liberada. A agenda aceita uma alocação ativa por etapa e impede sobreposição no mesmo recurso e na mesma ordem. Intervalos consecutivos podem compartilhar o minuto de saída e entrada.

`GET /api/planning/resources/export` baixa em JSON versionado o cadastro de recursos da filial, com código, nome, autoria e data de cadastro. A exportação usa as mesmas permissões, a ordenação por código e o limite de 100 registros da consulta, com indicação de truncamento.

A consulta e a exportação aceitam `q` com até 160 caracteres, para localizar um trecho literal do nome ou código sem distinguir maiúsculas de minúsculas. O filtro é aplicado antes do limite, e o JSON inclui `filters.q` quando há um termo preenchido.

A data e a hora informadas são locais. A aplicação usa o fuso contábil da empresa para filiais brasileiras e o fuso de Lisboa para filiais portuguesas. A resposta inclui o fuso e os instantes em UTC. O PostgreSQL resolve horas locais repetidas e a aplicação rejeita horas locais que não existem. A duração é expressa em minutos decorridos. A consulta de período inclui alocações que atravessam os limites das datas informadas.

O cancelamento libera a capacidade e preserva o registro original e a justificativa. Encerrar ou cancelar a ordem mantém a reserva agendada até que o planejador a cancele explicitamente. A agenda registra uma reserva de capacidade. Apontamento, liberação da produção e estoque seguem seus fluxos próprios.

A gravação de novas reservas, a sugestão e a simulação rejeitam etapas já encerradas, mesmo quando a ordem ainda está liberada. As reservas anteriores seguem disponíveis para conferência e cancelamento.

`GET /api/planning/schedule/export` baixa a página da agenda em JSON versionado. Informe `from` e `to` em datas locais inclusivas e, se necessário, `resourceId`. O arquivo registra os filtros, o fuso e as alocações agendadas e canceladas. O download consulta novamente a agenda com as mesmas permissões de leitura da filial.

A consulta e o JSON também aceitam filtros combináveis por UUID da ordem (`orderId`), SKU completo (`sku`) e situação do horário (`status=SCHEDULED|CANCELLED`). O recorte é aplicado antes do limite.

A agenda ordena por instante inicial e UUID do horário. O limite padrão é de 200 e `limit` aceita valores de 1 a 200. Se houver mais registros, a resposta retorna `truncated: true` e `nextCursor`. Envie esse valor como `cursor` com os mesmos filtros para continuar. O cursor deve identificar um horário da própria filial. O painel mantém a seleção ao navegar e baixar a página atual.

Com `summary=1`, a agenda e o JSON incluem contagens de horários agendados e cancelados e minutos reservados, no total e por recurso. Os indicadores consideram todo o recorte filtrado, antes do cursor. Os minutos correspondem à duração decorrida de horários ativos dentro do intervalo local consultado. Horários cancelados entram apenas na contagem e os valores numéricos são enviados como texto.

Use `asOf=AAAA-MM-DD` para reconstituir a agenda registrada ao fim dessa data em UTC. Reservas criadas depois do corte ficam fora do recorte. Cancelamentos posteriores deixam a reserva agendada na visão histórica, com os dados do cancelamento vazios. O filtro de situação e o resumo usam a situação na data de corte. Os filtros `from` e `to` continuam indicando os dias do planejamento no fuso da filial.

Use `cancelledFrom` e `cancelledTo` para selecionar a data do cancelamento, com limites inclusivos no fuso da filial. Cada limite é opcional. O intervalo da agenda continua delimitando as datas do horário reservado, e `asOf` mantém fora do resultado os cancelamentos ocorridos após seu corte UTC. O resumo, a paginação e a exportação aplicam o mesmo recorte.

Use `stepSequence` (de 1 a 50) para selecionar a posição da etapa no roteiro. `stepDescription` busca um trecho literal da descrição registrada na reserva, sem distinção entre maiúsculas e minúsculas. Os filtros podem ser combinados e valem para o resumo e o download. Use um cursor da mesma seleção ao avançar.

### Sugestão de horário

A consulta recebe `orderId`, `stepSequence`, até 12 `resourceIds` da filial, datas inclusivas `from` e `to`, horários locais `dayStartsAt` e `dayEndsAt` e duração em `minutes`. A janela vale para cada dia do intervalo, incluindo fins de semana, e cobre até 31 datas. A consulta exige uma etapa sem reserva ativa em uma ordem em rascunho ou liberada.

A sugestão escolhe o primeiro horário local válido que comporte a duração informada, considerando a ocupação da ordem e dos recursos candidatos. Empates entre recursos seguem a ordem de código. A resposta informa o recurso, a data e a hora locais e os instantes em UTC. Um resultado vazio indica que nenhum intervalo atende aos filtros. A reserva depende de uma solicitação explícita à agenda, que verifica novamente os conflitos no momento da gravação.

### Simulação de várias etapas

`/api/planning/schedule/simulation` recebe a mesma janela e lista de recursos, com `requests` contendo de 1 a 12 pares distintos de `orderId` e `stepSequence`, cada um com seus `minutes`. A sequência da lista é a prioridade. Cada intervalo sugerido ocupa virtualmente a ordem e o recurso para as próximas etapas da simulação. Uma etapa sem intervalo retorna `suggestion: null`, e as demais continuam a ser analisadas.

A consulta exige etapas de ordens em rascunho ou liberadas e recusa uma etapa já reservada na agenda. O cálculo usa uma única leitura transacional e não cria reservas. A confirmação de um horário ocorre pela agenda e verifica novamente a disponibilidade.

### Calendário operacional

A gerência de manufatura registra, com justificativa, uma janela local de funcionamento ou o fechamento de um recurso em uma data. Também pode registrar o padrão de um dia da semana a partir de uma data local de vigência. O dia semanal usa numeração ISO, de segunda-feira (1) a domingo (7). Cada alteração preserva a revisão anterior.

A agenda usa primeiro a configuração explícita da data, inclusive quando ela libera um recurso fechado no padrão semanal. Em sua ausência, seleciona a regra semanal mais recente com vigência iniciada para aquele dia da semana. Datas sem configuração seguem a janela da consulta e as alocações existentes. Uma janela semanal com limite inexistente por mudança do relógio local bloqueia a data até que a equipe cadastre uma exceção diária válida.

`GET /api/planning/resource-calendar/export` baixa em JSON versionado as datas configuradas do recurso no período selecionado. O arquivo preserva o fuso horário, os filtros aplicados, a revisão vigente de cada data e a autoria. O download aplica as mesmas permissões e limites de intervalo da consulta diária.

`GET /api/planning/resource-calendar/weekly/export?resourceId=...` baixa em JSON versionado as regras semanais do recurso selecionado. O arquivo preserva o fuso horário, as datas de início de vigência, as revisões com autoria e justificativa e o indicador de truncamento após 100 registros. A exportação usa as mesmas permissões da consulta semanal.

A consulta semanal e seu JSON aceitam `weekday` de 1 a 7 e `limit` de 1 a 100. Com paginação, `total` conta todas as revisões do recorte antes do cursor, e `nextCursor` permite continuar com os mesmos filtros. A ordem é pela vigência mais recente, dia da semana crescente e revisão mais recente. O painel exibe 25 regras por página e preserva a seleção na exportação.

As sugestões e a simulação intersectam a janela solicitada com a disponibilidade do recurso. A reserva verifica cada data atravessada pela alocação. Uma mudança de calendário que conflita com uma reserva ativa exige cancelar ou reagendar a reserva antes da mudança. A simulação de capacidade total por turno continua disponível para cenários que agregam capacidade sem informar recursos.

## Previsão de demanda por SKU

O planejamento e a gerência de manufatura podem consultar a projeção do mês seguinte ao recorte informado. O histórico usa de 1 a 12 meses completos no fuso da filial. Cada mês mostra as quantidades efetivamente expedidas em vendas, inclusive zero. O total bruto é dividido pela quantidade de meses e arredondado para cima até a unidade inteira. Quando nenhum item do SKU foi expedido no recorte, a consulta indica ausência de dados e a projeção fica em branco.

O cálculo mede a saída física registrada. Pedidos em aberto, devoluções e movimentos internos ficam fora da série. A consulta apresenta as quantidades como texto decimal para preservar a precisão e não grava pedidos, movimentações ou parâmetros de planejamento.

`GET /api/planning/demand-forecast` oferece o método `SEASONAL_MONTHLY_SHIPMENTS` via `method`, com `years` de 2 a 5 e padrão de 3. A comparação usa somente o mês correspondente ao mês projetado em anos anteriores. Cada competência sem expedição registrada aparece com `shippedQuantity: null`, pois a base operacional não distingue ausência de demanda de falta de histórico nesses recortes. O cálculo usa a média das competências observadas, arredondada para cima, e exige ao menos duas. `usablePeriods` informa a quantidade de competências usadas. Com menos de duas, o estado é `INSUFFICIENT_HISTORY` e a projeção fica em branco. O método padrão `MEAN_MONTHLY_SHIPMENTS` continua usando `months` consecutivos, com as mesmas regras de preenchimento do histórico.

`GET /api/planning/demand-forecast/export` baixa a previsão para o SKU em JSON com `schemaVersion` e `forecast`. O download usa os filtros da última consulta concluída e recalcula a previsão com os movimentos disponíveis na filial. As quantidades em texto, o fuso e os períodos sem dados mantêm o formato da consulta.

A opção **Comparar com o estoque atual da filial** usa `coverage=1` na consulta e na exportação. O objeto `stockCoverage` mostra o estoque físico, reservado e disponível no instante UTC indicado por `observedAt`, independentemente da competência escolhida. O cálculo compara a previsão com o estoque físico menos as reservas e informa o déficit em unidades, com valor zero quando há cobertura. Usa a posição atual, mesmo para uma competência histórica, e exclui entradas futuras. Com `NO_FORECAST` o déficit fica nulo. Com `NO_STOCK_POSITION` os saldos e o déficit ficam nulos. Cada consulta ou download lê a posição novamente.

`GET /api/planning/demand-forecast/backtest` avalia o método escolhido para um SKU da filial. `throughMonth` é o último mês avaliado e deve estar completo no fuso da filial. `evaluationMonths` controla quantos meses consecutivos avaliar, de 1 a 12, com padrão de 6. A previsão de cada mês só usa movimentos com data de ocorrência anterior ao início desse mês. A comparação usa as expedições registradas atualmente no razão de estoque, de modo que apontamentos retroativos podem alterar a avaliação.

A diferença de cada comparação é a previsão menos a quantidade expedida. O resumo soma os valores absolutos e as diferenças com sinal. Quantidades e somas usam inteiros textuais. Meses sem expedição registrada ou sem estimativa ficam fora desses totais, com a situação indicada na resposta.

Com `includeTraining=true`, cada linha inclui `training` com as competências anteriores consultadas, as quantidades, o total e a quantidade de competências usadas. Na média móvel, um mês sem expedição entra com zero. No método sazonal, uma competência sem dados aparece com quantidade nula e fica fora da média. O painel permite abrir essas evidências por mês e usa o mesmo parâmetro no JSON.

A opção **Comparar os dois métodos** consulta `GET /api/planning/demand-forecast/backtest/comparison` com `sku`, `throughMonth`, `evaluationMonths`, `months` e `years`. As duas avaliações usam a mesma fotografia das expedições. A soma dos erros absolutos considera somente os meses com expedição observada e previsão pelos dois métodos. O relatório indica menor erro, empate ou ausência de meses comparáveis e lista as competências incluídas. A rota `/comparison/export` baixa o mesmo cálculo em JSON versionado.

O parâmetro opcional `minComparableMonths` exige um mínimo de competências em comum para emitir uma preferência ou declarar empate. Aceita de 1 até `evaluationMonths`. Quando há competências comparáveis abaixo do mínimo, o resumo retorna `INSUFFICIENT_COMMON_MONTHS`, preservando os cálculos e as linhas da comparação.

`metrics=1` inclui `relativeErrors`. O erro absoluto ponderado divide a soma dos erros absolutos pelo volume expedido nos meses comparáveis. O viés divide a soma das diferenças com sinal pelo mesmo volume, com valores negativos para subestimação. Os percentuais usam texto com duas casas decimais e ficam nulos quando não há volume no recorte comum. O painel e o JSON registram o volume usado no cálculo.

`GET /api/planning/demand-forecast/backtest/export` recalcula a avaliação com os mesmos parâmetros e permissões da consulta e baixa o JSON com `schemaVersion` e `backtest`. A tela usa os parâmetros da última avaliação concluída. As quantidades, as lacunas e os totais preservam os formatos da consulta.
