# Cadastro patrimonial

O responsável pelo cadastro registra o identificador, nome, data e valor de aquisição, valor residual, moeda e vida útil. O cadastro começa em rascunho. A gerência ativa ou baixa o ativo com data efetiva e justificativa, usando identidade distinta de quem o cadastrou. A identificação patrimonial é única por empresa. A consulta respeita a filial e os estados são preservados em uma trilha por ativo.

O cálculo usa depreciação linear mensal. Inclui o mês da ativação e exclui o mês da baixa, sem rateio diário. Divide o custo menos o residual pela vida útil em meses. Se houver resto do quociente inteiro, cada uma das primeiras parcelas recebe uma unidade monetária mínima até distribuir o resto. Isso fecha no valor residual quando o ativo permanece em uso durante toda a vida útil. Em caso de baixa, o saldo projetado fica no valor alcançado em seu último mês elegível.

O calendário mostra a projeção interna. A contabilização da depreciação segue o fluxo de revisão descrito abaixo. Escrituração fiscal, reavaliações e transferências requerem processos próprios.

`createAsset` e `actOnAsset` devem receber um cliente PostgreSQL vinculado a uma transação. `getAsset` inclui a trilha, `listAssets` lista até 100 cadastros por filial, e `getAssetSchedule` devolve os períodos e valores projetados. A migração `021-fixed-assets.sql` depende da estrutura de empresas e filiais.

O painel de ativos combina a situação com a busca por trecho literal do nome ou da identificação patrimonial, sem distinção entre maiúsculas e minúsculas. `GET /api/assets` aceita os parâmetros opcionais `status` (`DRAFT`, `ACTIVE` ou `DISPOSED`) e `q` (até 160 caracteres após remover espaços nas extremidades). A consulta aplica os filtros antes do limite, dentro da empresa e da filial do perfil autenticado.

`GET /api/assets/export` baixa a mesma consulta em JSON com `schemaVersion: 1`, `filters.status`, `filters.q` quando há termo de busca e `assets`. O arquivo traz até 100 ativos, preserva os valores em unidades monetárias mínimas e sinaliza com `truncated` quando há mais registros no recorte. O download refaz a consulta vigente com as mesmas permissões.

O filtro `currency` aceita três letras maiúsculas e combina com a situação e a busca. O painel exibe 50 ativos por página. As duas rotas aceitam `limit` de 1 a 100 e `cursor` com o UUID do último ativo da página anterior, na ordem decrescente de criação e UUID. Quando há paginação explícita, `total` é a contagem exata em texto antes do cursor e `nextCursor` indica a continuação. O JSON registra os parâmetros da página consultada.

Use `acquiredFrom`, `acquiredTo` ou ambos para filtrar pela data de aquisição cadastrada, com limites inclusivos em `AAAA-MM-DD`. Ao informar pelo menos uma data, o painel e o JSON exibem em `acquisitionSummary` a contagem e os totais exatos de custo e valor residual por moeda, como textos decimais. O resumo considera todo o recorte filtrado antes do cursor.

Use `asOf=AAAA-MM-DD` para listar ativos pela situação registrada até o fim do dia UTC. O corte se aplica ao cadastro, à ativação e à baixa antes dos filtros de situação, dos totais e da paginação. O painel abre o dossiê e a projeção de depreciação com a mesma data, e o download registra o corte em `filters.asOf`.

O histórico de cada ativo mostra o cadastro, a ativação e a baixa, com situação anterior e seguinte, data efetiva, hora de registro, autoria e justificativa quando houver. O dossiê `GET /api/assets/:id/export` reúne os dados e a trilha do cadastro em JSON versionado, com as mesmas permissões e o mesmo escopo de empresa e filial da consulta individual.

O painel oferece o download em `GET /api/assets/:id/schedule/export`. O arquivo JSON com `schemaVersion: 1` inclui a identificação e a situação vigente do ativo, as datas de ativação e baixa e o mesmo cronograma projetado da consulta. O download usa os dados vigentes da filial no momento da geração e preserva os valores em unidades monetárias mínimas.

O dossiê e o cronograma, no painel e no JSON, aceitam `asOf=AAAA-MM-DD`. O recorte considera o horário UTC de registro dos eventos até o fim do dia, e a data efetiva de cada evento visível continua sendo usada na projeção. O cronograma projeta a vida útil a partir da situação reconstruída. Se a baixa ainda era desconhecida naquela data, a projeção percorre a vida útil cadastrada. Se o ativo ainda estava em rascunho, a projeção fica vazia. Se o cadastro ainda não existia, a consulta retorna 404.

## Contabilização mensal

A gestão patrimonial pode encaminhar para revisão a depreciação positiva calculada pelo cronograma linear de um ativo para uma competência. A solicitação preserva o valor, as contas analíticas de despesa e de ativo e a justificativa. Um gestor contábil distinto avalia o registro. A aprovação revalida contas e cronograma, exige competência aberta e contabiliza as partidas no último dia do mês, no fuso contábil da empresa. Apenas um lançamento ativo é permitido por ativo e competência. A rejeição libera outra solicitação.

O razão é conciliado contra a solicitação aprovada. Uma baixa retroativa que exclua depreciação já contabilizada é bloqueada. O processo registra despesa e depreciação acumulada.

O painel de depreciação contábil permite baixar o dossiê de um ativo em `GET /api/assets/:id/depreciation/export`. O JSON versionado inclui as solicitações da consulta com competência, contas, valores exatos em unidades monetárias mínimas, autoria, justificativas, decisões e identificação do lançamento aprovado. O arquivo respeita as permissões da consulta e indica com `truncated` quando há mais de 100 solicitações.

A consulta e o JSON aceitam filtros combináveis por situação (`status`) e competência exata (`period`, em `AAAA-MM`), aplicados antes do limite. `GET /api/assets/:id/depreciation/:postingId/export` baixa o dossiê individual com a solicitação, o parecer e as partidas do razão vinculadas à depreciação aprovada. Solicitações pendentes ou rejeitadas têm `ledgerEntry: null`. O dossiê usa o mesmo escopo de empresa e filial da consulta.

Use `asOf=AAAA-MM-DD` para conferir a posição das solicitações de depreciação ao fim da data em UTC, no painel, na consulta e no JSON do histórico. A consulta classifica como pendente uma solicitação cujo parecer foi registrado depois do corte e omite os dados desse parecer e o vínculo ao razão. Os filtros de situação e competência usam esse recorte.

`GET /api/assets/depreciation-coverage?period=AAAA-MM` acompanha as parcelas positivas previstas na filial, incluindo ativos baixados após a competência. `status` admite `MISSING`, `PENDING` e `APPROVED`. Rejeições sem solicitação vigente entram como `MISSING`. O resumo totaliza o recorte filtrado por moeda e situação antes da paginação. Use `nextCursor` como `cursor` para avançar pela identificação patrimonial e `download=1` para obter a mesma página em JSON. Os valores previstos e das solicitações usam textos em unidades monetárias mínimas. O painel liga cada ativo ao cronograma ou à evidência da solicitação. A situação contabilizada corresponde à aprovação registrada e o dossiê individual permite conferir o lançamento no razão.

`amountState=ALL|MATCHED|DIVERGENT|WITHOUT_POSTING` inclui a conferência do valor e da moeda da solicitação vigente contra a previsão. A diferença `amountDifferenceMinor` é o valor da solicitação menos o previsto em unidades monetárias mínimas. Quando falta a solicitação ou a moeda diverge, a diferença é nula. O filtro vale para o resumo integral e para a página no painel e no JSON.

`currency` seleciona a moeda cadastrada do ativo. `q` busca um trecho literal da identificação patrimonial ou do nome, sem distinção de maiúsculas e minúsculas. Ambos os filtros se combinam com a situação e a conferência do valor e se aplicam antes do resumo e do cursor. O painel e o JSON preservam o recorte selecionado.

Use `reviewTiming=1` para incluir `reviewDays`, em texto decimal. O tempo é contado em períodos completos de 24 horas desde a abertura da solicitação até o parecer ou, para pendências, até o momento da consulta. Sem solicitação vigente, o campo é nulo. `minPendingDays` aceita de 0 a 3650 e seleciona somente solicitações pendentes que atingiram o mínimo, antes do resumo e da paginação. O painel e a exportação JSON usam o mesmo recorte.

Use `minScheduledMinor` e `maxScheduledMinor` para consultar uma faixa inclusiva do valor previsto, em unidades monetárias mínimas por ativo. Informe inteiros não negativos em texto. A faixa é aplicada antes dos totais e da paginação, e pode ser combinada com o filtro de moeda.

## Aquisição por aporte em bens

O gestor patrimonial pode solicitar a incorporação de um ativo em uso recebido como aporte de capital em bens. A solicitação guarda a referência do documento de aporte, a data, o custo e a moeda cadastrados e as contas analíticas escolhidas. A referência do documento fica exclusiva na empresa enquanto a solicitação estiver em revisão ou contabilizada. A rejeição permite corrigir e reenviar a solicitação.

O responsável contábil revisa o documento, o valor e as contas em separado. A aprovação debita o ativo e credita o patrimônio líquido na data de aquisição, em competência aberta. O lançamento integra a reconciliação do razão e preserva a evidência da decisão. O fluxo atende aporte em bens, enquanto as compras seguem pelo módulo de compras.

A listagem `GET /api/assets/:id/acquisition?reviewActions=1` indica por proposta se o perfil pode aprovar ou rejeitar. O diagnóstico considera perfil, autoria, situação, corte histórico e, para a aprovação, base, contas e calendário contábil. O painel apresenta o primeiro bloqueio e mantém a rejeição disponível quando permitida. A decisão revalida as condições na transação.

Gestão patrimonial e gerência contábil podem conferir a aquisição por compra no painel ou em `GET /api/assets/:id/acquisition/purchase-preview`, com `purchaseId`, `invoiceId` e `sku` da compra na mesma filial. A consulta localiza a linha e o lançamento original da nota, indica se houve estorno e compara quantidade, moeda e valor com o ativo. A pré-conferência pode ser baixada em JSON com `download=1`. A incorporação depende da reclassificação contábil e da movimentação de estoque da compra. A consulta não grava lançamentos, propostas ou alterações no patrimônio.

O painel de capitalização por aporte permite baixar o dossiê em `GET /api/assets/:id/acquisition/export`. O JSON com `schemaVersion: 1` inclui o identificador do ativo e as propostas da consulta, com a referência do documento, as contas, os valores em unidades monetárias mínimas, as justificativas, a autoria, a revisão e o vínculo com o lançamento aprovado. A exportação respeita os perfis e o escopo de filial da consulta e indica com `truncated` quando há mais de 100 propostas.

Na consulta e no download, `asOf` aceita uma data no formato `AAAA-MM-DD`. A visão histórica inclui as propostas criadas até o fim desse dia em UTC. Uma proposta revisada depois da data de corte aparece como pendente, com parecer e vínculo ao razão em branco. O filtro `status` considera essa situação histórica. O dossiê individual mostra a situação vigente.

## Baixa contábil sem receita

A gestão patrimonial solicita a baixa contábil depois da baixa operacional de um ativo capitalizado. O cálculo exige contabilização de todas as competências positivas de depreciação anteriores à baixa e uma única conta de depreciação acumulada. A solicitação registra o valor capitalizado, a depreciação aprovada, o valor residual contábil e a justificativa. Quando existe valor residual contábil, a solicitação indica a conta de despesa da perda.

A aprovação por um gestor contábil independente confere a base e lança, na data da baixa e em competência aberta, o crédito da conta original do ativo e os débitos da depreciação acumulada e da perda aplicáveis. A conciliação usa o registro aprovado. A rejeição permite encaminhar outra solicitação. Baixas com receita exigem um fluxo próprio.

A listagem `GET /api/assets/:id/disposal?reviewActions=1` informa `reviewActions.approve` e `reviewActions.reject` por proposta, com `allowed` e `blocker`. Quando há impedimento, `blocker` traz o código e a mensagem. O diagnóstico considera perfil, autoria, situação, corte histórico e, para a aprovação, a base contábil e o calendário vigentes. O painel mostra o motivo da aprovação indisponível e mantém a opção de rejeitar quando permitida. O comando revalida as condições no momento da decisão.

Gestão patrimonial e gerência contábil podem consultar a pré-conferência de alienação em `GET /api/assets/:id/disposal/sale-preview`, informando `saleId`, `invoiceId`, `shipmentId` e `sku` na mesma filial. A consulta mostra o valor contábil do ativo, a linha candidata da fatura, a quantidade devolvida e a evidência do lançamento da venda. O resultado hipotético usa o valor do item menos o valor contábil quando moeda, unidade, competência e evidências conferem. A efetivação depende de um vínculo formal entre venda e ativo e permanece bloqueada. Use `download=1` para baixar o mesmo JSON.

O painel de baixa contábil permite baixar o dossiê de um ativo em `GET /api/assets/:id/disposal/export`. O JSON com `schemaVersion: 1` inclui o identificador do ativo e as mesmas propostas da consulta, com justificativas, decisões, autoria, valores em unidades monetárias mínimas e identificação do lançamento aprovado. O arquivo respeita as permissões da consulta e sinaliza com `truncated` quando há mais de 100 propostas.

Use `asOf=AAAA-MM-DD` no histórico de baixa e no JSON para consultar a situação ao fim da data em UTC. O recorte considera as propostas já registradas e combina o filtro de situação com os pareceres disponíveis até o corte. Uma proposta decidida depois da data aparece pendente, sem autoria ou justificativa de revisão e sem vínculo contábil. O painel histórico identifica os links para os dossiês atuais e deixa a solicitação e a revisão disponíveis na consulta atual.

Antes de solicitar a baixa sem receita, consulte a base no painel patrimonial ou em `GET /api/assets/:id/disposal/preview`. A consulta acompanha aquisição, competências de depreciação ausentes, em revisão, divergentes ou conferidas, contas de depreciação acumulada e situação da competência de baixa. Uma competência ainda sem registros pode ser criada na efetivação conforme o calendário. Quando a base confere, a prévia informa o valor contábil e se a solicitação exige conta de perda. A escolha e a validação das contas analíticas continuam na solicitação e na revisão. Use `download=1` para baixar o mesmo JSON. O relatório respeita a filial e não grava propostas ou partidas.

Em cada linha da capitalização por aporte ou da baixa contábil, o painel oferece um dossiê individual em `GET /api/assets/:id/acquisition/:postingId/export` ou `GET /api/assets/:id/disposal/:postingId/export`. O JSON versionado combina a proposta e sua revisão com o lançamento aprovado, quando disponível. O vínculo é conferido por empresa, filial, módulo e UUID da proposta. As partidas do razão têm valores em unidades monetárias mínimas como texto. A consulta individual reaplica as permissões e pode localizar propostas antigas fora das primeiras 100 linhas.

Nos dossiês individuais de aquisição, depreciação e baixa, `check=1` compara competência, moeda e a sequência de partidas da proposta com o lançamento vinculado. `ledgerCheck` informa se o lançamento confere, diverge, está ausente ou ainda não foi contabilizado. O painel permite consultar a conferência de propostas aprovadas e baixar o resultado no mesmo JSON.

Se o razão contiver um estorno vinculado ao lançamento, a conferência inclui `REVERSED` entre as divergências e `reversalEvidence` com a contagem exata e a identificação, competência e data do estorno mais recente. O dossiê continua exibindo as partidas do lançamento original.

Os históricos de capitalização por aporte, depreciação e baixa aceitam o parâmetro opcional `status` com `PENDING`, `APPROVED` ou `REJECTED`. O filtro é aplicado antes do limite de 100 lançamentos e acompanha a exportação, onde aparece em `filters.status`.
