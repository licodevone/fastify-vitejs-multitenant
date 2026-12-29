# Projetos do piloto

O gerente registra um projeto com orçamento, moeda e prazo. Pode criar marcos com prazo igual ou anterior ao do projeto. Membros da filial registram minutos inteiros de trabalho vinculados aos marcos. A gerência aceita ou rejeita o apontamento com justificativa. A decisão registra a identidade e o horário e fica associada ao apontamento original. Quem registrou o trabalho não pode decidir o próprio apontamento.

O gerente e o controle consultam os apontamentos da filial. Cada membro consulta apenas os próprios apontamentos. A consulta traz até 100 projetos e os 100 apontamentos mais recentes de cada projeto. Os minutos aprovados abrangem todos os apontamentos visíveis ao perfil. O orçamento está em unidades monetárias mínimas e o tempo é exibido de forma independente.

O gerente também pode alocar um colaborador da filial cujo vínculo de RH cubra todo o intervalo. As datas são inclusivas e a última não pode passar do prazo do projeto. Cada colaborador pode ter uma alocação vigente por data, mesmo entre projetos, com carga planejada de até 2.400 minutos semanais. A liberação encerra a alocação e preserva o registro original, o responsável e a justificativa. Gerência e controladoria consultam o histórico.

A alocação planeja a disponibilidade. Faturamento, contratos de serviço e conciliação contábil seguem pendentes.

`GET /api/projects/:id/staffing` aceita o filtro opcional `status` com os valores `ALLOCATED` e `RELEASED`. A situação é aplicada antes do limite de 100 alocações e o campo `truncated` indica se há mais registros no recorte.

`plannedOn` restringe a lista às alocações cujo intervalo planejado inclui a data informada em `AAAA-MM-DD`. A consulta combina a data com a situação atual antes do limite.

`GET /api/projects/:id/staffing/summary/export` baixa um resumo JSON versionado do histórico completo de alocações do projeto. Agrupa pelo título da posição do vínculo de RH registrado na alocação e informa as contagens de alocações sem liberação e liberadas, além da soma das cargas semanais declaradas das alocações sem liberação. Por padrão, a soma reúne cargas planejadas de intervalos distintos. O arquivo preserva números inteiros em texto e inclui somente dados agregados, com o mesmo acesso da gerência e da controladoria por empresa e filial.

Com `plannedOn`, o JSON restringe a agregação ao planejamento daquela data e inclui a seleção em `filters.plannedOn`. O resumo sempre apresenta as duas contagens pela situação atual das alocações, inclusive quando a lista mostra apenas uma situação. O link do painel usa o recorte da última consulta bem-sucedida.

O painel, a lista e o resumo também aceitam limites inclusivos `plannedFrom` e `plannedTo`. Entram alocações que se sobrepõem ao intervalo, mesmo se começarem antes ou terminarem depois. Informe os dois limites com a mesma data para consultar um único dia. As contagens consideram cada alocação uma vez, e as cargas semanais permanecem nos valores declarados.

Para paginar a lista de alocações, use `limit` de 1 a 100 e envie `nextCursor` como `cursor` com os mesmos filtros. O cursor usa a data de registro e o UUID da alocação dentro do projeto. O campo `total` conta em texto todas as alocações do recorte antes da paginação. O painel usa páginas de 50 registros e o resumo JSON por posição abrange todo o intervalo selecionado.

## Apuração interna de custo de trabalho

O gestor informa a competência e o custo por hora na moeda do projeto, em unidades monetárias mínimas. A solicitação congela os identificadores e a soma dos minutos dos apontamentos aprovados na competência. A apuração usa a data de trabalho e soma até 10.000 apontamentos. Valores e quantidades são devolvidos como inteiros em formato decimal. O valor final resulta da multiplicação da tarifa pelos minutos dividida por 60, com arredondamento único de metade para cima.

A controladoria aprova ou rejeita a solicitação com justificativa e identidade distinta. Uma rejeição permite nova apuração, e o histórico preserva as fontes e decisões anteriores. Apontamentos aprovados após a abertura ficam fora daquele recorte. O valor serve ao acompanhamento interno do projeto.

`GET /api/projects/:id/labor-costs` combina os filtros opcionais `period` no formato AAAA-MM e `status` com `PENDING`, `APPROVED` ou `REJECTED`. A consulta filtra antes do limite de 100 apurações do projeto e respeita as permissões da filial. Quando há mais registros, use o `nextCursor` retornado como `cursor` na próxima chamada com os mesmos filtros. A ordem decrescente usa competência, data de criação e UUID.

`GET /api/projects/:id/labor-costs/export` baixa a mesma página em JSON versionado. O arquivo registra o identificador do projeto, a situação aplicada ou `null` quando omitida, a competência e o cursor quando informados e o indicador de truncamento. As quantidades e os valores monetários em unidades mínimas são preservados como texto. A exportação mantém o escopo do projeto na filial e o acesso da gestão de projetos e da controladoria.

`asOf` reconstitui as apurações ao fim de uma data UTC. Registros posteriores ficam fora do recorte. Apurações com parecer posterior aparecem pendentes e os dados do parecer ficam ocultos. Os totais por situação e moeda usam todo o recorte antes da paginação e o painel permite consultar e exportar o histórico.

Use `periodFrom` ou `periodTo` (`AAAA-MM`) para consultar um intervalo inclusivo, com os dois limites ou apenas um deles. A seleção por `period` continua disponível para consultar uma competência exata. Com o intervalo, o painel e o JSON mostram `summary` com contagens, minutos e custos de todas as apurações do recorte, agrupados por moeda e situação antes da paginação. Cada apuração registrada conta separadamente, inclusive quando existe mais de uma apuração para a mesma competência.
## Contrato interno e medição de entregas

Cada projeto admite um contrato interno com referência, valor acordado e moeda herdada do projeto. A gestão registra medições com referência própria, marco do mesmo projeto, data até o prazo do projeto, valor exato em unidades monetárias mínimas e evidência da entrega. A controladoria aprova ou rejeita cada medição com justificativa e identidade distinta.

Ao cadastrar o contrato, a gestão pode informar `customerId` de um cliente ativo da mesma empresa. A consulta e o dossiê do contrato preservam o identificador, o nome e a versão do tomador no momento do vínculo. Contratos cadastrados sem tomador retornam `customer: null`.

A gestão pode aditar um contrato que ainda esteja sem tomador por `POST /api/projects/:id/contract/customer`, informando `customerId` e `reason`. O vínculo único preserva as condições originais do contrato. A consulta e os dossiês de contrato e de cobrança apresentam o tomador efetivo em `customer` e registram autoria, data e justificativa do aditamento em `customerAmendment`.

Os valores pendentes e aprovados ocupam o limite do contrato. A rejeição libera o valor e preserva a referência já utilizada. Solicitações concorrentes são serializadas por contrato. A consulta mostra valores acordado, em revisão, aprovado e disponível e os registros de medição. O fluxo registra o aceite interno da entrega. Faturamento e contabilização são etapas futuras.

`GET /api/projects/:id/contract/measurements/:measurementId/export` baixa o dossiê da medição individual. O JSON inclui a referência da evidência, autoria, justificativa, decisão de revisão, resumo do contrato e marco vinculados e as últimas 100 preparações de cobrança associadas, com indicador de truncamento. O download está disponível na linha da medição e respeita os perfis e o escopo do contrato.

O dossiê individual preserva `asOf` da lista de medições. O arquivo inclui a medição, o parecer e as preparações de cobrança registrados até o fim da data UTC. Pareceres posteriores aparecem como pendência e preparações criadas depois do corte ficam fora da trilha.

`GET /api/projects/:id/contract/export` baixa o dossiê JSON versionado do projeto para gestão e controladoria da filial. O arquivo preserva as condições do contrato, os valores exatos e a página de medições com suas referências, evidências e pareceres. O saldo acumulado considera todas as medições do contrato.

O painel e as duas rotas aceitam `status` para filtrar medições e `limit` de 1 a 100. Use `nextCursor` como `cursor` com os mesmos filtros para continuar pela ordem de registro. `total` informa a quantidade de medições filtradas antes da paginação. Sem parâmetros, as rotas preservam o formato anterior com até as 100 medições mais recentes.

Informe `asOf=AAAA-MM-DD` para reconstituir o contrato, o vínculo com o tomador e o saldo no fim da data em UTC. A consulta inclui apenas medições já registradas. Pareceres posteriores ao corte permanecem pendentes na consulta histórica e reservam saldo naquela data. O filtro `status` e a contagem consideram a situação no corte, e o JSON preserva a data selecionada. O painel oferece as ações de registro, vínculo e revisão na consulta atual.

Use `reviewAction=1` na lista de contrato e medições, no download da lista ou no dossiê individual para consultar se o perfil autenticado pode revisar a medição. O diagnóstico usa o perfil, a autoria e a situação aplicados pelo comando de aprovação ou rejeição. O painel consulta o diagnóstico antes de oferecer as ações. Com `asOf`, o recorte permanece somente para leitura.

## Preparação comercial de medições

A gestão pode preparar um registro comercial a partir de uma medição aprovada. A preparação conserva o valor integral e a moeda do contrato, além do vínculo com a medição e a referência comercial. A controladoria revisa a preparação com justificativa e identidade distinta. Cada medição admite uma única preparação pendente ou aprovada. Uma rejeição permite uma nova proposta com outra referência e preserva o histórico anterior. O registro serve à preparação interna de cobrança. A emissão, o faturamento e a contabilização seguem pendentes.

`GET /api/projects/:id/billing` permite combinar a situação (`status=PENDING`, `APPROVED` ou `REJECTED`), a competência da medição (`period=AAAA-MM`), seu UUID completo (`measurementId`) e um trecho literal da referência comercial (`reference`, sem distinção entre maiúsculas e minúsculas). Os filtros incidem sobre as preparações antes da contagem e da paginação. A consulta retorna também as medições elegíveis do projeto, disponíveis para preparar cobranças.

`GET /api/projects/:id/billing/export` baixa a mesma consulta em JSON versionado para a gestão de projetos e a controladoria da filial. O arquivo registra o projeto, os filtros aplicados às preparações, as medições elegíveis e a indicação de truncamento das listas. Ao omitir filtros, o arquivo inclui `status: null` e omite a propriedade `period`. Valores em unidades monetárias mínimas permanecem em texto e acompanham a moeda do contrato.

`limit` aceita de 1 a 100 preparações por página. Envie `nextCursor` como `cursor` com os mesmos filtros para continuar pela ordem de registro. `draftCount` totaliza as preparações filtradas antes da paginação e `measurementsTruncated` informa quando existem mais de 100 medições elegíveis. O painel e o JSON preservam a seleção da página.

`GET /api/projects/:id/billing/:billingId/readiness` reúne a preparação aprovada, o contrato e a medição com autoria, decisão, evidência e valores exatos. A mesma consulta pode ser baixada em JSON versionado pelo sufixo `/export`. Preparações pendentes ou rejeitadas retornam conflito. O diagnóstico fiscal distingue ausência de tomador, tomador que deixou de estar ativo como cliente e falta de vínculo com a operação fiscal. O diagnóstico contábil registra que a cobrança de projetos ainda não é uma origem integrada ao razão. A consulta é somente leitura.

`GET /api/projects/billing/fiscal-queue` permite à controladoria consultar as preparações aprovadas da filial. Os filtros opcionais são a competência da medição em `period` (`AAAA-MM`), o estado atual do tomador em `customerStatus` (`ACTIVE`, `INACTIVE` ou `MISSING`), a situação da última declaração em `fiscalReferenceStatus` (`MISSING`, `PENDING`, `APPROVED` ou `REJECTED`) e o identificador completo do projeto em `projectId`. A busca `GET /api/projects/milestone-deadlines/projects?q=...` fornece apenas nome e identificador dos projetos da filial, consultando toda a carteira por trecho do nome ou código completo. A fila usa os mesmos bloqueios fiscais do dossiê e exibe somente identificadores, referência da preparação, competência, estado do tomador, situação e data da declaração e códigos de bloqueio. Cada página aceita de 1 a 100 itens com `limit` (padrão 50), em ordem crescente de identificador. Para continuar, envie o `nextCursor` recebido como `cursor` com os mesmos filtros. O resumo informa a contagem total e agrupa as preparações por estado do tomador e da referência fiscal. As contagens são inteiros em texto e consideram todo o recorte, inclusive as linhas fora da página ou anteriores ao cursor. O sufixo `/export` baixa a página, o resumo e os filtros em JSON versionado.

`fiscalReferenceFrom` e `fiscalReferenceTo` filtram a fila pela data UTC da última declaração fiscal, no formato `AAAA-MM-DD`. Os dois limites são inclusivos e podem ser informados de forma independente. Cobranças sem declaração aparecem sem data em `fiscalReferenceDeclaredOn` e ficam fora do resultado quando há um limite de data. Uma declaração anterior dentro do intervalo não inclui a cobrança se a última estiver fora dele. A consulta e a exportação mostram a data UTC em `fiscalReferenceDeclaredOn`, sem incluir o conteúdo da declaração.

`reviewTiming=1` inclui o tempo de revisão da última declaração na fila e no JSON. `pendingReviewDays` mede os dias de calendário entre a declaração pendente e `reviewReferenceDate`, a data UTC da consulta. `reviewDurationDays` mede os dias entre a declaração e o parecer para referências aprovadas ou rejeitadas. O resumo inclui `maxPendingReviewDays` com a maior espera do recorte antes da paginação, ou `null` se nenhuma referência estiver pendente. O filtro `minPendingReviewDays` inclui automaticamente os tempos e restringe a consulta às referências pendentes com espera maior ou igual ao mínimo. O painel mostra a data usada na consulta e o filtro de espera.

O filtro `billingId` localiza o UUID completo da preparação, e `reference` busca um trecho literal da referência comercial, sem distinção entre maiúsculas e minúsculas. Os filtros podem ser usados juntos e são aplicados ao resumo e à exportação antes da paginação.

`POST /api/projects/:id/billing/:billingId/fiscal-references` permite à gestão de projetos declarar uma referência interna à operação fiscal de uma preparação aprovada. O corpo aceita `reference` e `reason`. A controladoria da mesma filial pode decidir pelo sufixo `/:referenceId/review`, com `decision` (`approve` ou `reject`) e `reason`. A revisão exige uma pessoa distinta do autor. Uma proposta rejeitada permite nova declaração, com preservação do histórico. O dossiê exibe a última declaração e sua trilha em `fiscalReference`. Após aprovação, o dossiê e a fila indicam a necessidade de integrar a operação com o emissor. A referência é evidência interna declarada, e os bloqueios de emissão e contabilização continuam ativos.

`GET /api/projects/:id/billing/:billingId/fiscal-references` consulta o histórico das declarações por ordem decrescente de registro. A gerência de projetos e a controladoria da filial podem filtrar por `status` (`PENDING`, `APPROVED` ou `REJECTED`), usar `limit` de 1 a 100 (padrão 50) e seguir o `nextCursor` em texto na página seguinte. Cada registro inclui a declaração, sua autoria e a decisão quando disponível. O sufixo `/export` baixa a mesma página em JSON com `schemaVersion: 1`.

`GET /api/projects/:id/billing/:billingId/service-evidence` permite à controladoria confrontar a referência fiscal aprovada da cobrança com a preparação de serviços de teste da mesma filial. A busca usa a referência completa sem distinção entre maiúsculas e minúsculas. A conferência aponta diferenças de tomador, moeda, valor, situação da preparação e reutilização da referência em outra cobrança aprovada. As datas da medição e da prestação são exibidas separadamente. O painel exibe a conferência e oferece download pelo sufixo `/export` em JSON versionado, com valores exatos e metadados da preparação. A autorização de emissão e a integração ao razão continuam pendentes.

`POST /api/projects/:id/billing/:billingId/posting-preview` permite à controladoria da filial simular as partidas de uma preparação aprovada. Informe a competência contábil aberta existente em `period` (`AAAA-MM`), uma conta de ativo em `debitAccount` e uma conta de receita em `creditAccount`. O cenário exige um tomador ativo e valida que ambas as contas pertencem à empresa e estão ativas e postáveis. A resposta preserva o histórico comercial, usa o valor e a moeda do contrato e mantém os bloqueios fiscal e contábil no diagnóstico. A prévia retorna `status: BLOCKED` e apenas consulta dados.

`GET /api/projects/:id/billing` aceita o filtro opcional `status` com `PENDING`, `APPROVED` ou `REJECTED`. O filtro se aplica à lista de preparações antes do limite de 100 registros e preserva a seleção de medições elegíveis.

## Custos indiretos documentados

A gestão registra a competência, a moeda declarada, o valor inteiro em unidades monetárias mínimas, a justificativa e a referência do documento ou da linha de evidência. Uma referência admite um custo pendente ou aprovado por projeto, inclusive entre competências. A controladoria revisa o custo com identidade distinta e registra a justificativa. A rejeição permite reapresentar a mesma referência e preserva o registro anterior.

`GET /api/projects/:id/indirect-costs` aceita `period` para uma única competência, ou `period` e `toPeriod` para um intervalo inclusivo. Ambos usam o formato `AAAA-MM`. Quando só `toPeriod` é informado, a consulta inclui as competências até a data final. O filtro opcional `status` aceita `PENDING`, `APPROVED` ou `REJECTED`. A lista retorna até 100 registros do recorte. Os totais por moeda incluem todos os custos aprovados no período consultado, inclusive quando a lista filtra outra situação. A API retorna os valores como texto decimal e mantém cada moeda separada. O fluxo registra custos documentados para acompanhamento interno. Rateios automatizados, conversão cambial e lançamentos no razão seguem pendentes.

`GET /api/projects/:id/indirect-costs/export` baixa o relatório JSON versionado para os filtros da última consulta. O arquivo inclui o identificador do projeto, os filtros de competência e situação, o limite e o indicador de truncamento. O campo `filters.toPeriod` aparece quando a competência final é informada. A exportação consulta os dados vigentes e preserva os totais aprovados por moeda no período, inclusive quando a lista filtra outra situação.

Use `asOf=AAAA-MM-DD` para consultar os custos registrados até o fim da data em UTC. Um parecer posterior ao corte mantém o custo em revisão e seus campos de aprovação ou rejeição ficam indisponíveis. Os totais por moeda consideram as aprovações já registradas no corte, e o cursor histórico precisa pertencer ao recorte. O painel oferece consulta e exportação nessa visão.

A consulta e a exportação aceitam `limit` de 1 a 100. Com paginação, `total` informa a quantidade exata de registros filtrados antes da página. Envie `nextCursor` como `cursor` com os mesmos filtros para avançar pelas competências, datas de registro e UUIDs em ordem decrescente. O painel consulta 50 custos por página.

A controladoria pode simular a apropriação de um custo indireto aprovado no painel ou em `POST /api/projects/:id/indirect-costs/:costId/posting-preview`, informando `debitAccount` (despesa) e `creditAccount` (passivo). Ambas precisam estar ativas e permitir lançamentos, e a competência original do custo precisa estar aberta. O JSON preserva moeda, valores exatos, evidência e revisão. Valores acima do limite por partida bloqueiam a proposta. O painel permite baixar a prévia.

O caminho `/api/projects/:id/indirect-costs/:costId/postings` lista o histórico e registra uma proposta com as duas contas e `reason`. Apenas uma proposta pendente ou efetivada pode existir para cada custo. Outra pessoa da controladoria revisa a proposta em `POST /:postingId/review`, relativo a esse caminho, com `decision=approve|reject` e `reason`. A aprovação revalida contas, valor e competência na transação que efetiva as partidas no razão e guarda o identificador contábil. A reconciliação do razão confere as partidas contra a proposta e a evidência do custo. Registro e revisão exigem chave de idempotência.

## Prazos dos marcos do portfólio

`GET /api/projects` aceita o filtro opcional `q` com até 120 caracteres. A consulta encontra um trecho literal do nome sem distinguir maiúsculas e minúsculas ou localiza um projeto pelo UUID completo. O filtro é aplicado na filial antes da seleção dos 100 projetos mais recentes. Os membros continuam a ver apenas seus próprios apontamentos.

`GET /api/projects/export` baixa a carteira em JSON versionado com o mesmo filtro `q`, o mesmo limite e as mesmas permissões por empresa e filial. O relatório inclui identificador, nome, orçamento em unidades monetárias mínimas, moeda, prazo e minutos aprovados visíveis ao perfil. Cada membro vê somente o total dos próprios minutos aprovados. O arquivo registra o termo aplicado ou `null` em `filters.q` e indica em `truncated` quando há mais projetos no recorte.

`GET /api/projects/milestone-deadlines` consulta os marcos da filial para planejamento e controladoria. O horizonte vai de 1 a 180 dias, com padrão de 30, e o filtro `status` seleciona `ALL`, `OVERDUE`, `DUE_TODAY` ou `UPCOMING`. A referência é a data local da filial. A consulta ordena os marcos pela data limite mais antiga e usa o UUID para desempatar. A página aceita `limit` entre 1 e 100, com padrão de 100. Envie `nextCursor` como `cursor` junto aos filtros da página anterior para continuar. O cursor verifica a data, a filial e o projeto selecionado. O resumo mantém o recorte integral e a exportação conserva a página consultada.

O filtro opcional `projectId` recebe o UUID do projeto e pode ser combinado com os filtros de prazo e aceite no painel e na API. O campo `projectSummary` reúne contagens exatas por projeto para todo o recorte, antes do limite. Ele distingue marcos sem solicitação de aceite, aguardando decisão e aceitos. As contagens de prazos vencidos, de hoje e futuros abrangem os marcos cujo aceite ainda está pendente ou ainda precisa ser solicitado.

Use `minOverdueDays` para selecionar marcos ainda sem aceite aprovado com pelo menos esse número de dias corridos de atraso. A data local da filial determina o atraso. `projectSummary.maxOverdueDays` informa o maior atraso do recorte por projeto antes da paginação. O painel e o JSON preservam o mesmo filtro.

Use `acceptanceTiming=ON_TIME` para consultar marcos aceitos até o fim da data limite local da filial, ou `LATE` para aceites em datas posteriores. `ALL` inclui os dois grupos de marcos aceitos. A fila e o JSON identificam a situação em `acceptanceTiming` por marco. O resumo por projeto considera todo o recorte filtrado antes da paginação.

`approvedEvidence=WITH_APPROVED` seleciona marcos com ao menos uma medição aprovada, inclusive quando a medição mais recente está em análise ou foi rejeitada. `WITHOUT_APPROVED` seleciona marcos sem medição aprovada. O filtro pode ser combinado com prazo, aceite e projeto e é aplicado antes dos totais e da paginação no painel e no JSON.

O seletor do painel permite buscar projetos antigos em `GET /api/projects/milestone-deadlines/projects`. O parâmetro opcional `q` pesquisa até 120 caracteres como trecho literal do nome, sem distinguir maiúsculas e minúsculas, ou localiza um projeto pelo UUID completo. A consulta usa as mesmas permissões e filial da fila e devolve até 100 projetos. Quando `truncated` for verdadeiro, refine o nome ou informe o UUID.

Cada marco mostra as contagens de medições por decisão, a última medição registrada e a aprovação mais recente. O filtro `acceptance` permite selecionar `ALL`, `OPEN`, `PENDING` ou `APPROVED`. A classificação do prazo se baseia na data pactuada. O estado do aceite formal vem da solicitação ativa.

O painel oferece `GET /api/projects/milestone-deadlines/export` para baixar a fila em JSON. O arquivo registra `schemaVersion: 1` e os filtros efetivos da última consulta. A exportação consulta o estado vigente da filial e preserva escopo, permissões, ordenação, limite de detalhes e totais do recorte completo.

Na fila e no JSON, `milestoneId` localiza o UUID completo do marco, e `milestoneName` aceita até 120 caracteres de um trecho literal do nome, sem distinção de maiúsculas e minúsculas. Os filtros são combináveis com projeto, horizonte, situação do prazo e aceite. Eles restringem os totais por projeto antes do limite de detalhes.

## Aceite formal de marcos

`GET /api/projects/:id/milestones/:milestoneId/acceptances` apresenta o estado atual, o histórico das solicitações e as medições aprovadas do marco. O gerente solicita o aceite pelo `POST` na mesma rota, com evidência e justificativa. Se informar uma medição, ela precisa estar aprovada e pertencer ao marco. A controladoria revisa em `POST .../:acceptanceId/review` com aprovação ou rejeição justificada por outra identidade. Uma rejeição permite nova solicitação e preserva a anterior. Um marco legado sem solicitação aparece como aberto. Medições e preparações de cobrança continuam com suas próprias decisões.

O painel oferece um dossiê JSON por solicitação em `GET /api/projects/:id/milestones/:milestoneId/acceptances/:acceptanceId/export`. O arquivo registra o marco, a solicitação e seu parecer. Quando o aceite tem medição vinculada, o JSON acrescenta sua decisão e o contrato de origem, com valores monetários exatos em texto. A consulta localiza pedidos em qualquer situação e aplica o mesmo escopo de empresa, filial, projeto e marco do histórico.

Use `reviewAction=1` na lista ou no dossiê para incluir `reviewAction.allowed` e `reviewAction.blocker` na solicitação. O diagnóstico considera o perfil autenticado, a autoria da solicitação e a existência de parecer. O painel usa o diagnóstico para oferecer a revisão e informar o bloqueio. O comando verifica novamente essas condições antes de registrar a decisão.

## Execução financeira do projeto

`GET /api/projects/:id/financial-overview` é uma consulta por projeto, acessível ao gerente de projetos e à controladoria da filial. O filtro opcional `period=AAAA-MM` utiliza a competência registrada no custo ou o mês da medição vinculada à cobrança. A consulta lê orçamento, custos aprovados e preparos de cobrança no mesmo snapshot do PostgreSQL e retorna valores exatos como strings de unidades mínimas. Os resultados agrupam cada moeda separadamente. O saldo estimado do orçamento considera os custos aprovados acumulados na moeda do projeto e pode ficar negativo. As colunas de cobrança representam situações de preparos internos. Uma medição pode aparecer em mais de uma situação se o preparo rejeitado for substituído.

`GET /api/projects/:id/financial-overview/export` baixa o relatório com o mesmo filtro de competência e as permissões da consulta. O JSON acrescenta `schemaVersion` e `projectId` e preserva os montantes em strings de unidades mínimas para cada moeda. A interface de execução financeira oferece o download para o recorte consultado.

Combine `period` e `toPeriod` para consultar um intervalo inclusivo. Com apenas `toPeriod`, o recorte inclui todas as competências até a final. Com apenas `period`, o recorte inclui uma competência. A consulta e o JSON incluem `toPeriod` quando informado. O orçamento e seu saldo acumulado consideram o projeto inteiro em qualquer recorte.

Use `byPeriod=1` para incluir `periods` na consulta e no JSON. Cada linha traz a competência e a moeda com custos aprovados e preparos de cobrança por situação, usando as mesmas regras e o mesmo recorte dos totais por moeda. O detalhamento lista as competências com registros, em ordem crescente.

Use `asOf=AAAA-MM-DD` para consultar a execução registrada até o fim dessa data em UTC. O orçamento usa a última revisão aprovada disponível ou o valor original. Os custos entram após a aprovação, e um preparo de cobrança ainda sem parecer naquela data aparece em revisão. A competência continua sendo a do custo ou da medição. O JSON inclui o corte utilizado. A conferência dos custos indiretos com o razão fica disponível na consulta atual.

## Revisão do orçamento

`GET /api/projects/:id/budget-revisions` apresenta o orçamento original, o valor vigente e o histórico de revisões da filial. Em projetos sem revisões, o valor existente é apresentado como original e vigente. O gerente envia uma proposta de valor total em unidades mínimas, com evidência e justificativa. Há uma proposta pendente por projeto, e a controladoria decide com identidade distinta. A aprovação aplica o valor na moeda original do projeto e afeta na mesma transação a listagem e o quadro financeiro. A rejeição preserva o orçamento vigente e mantém o histórico para uma nova solicitação. O fluxo trata o orçamento interno do projeto, com o mesmo limite de valor já aceito para sua criação.

`GET /api/projects/:id/budget-revisions/export` baixa o JSON versionado que também está disponível no painel de revisões. O arquivo inclui o identificador do projeto, os valores original e vigente, as revisões com evidência, autoria, parecer e decisão e o indicador de truncamento. Os valores permanecem em texto, em unidades monetárias mínimas na moeda do projeto. O download usa as mesmas permissões e os mesmos limites da consulta.

`limit` aceita de 1 a 100 revisões e ativa o total do recorte e `nextCursor`. Envie esse UUID em `cursor` para avançar pela sequência das revisões do mesmo projeto. O painel e o download preservam o filtro de situação e os valores original e vigente do orçamento.

As duas rotas aceitam `status=PENDING|APPROVED|REJECTED`. O filtro seleciona as revisões antes do limite de 100, e o orçamento original e vigente corresponde ao projeto inteiro. A exportação registra a situação aplicada em `filters.status`.

### Conferência de contabilização dos custos indiretos

`GET /api/projects/:id/financial-overview/indirect-postings` consulta os custos indiretos aprovados do projeto. Use `period` no formato AAAA-MM para uma competência, ou combine com `toPeriod` para um intervalo inclusivo. Só `toPeriod` inclui as competências até o mês final. O filtro `evidenceReference` busca a referência completa sem diferenciar maiúsculas e minúsculas. `status=UNRESOLVED` reúne custos sem proposta, em revisão, rejeitados e divergentes. As páginas têm até 50 custos ordenados por competência e UUID decrescentes. Use o valor de `nextCursor` como `cursor` com os mesmos filtros para avançar. O resumo por moeda e situação abrange todas as páginas do período e da evidência consultados, independentemente do filtro de situação. A conferência usa a proposta mais recente e verifica origem, moeda, competência, vigência do lançamento e as duas partidas aprovadas no razão. O painel fica na execução financeira e o download em `download=1` exporta a mesma página.
