# Acompanhamento de transporte

O piloto registra o transporte interno de uma expedição já existente em Vendas. A expedição e o transportador pertencem ao âmbito da empresa e a expedição pertence à filial. O transportador precisa estar ativo como fornecedor para preparar e despachar. A seleção consulta apenas identificação interna e nome. O par venda e expedição identifica um único transporte.

O despacho inicia o andamento do transporte. Uma identidade distinta da preparação e do despacho registra ocorrência ou entrega, sempre com motivo. A ocorrência preserva o andamento do transporte. A entrega encerra este fluxo. Os eventos registram estado anterior e posterior, responsável, hora e tipo de ocorrência quando aplicável. Descreva ocorrências sem contactos ou moradas pessoais.

`createTransportRecord` e `actOnTransportRecord` devem receber um cliente PostgreSQL numa transação. `getTransportRecord` devolve o histórico. `listEligibleShipments`, `listTransportRecords` e `listTransportCarriers` devolvem até 100 registros. A migração `017-transport.sql` depende de Vendas e do cadastro mestre.

`GET /api/transport/records` aceita `status=READY`, `DISPATCHED` ou `DELIVERED`. O filtro é aplicado na filial antes do limite de 100 registros, em ordem da atualização mais recente. O parâmetro é opcional e a consulta sem filtro inclui todas as situações.

`GET /api/transport/records/export` usa as mesmas permissões, o mesmo filtro e os mesmos campos da listagem. O download JSON versionado contém a situação selecionada em `filters.status`, os registros e o indicador `truncated` quando o recorte ultrapassa 100 resultados.

A consulta e o JSON aceitam `carrierId` e `saleId` como UUIDs exatos da transportadora e da venda. Com `limit` de 1 a 100, mostram `total` antes da paginação e `nextCursor` para prosseguir com os mesmos filtros. A ordem usa a atualização mais recente e o UUID. O painel exibe até 50 transportes por página e baixa o recorte exibido.

Use `promisedFrom` e `promisedTo` para filtrar a data civil registrada como promessa de entrega. Cada limite é inclusivo, opcional e usa o formato AAAA-MM-DD. O filtro `promiseStatus` seleciona registros com prazo (`WITH_PROMISE`) ou sem prazo (`NO_PROMISE`). As datas excluem registros sem prazo e só podem ser combinadas com `WITH_PROMISE` ou com a situação do prazo em branco. A listagem, os totais e a exportação aplicam o mesmo recorte.

Use `asOf=AAAA-MM-DD` no cadastro, na exportação ou no histórico de um transporte para consultar a posição ao fim da data em UTC. O corte usa a data de registro do transporte, e o estado considera despacho e entrega ocorridos antes da meia-noite seguinte. A consulta omite autores, datas e eventos posteriores ao corte. A ordenação considera a última atualização visível, incluindo ocorrências. Na consulta histórica, filtros, totais e cursor usam essa mesma posição, e o painel exibe o histórico com o corte selecionado.

No cadastro de transportes, use `occurrenceType=DELAY|DAMAGE|DELIVERY_ATTEMPT|OTHER`, `occurrenceFrom` ou `occurrenceTo` para selecionar transportes com uma ocorrência que atenda a todos os filtros informados. As datas UTC são inclusivas e combinam com o corte histórico. O painel e a exportação aplicam o filtro antes da paginação e informam o total do recorte.

O módulo mantém o acompanhamento operacional. Emissão de CT-e ou MDF-e, cálculo oficial e pagamento de frete, cobrança, integração externa de comprovativos e cancelamento operacional do transporte individual permanecem pendentes.

## Cargas de transporte

Uma carga reúne de dois a trinta transportes prontos da mesma filial e transportadora ativa. O despachante registra referência e justificativa, e cada transporte pode pertencer a uma única carga ativa. A liberação confere novamente a situação de todos os transportes e a atividade da transportadora.

O painel e `GET /api/transport/loads` consultam as cargas no escopo da filial. O parâmetro opcional `status` aceita `DRAFT`, `RELEASED` e `CANCELLED`. `search` busca um trecho literal da referência ou do nome registrado da transportadora, sem distinção de maiúsculas. `shipmentId` busca o identificador exato da expedição e mantém todas as expedições da carga encontrada. Os filtros se combinam antes do limite de 100 cargas, e `truncated` indica se há mais registros no recorte.

`GET /api/transport/loads/export` baixa o cadastro da filial em JSON com `schemaVersion`, `filters`, `loads` e `truncated`. O download mantém as permissões, os filtros, a ordenação e o limite da consulta. O painel envia os filtros da última consulta concluída.

O cancelamento de um rascunho libera os vínculos para nova montagem. A carga já liberada pode ser cancelada enquanto todos os seus transportes permanecem prontos. O histórico conserva transportes, responsáveis, datas e motivos.

A carga organiza a operação interna. Despacho, ocorrências e entrega de cada expedição seguem o fluxo de transporte existente. Emissão fiscal e contabilização de frete seguem pendentes.

## Estimativas de frete

O despachante informa moeda, tarifa fixa, distância inteira em quilômetros, tarifa por quilômetro, pedágios, adicionais e justificativa. Valores monetários usam unidades mínimas e são recebidos como números inteiros seguros ou strings de dígitos. Use zero nos componentes que não se aplicam. O total soma tarifa fixa, distância multiplicada pela tarifa por quilômetro, pedágios e adicionais. A consulta retorna os valores monetários como strings de dígitos para manter a precisão.

Cada estimativa registra a situação da carga, a transportadora e as expedições no momento da criação. Um recebedor distinto do despachante aprova ou rejeita a revisão. A próxima estimativa só pode ser criada depois da decisão da anterior. Uma carga cancelada conserva suas estimativas e permite rejeitar a revisão pendente.

`/api/transport/loads/:id/freight-estimates` lista até 100 revisões ou registra a próxima estimativa. `/api/transport/loads/:id/freight-estimates/:estimateId/review` registra a decisão. A aprovação confirma uma estimativa interna. Emissão fiscal, contabilização e pagamento seguem seus fluxos próprios.

`GET /api/transport/loads/:id/freight-estimates` aceita `status=DRAFT|APPROVED|REJECTED` antes do limite da lista. `GET /api/transport/loads/:id/freight-estimates/export` baixa o mesmo recorte em JSON com `schemaVersion: 1`, `loadId`, `estimates` e `truncated`, incluindo `filters.status` quando informado. O arquivo mantém as revisões, a composição do valor em unidades monetárias mínimas, o retrato da carga, a autoria e a decisão da revisão, com os mesmos perfis e escopo da consulta.

`reviewedFrom` e `reviewedTo` delimitam a data do parecer em UTC com limites inclusivos. O filtro usa apenas pareceres já visíveis no corte `asOf`, pode ser combinado com a situação e é aplicado antes do limite. O painel mostra a data UTC do parecer, e o JSON preserva os critérios.

`GET /api/transport/loads/:id/freight-estimates/comparison?fromRevision=1&toRevision=2` compara duas revisões registradas da mesma carga, independentemente do limite da lista. A consulta preserva a evidência de cada revisão e mostra a diferença de distância e as variações monetárias exatas, calculadas como revisão final menos inicial. `variation` é nulo quando as moedas são diferentes. O painel oferece `download=1` para baixar a comparação em JSON.

Use `asOf=AAAA-MM-DD` na lista, no JSON ou na comparação para consultar as estimativas e os pareceres existentes ao fim da data em UTC. Uma revisão com parecer posterior aparece como rascunho, com os campos do parecer vazios. O filtro de situação usa o estado reconstruído. Para comparar duas revisões, ambas precisam existir na data selecionada.

## Contratação interna de frete

O perfil de despacho solicita a contratação com a revisão mais recente da estimativa aprovada, uma referência interna e uma justificativa. A carga precisa estar liberada, com transportadora ativa e todas as expedições aguardando despacho. A contratação preserva a estimativa exata e a sua composição, além da moeda e das expedições capturadas.

Outro usuário com perfil de recebimento pode confirmar ou rejeitar. O despacho pode cancelar uma solicitação pendente. O perfil de recebimento pode cancelar uma contratação confirmada enquanto as expedições ainda estiverem aguardando despacho. Cada carga aceita somente uma contratação pendente ou confirmada. O cancelamento da carga exige encerrar a contratação ativa primeiro.

O registro é interno. A confirmação preserva o fluxo independente de despacho, pagamento e emissão fiscal. A trilha de eventos e a estimativa congelada permanecem disponíveis após rejeição ou cancelamento.

`GET /api/transport/loads/:id/freight-contracts/export` baixa a lista da carga em JSON com `schemaVersion: 1`, `loadId`, `contracts` e `truncated`. A exportação mantém o escopo da filial, os perfis da consulta, os valores monetários exatos em texto e a trilha de autoria e decisões de cada contratação.

A consulta e a exportação de contratações aceitam `status` com `PENDING`, `CONFIRMED`, `REJECTED` ou `CANCELLED`. O filtro é aplicado antes do limite de 100. Quando selecionado, o arquivo inclui `filters.status`. A disponibilidade de uma nova solicitação considera os contratos ativos da carga inteira.

O histórico aceita `reference` para busca literal e sem distinção entre maiúsculas e minúsculas. Com `limit` de 1 a 100, o GET e o JSON informam `total` antes do cursor, `nextCursor` para a próxima página e `activeContract` para a carga inteira. Preserve os filtros ao enviar o `nextCursor` como `cursor`. O painel exibe 25 contratações por página ordenadas pela data de registro e UUID, da mais recente para a mais antiga.

Com `asOf=AAAA-MM-DD`, o cadastro e o JSON mostram as contratações e os eventos existentes ao fim dessa data em UTC. A situação, os filtros, os totais e a indicação de contratação ativa usam o mesmo corte. As ações de solicitação e revisão ficam disponíveis na consulta atual.

Use `contractActions=1` na consulta e na exportação para ver, em cada contratação, a disponibilidade e o primeiro bloqueio de `confirm`, `reject` e `cancel` para o perfil autenticado. O painel oferece os comandos conforme esse diagnóstico. A consulta e os comandos compartilham os critérios de perfil, autoria, situação, expedições, carga e transportadora conforme a ação. As ações ficam bloqueadas no corte histórico.

## Desempenho de transportadoras

O despacho pode registrar a data local prometida de entrega no momento da criação do transporte, no campo opcional `promisedDeliveryOn` no formato AAAA-MM-DD. O prazo fica congelado, e o detalhe do transporte exibe a data registrada. Registros antigos e novos sem prazo permanecem na contagem de despachos e entregas. A classificação de pontualidade usa somente registros com prazo explícito.

`/api/transport/carrier-performance` aceita `from` e `to` como datas locais e consulta os despachos do período da filial ativa por transportadora. O padrão são os últimos 30 dias e o máximo é de 366 dias. Uma entrega posterior ao fim do último dia entra como pendente no corte. A entrega na própria data prometida conta no prazo, e uma pendência passa a atrasada no dia seguinte. Ocorrências operacionais seguem no histórico do transporte.

O relatório retorna contagens e duração total em microssegundos como strings inteiras. O painel apresenta o tempo médio do despacho à entrega com arredondamento de segundos. A filial portuguesa segue o fuso de Lisboa. As demais filiais seguem o fuso contábil da empresa, com o horário de São Paulo para o caso brasileiro sem configuração e UTC para os demais.

`GET /api/transport/carrier-performance/export` baixa o desempenho em JSON com `schemaVersion: 1`. O arquivo mantém as datas efetivas, os valores exatos, a ordenação das transportadoras por nome, as permissões da filial e o indicador de truncamento. O painel envia as datas da última consulta concluída, e os dados são consultados novamente no momento do download.

Use `deliveryTiming=1` na consulta e na exportação para incluir `promiseTiming` por transportadora. O painel mostra entregas antecipadas, entregas no dia prometido, maior atraso e dias de atraso acumulados. A comparação usa datas locais e apenas entregas com prazo registrado e confirmadas até o corte. Quando não há entregas atrasadas, o maior atraso é nulo e o atraso acumulado é zero.

O detalhe de despachos por transportadora usa o mesmo período, corte histórico e escopo da filial. `GET /api/transport/carrier-performance/:carrierId/dispatches` identifica o registro de transporte, a venda, a expedição, o despacho, o prazo e a entrega registrada até o corte. O parâmetro `status` aceita `NO_PROMISE`, `ON_TIME_DELIVERED`, `LATE_DELIVERED`, `PENDING_WITHIN_PROMISE` e `PENDING_LATE`. A consulta retorna até 100 registros ordenados pelo UUID do transporte. Quando houver registros adicionais, use `nextCursor` como `cursor`. O sufixo `/export` baixa a mesma página em JSON versionado.

A conferência inclui `statusCounts` para todo o período da transportadora e `filteredCount` para o recorte selecionado, ambos antes da paginação e em strings inteiras. Em cada despacho, `daysFromPromise` mede a diferença em dias civis entre o prazo e a entrega local, ou a data de corte se a entrega ainda estiver pendente naquele corte. Valores positivos indicam atraso, zero indica coincidência com a data prometida, valores negativos indicam antecedência e `null` representa ausência de prazo. A diferença e as contagens aparecem no painel e no JSON.

Use `minDaysFromPromise` e `maxDaysFromPromise` para selecionar uma faixa inclusiva dessa diferença. Os limites são inteiros, podem ser usados separadamente e se combinam com `status`. Despachos sem prazo ficam fora quando há pelo menos um limite. As contagens de todo o período continuam disponíveis no painel e no JSON.

Use `occurrenceDetail=1` para incluir o total de ocorrências e o tipo e horário da última registrada até o corte local. Use `occurrenceType=DELAY|DAMAGE|DELIVERY_ATTEMPT|OTHER` para selecionar despachos com pelo menos uma ocorrência do tipo ou `NONE` para selecionar despachos sem ocorrências. O filtro inclui o detalhamento e se combina com os filtros de prazo antes da paginação. A última ocorrência e a contagem abrangem todos os tipos até o corte, e `statusCounts` abrange todos os despachos do período. O painel e o JSON preservam a seleção. O motivo e a autoria ficam no histórico individual do transporte.

`occurrenceFrom` e `occurrenceTo` aplicam limites inclusivos em UTC à mesma ocorrência que atende ao tipo selecionado. Com `NONE`, a consulta inclui despachos sem ocorrência no intervalo informado. O corte local do relatório delimita quais ocorrências já estavam registradas. A contagem e a última ocorrência exibidas continuam cobrindo todos os eventos visíveis até esse corte.

## Prazos das cargas

`/api/transport/load-deadlines` lista até 100 cargas da filial ativa com embarques pendentes de entrega. A consulta usa o menor prazo registrado entre os embarques ainda pendentes e indica quantos deles não têm prazo. Cargas canceladas e cargas integralmente entregues ficam fora da fila.

Os perfis de despacho e recebimento podem filtrar por `status` (`ALL`, `OVERDUE`, `DUE_TODAY`, `UPCOMING` ou `NO_DEADLINE`), pelo UUID da transportadora (`carrierId`) e pelo horizonte de `days` dias (1–180, padrão de 30). O horizonte limita os prazos futuros. Atrasos e cargas sem prazo continuam visíveis quando selecionados. A consulta usa as mesmas regras de fuso do desempenho das transportadoras.

O limite por página (`limit`) vai de 1 a 100 e o padrão é 100. As cargas são ordenadas pelo menor prazo e pelo UUID, com as cargas sem prazo ao final. Use `nextCursor` como `cursor` preservando os filtros. O resumo por prazo conta cargas, embarques pendentes e embarques pendentes sem prazo no recorte completo, inclusive nas páginas seguintes, em textos inteiros exatos. A situação vigente pode mudar entre consultas conforme as entregas sejam registradas.

`GET /api/transport/load-deadlines/export` baixa a fila em JSON com `schemaVersion: 1`. O arquivo aplica os mesmos filtros, permissões, ordenação e limite da consulta. O painel mantém no link os filtros da última busca concluída, e o arquivo reflete a situação das entregas no momento do download.

O filtro opcional `pendingStage=READY|DISPATCHED` seleciona cargas com algum embarque aguardando despacho ou em trânsito. A data usada para classificar a carga continua sendo o menor prazo entre todos os embarques pendentes. Os campos `pendingReady` e `pendingDispatched` distinguem as duas fases por carga e no resumo de toda a seleção, inclusive no download e entre páginas.

Use `promiseCoverage=COMPLETE|PARTIAL|MISSING` para selecionar cargas em que todos, alguns ou nenhum dos embarques pendentes têm prazo registrado. A cobertura considera os embarques que ainda aguardam entrega e pode ser combinada com os outros filtros. O painel, o JSON e o resumo anterior ao cursor aplicam a mesma seleção.

Use `minimumOverdueShipments` de 1 a 30 para localizar cargas com pelo menos essa quantidade de embarques pendentes cuja data prometida já passou no fuso da filial. O dia prometido ainda fica dentro do prazo. A contagem `pendingOverdue` cobre os embarques pendentes da carga, inclusive ao combinar o mínimo com o filtro de fase. A lista, o painel e o JSON somam os embarques em atraso das cargas selecionadas antes da paginação.

Em cada carga, **Conferir embarques** usa `GET /api/transport/load-deadlines/:id` para mostrar a expedição, a venda, o prazo prometido, o despacho e a entrega dos embarques vinculados. Os pendentes seguem as mesmas faixas da fila. Os entregues são classificados pela data de entrega no fuso da filial, incluindo a própria data prometida como cumprimento no prazo. O endereço continua disponível após a última entrega. O parâmetro `download=1` baixa a mesma conferência em JSON versionado.

A conferência de embarques aceita `deadlineStatus` para filtrar pelo cumprimento, `limit` de 1 a 30 e `afterPosition` para continuar pela posição do vínculo. `nextAfterPosition` indica a próxima página, ou `null` no fim. `filteredCount` totaliza os embarques no recorte e `summary` agrupa todos os vínculos ativos da carga por faixa de prazo. O painel e o JSON mantêm esses totais em todas as páginas.

Use `shipmentStatus=READY|DISPATCHED|DELIVERED` para selecionar a situação do embarque e `shipmentId` para buscar o identificador exato da expedição, com até 120 caracteres. Os filtros podem ser usados juntos e combinados com `deadlineStatus`. A seleção é aplicada antes da paginação e do cálculo de `filteredCount` e preserva o resumo de toda a carga.

`timing=1` mostra a diferença em dias civis entre a promessa e a data local de entrega ou de consulta. Um valor positivo indica atraso. O resultado também mostra minutos completos desde o despacho até a entrega ou a consulta para embarques em trânsito. Embarques sem promessa ou sem despacho têm, respectivamente, diferença ou duração nulas. O painel e o JSON usam o mesmo recorte.

## Cobertura da contratação de frete

O painel de cargas e `GET /api/transport/loads/freight-coverage` conferem a contratação interna das cargas liberadas na filial. A consulta mostra a contratação ativa e a revisão mais recente da estimativa. Na ausência de contratação ativa, indica se a estimativa mais recente está aprovada, segue sem aprovação ou inexiste. Cancelamentos e rejeições de contratos permanecem no histórico de cada carga.

Os filtros `from` e `to` recortam a data UTC de liberação, com limites inclusivos. A consulta também filtra por `carrierId` e por `coverage` (`CONFIRMED`, `PENDING`, `APPROVED_ESTIMATE`, `ESTIMATE_NOT_APPROVED`, `NO_ESTIMATE`). A contagem por situação e os totais de contratação por situação e moeda consideram o recorte inteiro antes do cursor. Cada página reúne até 50 cargas, com continuação pelo campo `nextCursor`. O parâmetro `download=1` baixa a mesma conferência em JSON versionado.

Use `minUncontractedHours` e `maxUncontractedHours` de 0 a 87600 para selecionar cargas sem contratação ativa por faixa inclusiva de horas completas desde a liberação. Cada limite é opcional. O filtro exclui contratos pendentes e confirmados e usa o instante da liberação, inclusive quando houve cancelamento. O painel e o JSON mostram `uncontractedHours` no recorte e aplicam a faixa antes do resumo e da paginação.

Use `asOf` para consultar a situação ao fim de uma data UTC. O relatório usa os eventos de liberação e cancelamento da carga, a revisão de estimativa disponível e os eventos da contratação até o corte. Os filtros de data da liberação continuam disponíveis. Com um limite mínimo ou máximo de horas, o tempo em aberto é calculado até o corte.
