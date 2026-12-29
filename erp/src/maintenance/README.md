# Manutenção

## Cadastro de ativos de manutenção

Planejadores e técnicos consultam os ativos da empresa e filial atuais, em páginas de até 100 registros ordenados por código. `GET /api/maintenance/assets/export` baixa a página consultada como `ativos-manutencao.json`. O arquivo contém `schemaVersion: 1`, `filters.cursor` normalizado, `assets` e `nextCursor`. O painel envia o cursor da página exibida e a rota consulta os dados novamente no momento do download, com as mesmas permissões da listagem.

A consulta e a exportação aceitam `q` para buscar um trecho literal do nome ou código, sem distinção entre maiúsculas e minúsculas. O filtro é aplicado antes do limite e pode ser combinado com `cursor`. O arquivo inclui `filters.q` quando o termo normalizado está preenchido.

## Cadastro de ordens

`GET /api/maintenance/orders` aceita `status` com os valores `REQUESTED`, `IN_PROGRESS`, `COMPLETED` e `CANCELLED`. A situação pode ser combinada com `assetCode` e com o `cursor` da página anterior. Planejadores e técnicos consultam até 100 ordens por página, no escopo da empresa e da filial.

`GET /api/maintenance/orders/export` baixa a página do cadastro em JSON com `schemaVersion: 1`, os filtros aplicados, `workOrders` e `nextCursor`. A exportação usa as mesmas permissões, filtros e ordenação da consulta e reflete o cadastro no momento do download.

Use `completionStatus=ALL|ON_TIME|LATE|NO_DEADLINE` para consultar ordens concluídas e classificar o horário da conclusão em relação ao prazo cadastrado. Uma conclusão exatamente no prazo é `ON_TIME`. A consulta e o JSON informam a classificação por ordem e o total do recorte antes do cursor.

`GET /api/maintenance/orders/:id/export` baixa o dossiê JSON da ordem da filial com `schemaVersion: 1` e os dados do detalhe. O histórico inclui situação anterior e posterior, autoria, horário e justificativa registrada em cada transição.

O painel de histórico, a consulta `GET /api/maintenance/orders/:id` e o respectivo dossiê aceitam `asOf=AAAA-MM-DD` para consultar a situação da ordem até o fim do dia UTC. O recorte inclui as transições que já ocorreram, com autoria e justificativa, e recompõe a situação e os campos de início e encerramento. Se a ordem ainda não havia sido solicitada, a consulta retorna 404.

Use `orderActions=1` na ordem ou no dossiê para conferir as opções de início sem indisponibilidade, início com indisponibilidade, conclusão e cancelamento. O painel usa o diagnóstico de perfil, autoria, estado e indisponibilidade concorrente para oferecer os comandos. Cada execução revalida a situação sob as travas da ordem e do ativo. O histórico mantém as ações bloqueadas.

## Fila de ordens abertas

`GET /api/maintenance/orders/worklist` lista ordens solicitadas e em andamento da filial para planejamento e manutenção. A fila ordena primeiro as indisponibilidades ativas, depois as demais ordens em andamento e, por fim, as solicitadas. Em cada grupo, a solicitação mais antiga aparece primeiro. A consulta aceita os filtros `type`, `priority` e `assetCode` para o código completo do ativo, além de `limit` entre 1 e 100 e `cursor` retornado na página anterior. A data prevista exibida vem do cadastro da ordem.

`GET /api/maintenance/downtime` apresenta o histórico de indisponibilidade da filial para planejamento e manutenção. `from` e `to` definem dias inclusivos em UTC e `assetCode` restringe o recorte a um equipamento. O relatório soma apenas a parte dos intervalos que coincide com o recorte, incluindo ordens abertas e canceladas após iniciarem uma indisponibilidade. Cada duração e o total são expressos como texto decimal em segundos. O total abrange o recorte completo antes da paginação e soma os tempos dos equipamentos quando mais de um está selecionado. A resposta informa `filters.observedAt`, que pode ser reenviado junto a `cursor` e aos demais filtros para manter o instante de apuração. Use `download=1` para obter a página em JSON versionado.

Use `status=IN_PROGRESS|COMPLETED|CANCELLED` para selecionar a situação no instante da apuração. `minDurationMinutes` aceita de 0 a 5.256.000 minutos completos e compara com a duração efetiva dentro da janela UTC, incluindo o limite exato. Os filtros do painel e do JSON são combináveis e entram no cálculo dos totais antes da paginação.

Use `summarizeByAsset=1` em `/api/maintenance/downtime` para incluir `assetSummary` na consulta e no download. Cada ativo traz a contagem de ordens e o total de segundos de indisponibilidade em todo o recorte filtrado. Os ativos aparecem em ordem decrescente de duração, com desempate pelo código. O painel mantém a seleção durante a paginação.

O painel permite baixar a página consultada em `GET /api/maintenance/orders/worklist/export`. O JSON com `schemaVersion: 1` aplica as mesmas permissões, filtros, ordenação e limite de página. O arquivo reflete os dados da fila no momento do download e inclui `nextCursor` quando há mais ordens.

`requestedFrom` e `requestedTo` filtram pela data de solicitação em UTC, no formato `AAAA-MM-DD`, com limites inclusivos. Cada limite pode ser usado separadamente. A janela afeta a fila e seus totais antes do cursor e aparece em `filters` no JSON quando informada.

O filtro `deadlineStatus` aceita `OVERDUE`, `SCHEDULED` ou `NO_DEADLINE`. A consulta compara o instante do prazo cadastrado com o instante da leitura e classifica somente ordens abertas. O resumo agrupa por prioridade e inclui a quantidade exata de ordens, vencidas e sem prazo, e o horário da solicitação mais antiga. Os totais cobrem todo o recorte filtrado antes do cursor, inclusive no download.

Use `minOverdueHours` para selecionar ordens vencidas pelo mínimo de horas completas de atraso. O painel e o JSON mostram `overdueHours` por ordem e `maxOverdueHours` por prioridade como textos decimais. O maior atraso considera todo o recorte antes do cursor. O valor `0` seleciona todas as ordens já vencidas, inclusive as que passaram do prazo há menos de uma hora.

## Planos preventivos

O planejador cadastra um plano para um ativo da filial com resumo do serviço, primeira data e intervalo em dias corridos. Planejadores e técnicos da filial consultam planos e o histórico. A consulta de detalhe mostra até 100 eventos e indica quando há registros mais antigos.

`GET /api/maintenance/plans` aceita `status=ACTIVE` ou `status=PAUSED` junto com `cursor`. A paginação aplica a situação antes do limite de 100 planos.

`GET /api/maintenance/plans/export` baixa uma página do cadastro em JSON com `schemaVersion: 1`, `filters.cursor`, `plans` e `nextCursor`. Quando informado, `filters.status` identifica a situação aplicada. A consulta usa as permissões da listagem e os filtros da página exibida no painel. Os dados são consultados novamente no momento do download.

A consulta e o JSON também aceitam código exato do ativo (`assetCode`) e limites inclusivos da data do próximo vencimento (`dueFrom` e `dueTo`). Os filtros são combináveis e se aplicam antes do limite. `GET /api/maintenance/plans/:id/export` baixa o dossiê individual do plano, com seu histórico de eventos, autoria, justificativas, identificadores das ordens geradas e o indicador de truncamento.

A data de vencimento segue o fuso definido na criação. Filiais de Portugal usam Europe/Lisbon. As outras seguem o fuso da política contábil da empresa, com America/Sao_Paulo para filiais brasileiras sem política e UTC para as demais. A ordem gerada vence na meia-noite local da data prevista, convertida para UTC.

O planejador informa a versão atual e a justificativa para pausar, retomar ou gerar uma ordem preventiva. Cada comando de geração cria uma ordem solicitada para a ocorrência vencida mais antiga e avança o plano a partir dessa data. Pausa e retomada preservam a data prevista. Ocorrências acumuladas são tratadas uma por vez. A geração acontece apenas mediante comando. Um técnico pode iniciar a ordem pelos controles existentes.

O vínculo entre ocorrência e ordem, as datas, as versões e as justificativas ficam no histórico. Calendário de feriados e custo da manutenção permanecem pendentes.

`GET /api/maintenance/plans/deadlines` reúne a próxima ocorrência de cada plano ativo e as ocorrências com ordens ainda solicitadas ou em execução, inclusive quando o plano foi pausado depois da geração. A janela de 30 dias pode ser alterada com `days` (1 a 90). Os vencimentos anteriores continuam na fila enquanto estiverem pendentes. A consulta usa a data corrente no fuso registrado em cada plano e limita a resposta às 100 primeiras ocorrências por urgência.

O painel oferece o download em `GET /api/maintenance/plans/deadlines/export` com a janela de dias da última consulta bem-sucedida. O arquivo JSON inclui `schemaVersion: 1` e usa as mesmas permissões, ordenação e indicação de truncamento. Os prazos e as ordens são consultados novamente no momento do download.

A fila de prazos combina o código completo do ativo (`assetCode`), a situação do prazo (`deadlineStatus=OVERDUE|DUE_TODAY|UPCOMING`) e a situação da ordem (`orderStatus=TO_GENERATE|REQUESTED|IN_PROGRESS`). Os filtros são aplicados antes do limite, considerando a data local do plano. Quando preenchidos, aparecem no JSON em `filters`.

Use `minOverdueDays` de 1 a 36500 para selecionar ocorrências abertas com pelo menos esse número de dias corridos de atraso. O painel mostra o atraso entre a data de vencimento e o dia atual no fuso do plano, tanto na próxima ocorrência a gerar quanto na ordem ainda aberta. O filtro pode ser combinado com os demais e se aplica aos totais e às páginas.

O painel pagina por data de vencimento, UUID do plano e UUID da ordem. A lista e a exportação aceitam `limit` de 1 a 100 e o `cursor` fornecido em `nextCursor`; o valor `none` no fim do cursor identifica uma ocorrência ainda a gerar. Os totais abrangem todo o recorte e a exportação contém a página selecionada. Consultas sem esses parâmetros mantêm a ordenação por dias até o prazo local.

Para planos ativos, a linha da próxima ocorrência mostra quantas ordens ainda precisam ser geradas até hoje (`dueToGenerate`) e até o fim do horizonte (`toGenerateThrough`). Ambos os limites incluem o último dia e usam o intervalo registrado no plano. O segundo valor já inclui o primeiro. Ordens geradas entram nas contagens de solicitadas e em execução, inclusive se o plano estiver pausado. O resumo `totals` usa contagens decimais exatas de todo o recorte filtrado, antes do limite, no painel e no JSON.

`GET /api/maintenance/plans/coverage` conta ativos cadastrados na filial que têm plano ativo, que só têm planos pausados ou que ainda não têm plano. `status` filtra a lista de ativos, com `ACTIVE_PLAN`, `PAUSED_ONLY` ou `NO_PLAN`. O filtro e o `limit` opcional de 1 a 100 preservam os totais da filial. A menor data persistida vem dos planos ativos e pode estar vencida. A indicação de prazo usa o fuso de cada plano e cobre somente as próximas ocorrências preventivas ainda a gerar.

O painel baixa essa cobertura em `GET /api/maintenance/plans/coverage/export`. O JSON versionado inclui os filtros efetivos, os totais exatos da filial e o indicador de truncamento. O download consulta os dados vigentes com os filtros da última consulta do painel e aplica as mesmas permissões.

Use `dueWithinDays` de 0 a 365 para selecionar ativos com pelo menos um plano ativo até o fim do horizonte, incluindo prazos já vencidos. Cada prazo é comparado à data local do plano. A consulta mostra quantos planos do ativo entram no horizonte e aplica o filtro antes da paginação. O resumo de cobertura abrange todos os ativos da filial.

`dueOnly=1` foca os ativos com pelo menos um plano ativo cuja próxima ocorrência já pode ser gerada. `filteredCount` conta os ativos do recorte inteiro antes do limite e do cursor. Envie `nextCursor` como `cursor` com os mesmos filtros para avançar por código de ativo no painel e no JSON.

## Peças de manutenção

O planejador reserva uma quantidade inteira de um produto ativo para cada lançamento de uma ordem aberta. O saldo disponível para outras operações diminui pela reserva. O técnico registra o consumo da reserva inteira durante a execução, baixando a quantidade física e a reserva em uma única transação. O planejador pode liberar peças ainda reservadas enquanto a ordem estiver aberta.

Ao concluir ou cancelar a ordem, o sistema libera todas as reservas que sobraram. As baixas já registradas ficam no histórico. Autor, data e justificativa acompanham a reserva e a decisão. Compras, vendas e manutenção compartilham a posição de estoque da filial. O custeio das peças continua pendente.

`GET /api/maintenance/orders/:id/parts/export` baixa o histórico de peças por ordem em JSON com `schemaVersion: 1`, `orderId`, `parts` e `truncated`. O arquivo usa a consulta de até 100 registros, com prioridade para as reservas, e mantém o escopo da filial e os perfis de planejamento e execução de manutenção. Inclui as quantidades, situações, autoria, datas e justificativas de cada registro.

A consulta e a exportação aceitam o parâmetro opcional `status` (`RESERVED`, `CONSUMED` ou `RELEASED`). O filtro é aplicado antes do limite e, quando informado, consta em `filters.status` no arquivo. O histórico de estornos permanece disponível no painel da ordem.

## Vínculo patrimonial

O planejador de manutenção solicita a associação entre um ativo operacional e um bem patrimonial ativo da mesma filial. A gerência patrimonial decide com justificativa e identidade diferente. A aprovação exige que ambos ainda estejam disponíveis para associação. Cada equipamento e cada bem podem participar de um único vínculo atual.

A desassociação segue a mesma revisão e preserva todas as solicitações e decisões anteriores. A baixa patrimonial mantém a associação visível, com a situação atual do bem, até a equipe aprovar sua desassociação. A depreciação, o cadastro operacional e as ordens de manutenção seguem seus próprios fluxos.

`GET /api/maintenance/asset-links/export` baixa a consulta em JSON versionado. O parâmetro opcional `assetCode` usa o mesmo código exato da consulta. A consulta e a exportação aceitam o filtro opcional `status` (`PENDING`, `APPROVED` ou `REJECTED`), aplicado às solicitações antes do limite. Os vínculos vigentes seguem o recorte por ativo. O arquivo reúne vínculos vigentes e solicitações com autoria, datas, justificativas e pareceres, com até 100 registros por lista e indicação de truncamento. O download consulta o estado vigente, com os mesmos perfis e escopo da filial.

## Estorno de peças consumidas

O planejamento solicita estorno integral ou parcial de peça com consumo confirmado no estoque. O registro exige quantidade, justificativa e referência da conferência física. A controladoria independente revisa a devolução inclusive após o encerramento da ordem. A aprovação recompõe o saldo genérico na mesma filial e preserva o consumo original, os pareceres e o vínculo com cada movimentação de retorno. A soma das aprovações fica limitada à quantidade consumida. Uma rejeição permite uma nova solicitação.

O procedimento registra somente o retorno físico. Custos e lançamentos contábeis da manutenção seguem a política do módulo financeiro.

A fila da controladoria, `GET /api/maintenance/part-reversals`, aceita `status=PENDING`, `APPROVED` ou `REJECTED`, o UUID da ordem em `orderId` e o SKU completo em `sku`. Os filtros mantêm o escopo da filial e se aplicam antes da paginação. A consulta apresenta as pendências primeiro e ordena cada grupo pelos registros mais recentes.

Use `limit` de 1 a 100 e envie `nextCursor` como `cursor` com os mesmos filtros para navegar. `total` informa o número de solicitações no recorte consultado antes da paginação. Sem os novos parâmetros, a API mantém o limite de 100 solicitações e o indicador de truncamento. O download em `GET /api/maintenance/part-reversals/export` retorna JSON versionado com os filtros e a página da última consulta.

O filtro `asOf` reconstitui a fila ao fim do dia UTC. Solicitações posteriores ficam fora do recorte e pareceres posteriores permanecem pendentes na consulta histórica. O painel histórico oferece consulta e exportação e mantém os totais e o cursor do mesmo recorte.

## Conferência para custeio de peças

A consulta por ordem e SKU apresenta o consumo de peças, os estornos aprovados e a quantidade líquida. Cada consumo e estorno é conferido com o movimento de estoque de origem. As quantidades são inteiros textuais e solicitações rejeitadas ou pendentes ficam fora do cálculo. Divergências de quantidade, vínculo, SKU ou reserva exigem conferência antes do custeio.

Consumos líquidos com movimentos conferidos aparecem como pendentes de base de custo. A consulta é somente leitura e preserva as quantidades e lançamentos existentes.

Na conferência, **Movimentos de SKU** abre os vínculos individuais de consumo e estorno aprovado. `GET /api/maintenance/orders/:id/part-cost-evidence/movements?sku=<codigo>` exige o SKU completo e lista até 100 operações. Cada operação informa a origem, o identificador da reserva, as variações esperadas no saldo físico e na reserva e os movimentos registrados. A situação identifica ausência, multiplicidade, divergência de SKU ou quantidade e conferência bem-sucedida. Mais de 20 movimentos vinculados à mesma operação aparecem com a contagem total e indicação de truncamento.

O painel usa `scope=with-reservations` na trilha e na exportação para incluir o movimento que criou a reserva junto com consumo e estorno aprovado. `GET /api/maintenance/orders/:id/part-cost-evidence/reservations` resume por SKU a quantidade originalmente reservada e a distribuição entre reserva em aberto, liberada e consumida. Cada reserva original espera um movimento com variação zero no saldo físico e aumento da reserva igual à quantidade registrada. O total de divergências verifica a criação da reserva. As quantidades liberadas são obtidas do estado de cada reserva. O mesmo resumo é baixado em JSON com `download=1`, inclusive para ordens sem consumo.

`GET /api/maintenance/orders/:id/part-cost-evidence/releases` confronta o total marcado como liberado por SKU com os movimentos manuais vinculados à reserva e os movimentos agregados vinculados ao encerramento ou cancelamento da ordem. A diferença corresponde ao total dos movimentos menos a quantidade liberada no registro da ordem. A consulta verifica alterações no saldo físico, vínculos manuais inconsistentes, quantidade, duplicidade e movimentos ausentes ou inesperados. O painel exibe as duas origens e baixa o mesmo recorte com `download=1`. O movimento agregado confirma o SKU da ordem, sem atribuição individual às reservas.

Use `nextCursor` como `cursor` para consultar a próxima página. A rota correspondente em `/movements/export` baixa a página em JSON com versão de esquema, SKU e cursor consultados, IDs de movimentos e quantidades exatas em texto. Os dados vêm da mesma consulta e seguem as permissões da conferência e o escopo da empresa e da filial.

`status` seleciona operações conferidas (`MATCHED`), sem movimento (`MISSING`), com múltiplos movimentos (`MULTIPLE`) ou divergentes (`MISMATCH`) antes da paginação. Quando o filtro é usado, `summary` mantém as contagens de todas as situações no escopo do SKU e `filteredCount` informa a contagem da situação consultada, antes do cursor. O painel mantém o filtro na próxima página e no download.

## Base interna de custo de peças

Após concluir a ordem, o planejador pode propor uma base de custo unitário documentada para um SKU com consumo líquido positivo e conciliado. A proposta congela a quantidade e calcula o valor exato em unidades monetárias mínimas. A controladoria revisa a proposta de forma independente; a aprovação revalida o consumo antes de registrar a decisão.

O histórico distingue a base vigente de uma quantidade alterada por estorno ou de movimentos divergentes. A apuração é interna, preserva a base original e dispensa lançamentos contábeis. Um SKU com nova quantidade líquida conciliada pode receber outra proposta.

A controladoria pode filtrar `GET /api/maintenance/part-cost-basis` por `status=PENDING`, `APPROVED`, `REJECTED` ou `ALL`. Sem filtro, a fila mostra as propostas pendentes. A consulta aplica a situação antes do limite de 100 registros e mantém a ordem de criação e o escopo da filial.

`GET /api/maintenance/part-cost-basis/export` baixa esse mesmo recorte em JSON versionado. O arquivo registra a situação aplicada, sinaliza truncamento e preserva as quantidades e os valores em unidades monetárias mínimas como texto.

A fila aceita filtros combináveis por `orderId`, `sku` completo e `currency`. Use `nextCursor` como `cursor` para avançar em ordem de registro, com desempate pelo UUID da base. O cursor deve pertencer à mesma filial. O parâmetro `limit` aceita de 1 a 100 registros e o painel exporta a página exibida com os filtros vigentes.

Use `asOf=AAAA-MM-DD` para consultar as bases de custo registradas até o fim da data em UTC. A fila e a exportação aplicam o filtro de situação ao estado reconstruído. Bases com parecer posterior aparecem como pendentes, sem os dados desse parecer. O cursor precisa apontar para uma base visível no corte. O painel histórico oferece somente consulta e download.

## Prévia contábil de peças

`GET /api/maintenance/orders/:id/part-posting-preview` reúne movimentos e bases aprovadas na mesma leitura consistente. A prévia por SKU exibe quantidades consumidas, estornadas e líquidas, junto à evidência e aos valores inteiros exatos da última base aprovada. Uma base vigente e positiva permite indicar débito de despesa de manutenção e crédito de valor de estoque, com valores iguais na moeda da base. A situação `MAPPING_REQUIRED` pede a definição das contas.

Consumos divergentes, bases ausentes ou desatualizadas e custos iguais a zero aparecem sem partidas indicativas. A consulta preserva o saldo e o razão.

## Mapeamento de contas para a prévia de peças

`GET /api/maintenance/part-account-mappings` aceita `status=PENDING`, `APPROVED` ou `REJECTED` e `currency` com o código completo da moeda. A consulta sem filtros inclui todas as situações e moedas da filial. Use `limit` de 1 a 100 e envie `nextCursor` como `cursor` na próxima página. O cursor usa o UUID do mapeamento e a ordenação segue a sequência de registro, dos mais recentes aos mais antigos. Com `limit` ou `cursor`, `filteredCount` informa como texto o total de registros no recorte, incluindo as demais páginas.

`GET /api/maintenance/part-account-mappings/export` exporta a mesma página e respeita as permissões da filial. O JSON versionado inclui os filtros aplicados, os mapeamentos e os dados de paginação.

Com `asOf`, a consulta e o JSON reconstituem a situação dos mapeamentos ao fim da data UTC. As propostas posteriores ao corte ficam fora do recorte e os pareceres posteriores ficam pendentes. O campo `latestApproved` identifica a aprovação mais recente disponível por moeda no corte, pela ordem de registro. O painel oferece somente consulta no recorte histórico.

A gerência contábil propõe os códigos por filial e moeda. O débito exige conta postável e ativa de despesa e o crédito exige conta postável e ativa de ativo. A controladoria revisa a proposta, com identidade distinta de quem a criou. A aprovação mais recente passa a compor a prévia vigente. Se uma conta ficar indisponível, a prévia sinaliza a invalidação e omite partidas até a regularização.

A competência indicativa usa a data persistida de conclusão da ordem (`finished_at`) convertida pelo fuso da política contábil da empresa, como na apuração do razão. A prévia distingue competência aberta, fechada e sem registro, além de ordem sem conclusão ou política ausente. O período e o mapeamento são consultados na mesma leitura. As partidas permanecem indicativas e a efetivação no razão segue pendente.

## Propostas contábeis de peças

O planejamento de manutenção registra uma proposta por SKU em `POST /api/maintenance/orders/:id/part-posting-drafts`, com justificativa. A ordem precisa estar concluída, com consumo líquido positivo e conciliado, base de custo aprovada e vigente, contas válidas no mapeamento aprovado e competência cadastrada e aberta. O registro preserva a data, as quantidades, a evidência, a moeda, os valores exatos e as duas partidas.

A controladoria consulta `GET /api/maintenance/part-posting-drafts` e decide em `POST /api/maintenance/orders/:id/part-posting-drafts/:draftId/review`. A decisão exige outra identidade e justificativa. A aprovação confere novamente a proposta contra os dados vigentes. A rejeição encerra propostas desatualizadas. A consulta por ordem sinaliza quando os dados mudaram, com o histórico da decisão preservado. O lançamento no razão ocorrerá em etapa própria.

Na fila, **Conferir proposta** compara a evidência original com o estado da competência, do consumo conciliado, da base e das contas no momento da consulta. A tela oferece rejeição para pendências desatualizadas e apresenta o histórico de propostas da mesma ordem. A controladoria também pode consultar uma ordem pelo identificador completo após a saída da fila. `GET /api/maintenance/orders/:id/part-posting-drafts?draftId=<uuid>` retorna a proposta selecionada e a evidência atual no escopo da ordem, mesmo quando a proposta antecede as 100 mais recentes do histórico.

O painel baixa a fila em JSON por `GET /api/maintenance/part-posting-drafts/export`. O arquivo registra a situação consultada, as propostas na mesma ordem da listagem e a indicação de truncamento. A exportação mantém o escopo da filial, a autorização da controladoria e os valores exatos da evidência congelada.

A fila e a exportação aceitam `limit` de 1 a 100. Use o valor de `nextCursor` como `cursor` para avançar pela data de criação e pelo UUID. `filteredCount` totaliza as propostas que correspondem aos filtros antes da paginação. O cursor usa a data de criação original e pode continuar mesmo se a proposta que encerrou a página tiver sido revisada. A fila reflete as situações vigentes a cada consulta.

`valuationStatus=UNDECLARED|PENDING|APPROVED|REJECTED` restringe o recorte pela situação da declaração de valoração mais recente da proposta. `ALL` inclui a situação por linha sem aplicar esse filtro. O painel e o JSON combinam essa seleção com a situação da proposta e os demais filtros, antes do total e da paginação.

Use `currency` para selecionar a moeda da base de custo congelada e `minCostMinor` ou `maxCostMinor` para definir uma faixa inclusiva de custo dessa proposta. Informe valores inteiros em texto, em unidades monetárias mínimas. A fila e o JSON aplicam o mesmo recorte antes do total e da paginação, inclusive com data de corte.

`asOf=AAAA-MM-DD` consulta as propostas registradas até o fim do dia informado em UTC. A fila reconstitui a situação da proposta e da última declaração registrada até o corte. Pareceres posteriores aparecem como pendentes no recorte, com autoria, motivo e horário da revisão omitidos. Os totais e o cursor usam o registro histórico, e a exportação inclui a data de corte. O painel histórico é somente leitura.

Os filtros `orderId` (UUID completo da ordem), `sku` (código completo da peça) e `period` (competência da data contábil congelada, em `AAAA-MM`) podem ser combinados com a situação. Tanto a consulta quanto o download aplicam os filtros antes do limite de 100 propostas.

A fila da filial aceita `status=PENDING|APPROVED|REJECTED|ALL` e aplica o filtro antes do limite de 100 propostas. Sem o parâmetro, lista as pendências. A lista por ordem mantém o histórico da ordem.

Para propostas aprovadas, a consulta detalhada inclui `postingReadiness` com a origem manual do custo, a referência da base e os impedimentos à contabilização. Uma competência fechada e uma alteração na evidência aparecem como impedimentos independentes. O piloto exige vínculo com a valoração oficial de estoque para avançar ao razão. O diagnóstico é somente leitura.

O painel permite baixar o diagnóstico em `GET /api/maintenance/orders/:id/part-posting-drafts/posting-readiness/export?draftId=<uuid>`. O arquivo JSON com `schemaVersion: 1` reúne a proposta aprovada, a evidência vigente e os impedimentos consultados no mesmo snapshot. O download aplica as permissões e o escopo da consulta detalhada, preserva os valores exatos e consulta a situação no momento do download.

`POST /api/maintenance/orders/:id/part-posting-drafts/:draftId/valuation-comparison` confere um cenário sintético contra a proposta aprovada no escopo da ordem. O corpo `valuation` informa `companyId`, `branchId`, `orderId`, `sku`, `currency`, `period`, `netQuantity`, `costMinor`, `basisEvidenceReference`, `valuationReference`, `validFrom` e, opcionalmente, `validThrough`. A quantidade líquida e o custo total em unidades monetárias mínimas usam strings inteiras decimais sem zeros à esquerda. As datas são inclusivas e a janela deve conter a data contábil congelada.

O resultado versionado informa os campos divergentes e o diagnóstico vigente da contabilização. Uma alteração da evidência vigente também aparece como divergência. Um período fechado continua como impedimento no diagnóstico. A consulta é somente leitura e o cenário informado não cria vínculo oficial de valoração, inclusive quando coincide com a proposta.

O planejamento pode registrar uma declaração documental em `POST /api/maintenance/orders/:id/part-posting-drafts/:draftId/valuation-declarations`, para uma proposta já aprovada. Envie `sku`, `currency`, `period`, `netQuantity`, `costMinor`, `basisEvidenceReference`, `valuationReference`, `validFrom`, `validThrough` opcional e `reason`. O servidor vincula empresa, filial e ordem à proposta, guarda os valores declarados com texto decimal exato e registra as divergências encontradas.

A controladoria decide em `POST /api/maintenance/orders/:id/part-posting-drafts/:draftId/valuation-declarations/:declarationId/review` com `decision` e `reason`. A aprovação exige outra pessoa, ausência de divergências, evidência vigente e competência aberta. Apenas uma declaração pendente ou aprovada pode existir por proposta. Uma rejeição permite nova declaração. A consulta do histórico e seu sufixo `/export` preservam declaração, autoria, decisão e diagnóstico da proposta. O diagnóstico mantém o impedimento de vínculo oficial de valoração de estoque.
