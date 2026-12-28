# Inventário cíclico do piloto

O estoquista abre uma contagem para um SKU com posição existente na filial e informa a quantidade física inteira. O controlador, com identidade diferente de quem abriu e de quem contou, aprova ou rejeita com justificativa. A aprovação ajusta apenas o saldo físico e preserva reservas. O movimento aponta para a contagem e pode ser consultado com a trilha de abertura, submissão e decisão.

A aprovação exige a mesma posição e o mesmo último movimento observados na abertura. Uma sequência de movimentações que termine no mesmo saldo também exige nova contagem. Uma contagem obsoleta ou cujo saldo ficaria abaixo da reserva pode ser rejeitada para liberar outra contagem.

`GET /api/inventory/counts` lista até 100 contagens recentes da filial e aceita `status` com `OPEN`, `COUNTED`, `APPROVED` ou `REJECTED`. O filtro é aplicado antes do limite e pode ser omitido para consultar todas as situações. A consulta é restrita a estoque e controle.

`GET /api/inventory/counts/export` baixa esse mesmo recorte como JSON versionado, com o filtro aplicado, as contagens e `truncated` quando houver mais de 100 resultados no recorte.

A fila e a exportação também aceitam `sku` (SKU completo), `countId` (UUID da contagem) e `result` (`UNCOUNTED`, `MATCH`, `SHORTAGE` ou `SURPLUS`). A comparação usa o saldo físico registrado na abertura da contagem. Os filtros são combináveis e se aplicam antes do limite.

`openedFrom` e `openedTo` filtram a abertura por datas inclusivas em UTC. Use `limit` (1 a 100) para paginar por data de abertura e UUID, do mais recente para o mais antigo. A resposta paginada informa `total` como texto decimal, `truncated` e `nextCursor`. Envie o cursor no parâmetro `cursor` com os mesmos filtros. O painel usa páginas de 50 e baixa o mesmo recorte com os totais no JSON.

O fluxo usa uma posição por SKU e filial. A aprovação aplica um ajuste quantitativo, sem avaliação monetária ou lançamento no razão. Lotes, endereços, unidades fracionárias, custeio da diferença e contabilização dos ajustes de inventário ficam pendentes.

## Histórico de estoque

`GET /api/stock/movements?sku=ABC-01&from=2026-12-01&to=2026-12-31` consulta os movimentos de um SKU na filial do perfil. Estoque e controle podem consultar. As datas são inclusivas e usam o fuso do estabelecimento, conforme a localização e a configuração contábil. O filtro usa a data em que o movimento foi registrado no estoque. Na carga de compras legadas, essa data é a do registro da migração.

Cada linha preserva a origem, a referência interna, a variação física e a variação da reserva. Os saldos após o movimento são calculados na ordem crescente dos identificadores, incluindo os registros anteriores ao recorte. Quantidades e identificadores são devolvidos como texto decimal para manter a precisão. A tela pode consultar até 100 linhas por página em ordem decrescente. Use `nextCursor` como `cursor` para continuar com os mesmos filtros.

Os filtros opcionais `sourceType` e `sourceId` aceitam o código exato da origem e o UUID da referência. Eles podem ser combinados e se aplicam à seleção dos movimentos e ao resumo. Os saldos de cada linha continuam a considerar todos os movimentos anteriores do SKU na filial.

O filtro opcional `effect` recorta movimentos que alteram somente o físico (`ON_HAND_ONLY`), somente a reserva (`RESERVED_ONLY`), ambos (`BOTH`) ou nenhum (`NONE`). O efeito pode ser combinado com a origem e a referência no painel, na API e no JSON. Ele afeta a lista e o resumo e preserva os saldos históricos e as conferências integrais.

O objeto `summary` soma os movimentos do recorte em todas as datas consultadas, independentemente do cursor e do limite da lista. `bySource` separa as origens observadas. As contagens e as variações física, reservada e disponível são textos decimais. A variação disponível é a diferença entre a variação física e a reservada.

`checkPosition=1` acrescenta ao painel, à API e ao JSON a conferência da posição atual do SKU na filial. Os saldos físico, reservado e disponível registrados são comparados com a soma de todos os movimentos do SKU, inclusive fora do intervalo e dos filtros da página. A diferença é a posição registrada menos a soma dos movimentos. O resultado distingue posição ausente (`NO_POSITION`), conferida (`MATCHED`) e divergente (`DIVERGENT`).

`checkPeriod=1` inclui `periodBalances` com saldos de abertura e fechamento e a variação do intervalo. A abertura soma movimentos anteriores ao início da primeira data local, e o fechamento inclui toda a data final local. O cálculo abrange todas as origens do SKU na filial, independentemente dos filtros e da página. Movimentos registrados com data anterior podem alterar um período já consultado.

`grossFlows=1` inclui os aumentos e as reduções brutas dos saldos físico, reservado e disponível em todo o recorte filtrado, antes da paginação. Os valores são inteiros em texto, e as reduções são expressas em magnitude positiva. A diferença entre aumentos e reduções corresponde à variação líquida. O disponível usa a diferença entre físico e reservado em cada movimento antes de separar aumentos e reduções.

`GET /api/stock/movements/export` usa os mesmos filtros, permissões e paginação. O arquivo JSON com `schemaVersion: 1` inclui o resumo integral do período, os detalhes da página e o próximo cursor. O painel oferece um download por página carregada e consulta o banco com os mesmos parâmetros no momento do download.

# Transferências entre filiais

Uma pessoa do estoque registra itens ativos, quantidades inteiras e referência única na filial de origem. A expedição baixa o saldo disponível para movimentos genéricos na origem e torna a transferência visível ao destino. Outra pessoa na filial de destino registra o recebimento por SKU, em etapas ou de uma vez. Cada etapa credita apenas as unidades recebidas e grava um movimento vinculado à transferência na filial responsável.

A consulta de transferências combina `status` (`DRAFT`, `IN_TRANSIT`, `RECEIVED` ou `CANCELLED`), SKU exato (`sku`), código exato do lote (`lotCode`) e trecho literal da referência (`reference`, sem distinção de maiúsculas e minúsculas). O SKU e o lote, quando combinados, correspondem ao mesmo item. O filtro é aplicado antes do limite, mantém todos os itens e o histórico das transferências selecionadas e preserva a visibilidade por filial, incluindo a restrição de rascunhos à origem.

`GET /api/stock/transfers/export` baixa em JSON versionado o recorte consultado com os mesmos filtros e permissões. O arquivo inclui os filtros aplicados e indica em `truncated` quando o recorte supera 100 transferências.

Use `direction=INBOUND|OUTBOUND` para selecionar as entradas ou saídas da filial. `limit` aceita de 1 a 100 registros. `total` conta todo o recorte antes da paginação. Use `nextCursor` em `cursor` para avançar pela data de criação e pelo UUID em ordem decrescente, com os mesmos filtros. O cursor precisa identificar uma transferência visível na filial. O painel baixa a página atual em JSON e preserva os filtros.

Use `minTransitHours` para selecionar transferências com saldo a receber a partir de um mínimo de 0 a 87.600 horas completas desde a expedição, inclusive. Recebimentos parciais preservam a data original da expedição. O painel, a contagem paginada e o JSON aplicam o mesmo filtro à situação registrada no instante de cada consulta.

O dossiê individual da transferência está disponível no painel e em `GET /api/stock/transfers/:id/export`. O JSON versionado contém os itens enviados, recebidos e pendentes, o histórico e as referências de recebimento. A origem pode consultar o dossiê desde o rascunho. O destino ganha acesso após a expedição.

Use `asOf=AAAA-MM-DD` na consulta e nos dois downloads de transferências para reconstituir a posição no fim da data em UTC. O recorte inclui somente transferências criadas até o corte e aplica as expedições, os cancelamentos e os recebimentos já registrados, inclusive parciais e legados. O destino ainda não vê uma transferência expedida depois da data de corte. O filtro `minTransitHours` mede a espera até o corte. No painel, as ações da transferência ficam disponíveis na consulta atual.

O estoque em trânsito permanece identificado pelo saldo a receber. Quando o saldo chega a zero, a transferência fica recebida. O cancelamento se aplica ao rascunho, antes de qualquer baixa. Reservas e lotes protegidos seguem os controles já usados no estoque. Documentos fiscais e devoluções de trânsito seguem processos próprios.

O recebimento aceita `items` com SKU e quantidade e exige uma `receiptReference` única na transferência quando os itens são informados. Sem `items`, o comando recebe todo o saldo pendente e aceita a referência como campo opcional. O histórico preserva as quantidades de cada etapa e a referência informada.

# Transferência de lotes identificados

Cada item da transferência admite um código de lote junto ao SKU. A expedição exige saldo reconciliado e disponível do lote, sem bloqueio de qualidade ou vencimento na origem. O sistema preserva o apontamento de produção original e grava a saída por lote na mesma transação que atualiza o estoque.

Cada recebimento confirma a combinação de SKU e lote. O saldo recebido entra em custódia identificada na filial de destino e aparece entre as unidades protegidas. A consulta apresenta lote, validade e origem.

`GET /api/stock/transferred-lots` aceita o filtro opcional `sku`, comparado pelo código completo após remover espaços das pontas e converter para maiúsculas. O painel aplica o filtro antes do limite de 100 resultados na filial de destino. As quantidades continuam em texto, e `truncated` indica quando o recorte tem mais de 100 lotes.

Use `expiryStatus=EXPIRED|DUE_SOON|VALID|WITHOUT_EXPIRY` para selecionar lotes vencidos, com vencimento no horizonte, com vencimento posterior ou sem validade registrada. A data local da filial de destino define a classificação. O horizonte é inclusivo, de hoje até `expiryDays` dias à frente, com padrão de 30 dias e limites de 0 a 365. Combine com `qualityStatus=HELD|CLEAR` e com SKU. A consulta detalhada e a opção `summary=1` mostram a data de referência e as contagens por validade e qualidade antes do limite. A rota `GET /api/stock/transferred-lots/export` baixa a lista e os mesmos filtros em JSON.

Envie `limit` de 1 a 100 para paginar por SKU, lote, origem e apontamento. Avance usando `nextCursor` como `cursor` com os mesmos filtros. O cursor precisa identificar um lote no recorte atual da filial. O painel navega em páginas de 50 lotes, mantém os totais de todo o recorte e baixa a página exibida.

`GET /api/stock/transferred-lots/trace/export` baixa a rastreabilidade por `sku` e `lotCode` em JSON com `schemaVersion: 1`. O arquivo usa os filtros da última consulta do painel e os dados vigentes na filial de destino. Preserva as quantidades em texto, até 25 origens e até 50 eventos de cada tipo por origem, com os indicadores de truncamento e os totais do histórico.

Use `reconcileDispatches=1` na consulta e no JSON para conferir cada despacho exibido. O campo `reconciliation` compara a quantidade documentada nos comprovantes com a registrada na custódia por recebimento e informa o que ainda aguarda recebimento. Os códigos `RECEIPT_OVER_DISPATCH` e `CUSTODY_RECEIPT_MISMATCH` identificam, respectivamente, recebimento acima da quantidade despachada e diferença entre comprovante e custódia, mesmo quando as diferenças se compensam no total.

O painel e o JSON aceitam `dispatchStatus=MATCHED|DIVERGENT` para selecionar a situação da conferência dos despachos antes do limite de eventos. A seleção já inclui a conferência e o campo `dispatchSummary` totaliza todos os despachos da origem por situação. Recebimentos pendentes podem estar sem divergências. Saldos, recebimentos e demais eventos preservam o histórico da origem.

A consulta e o JSON também aceitam `originBranchId` (identificador exato da filial de origem) e `reportId` (UUID do apontamento de produção). Os filtros são opcionais e combináveis e selecionam as origens antes do limite. O dossiê preserva todo o histórico de cada origem selecionada dentro do escopo da filial de destino.

### Liberação revisada de custódia

O armazém da filial de destino solicita a liberação para estoque genérico usando a referência de uma conferência física e a quantidade. A controladoria da mesma filial registra uma decisão independente. O saldo físico total permanece igual. As quantidades aprovadas deixam de compor a proteção de custódia e cada parcela da liberação é vinculada a um comprovante de recebimento, em ordem de entrada.

### Baixa identificada na filial de destino

O armazém também pode solicitar a baixa física de um lote em custódia pelo apontamento original, com quantidade, referência da conferência e justificativa. A aprovação independente revalida o saldo, a qualidade e o vencimento na filial de destino. A decisão aprovada baixa a posição física e o saldo protegido na mesma transação, com um movimento de estoque vinculado à solicitação e alocação por comprovante de recebimento. O dossiê distingue a baixa da liberação para estoque genérico. Reservas comerciais e vendas seguem fluxos próprios.

`GET /api/stock/transferred-lots/issues` aceita o filtro opcional `status` com `PENDING`, `APPROVED` ou `REJECTED`. A consulta aplica o filtro antes do limite de 100 solicitações da filial e informa truncamento considerando o recorte solicitado. Sem filtro, a fila inclui todas as situações.

`GET /api/stock/transferred-lots/releases` também aceita `status` com `PENDING`, `APPROVED` ou `REJECTED`, aplicado antes do limite de 100 solicitações da filial. O painel usa o filtro para consultar o histórico de liberações.

`GET /api/stock/transferred-lots/releases/export` baixa a mesma fila em JSON, com `schemaVersion`, `filters.status` e o indicador `truncated`. As quantidades são registradas como texto decimal.

Lotes com validade registrada ou com bloqueio de qualidade na origem permanecem protegidos. A aprovação confere novamente as restrições e o saldo. O registro conserva a solicitação, o parecer e as parcelas, e nunca altera os comprovantes originais. A liberação mantém a rastreabilidade da transição no histórico. As movimentações posteriores de unidades liberadas seguem o estoque genérico.

`GET /api/stock/transferred-lots/issues/export` baixa a fila de baixas em JSON, com a situação consultada, as quantidades em texto decimal e a indicação de truncamento. O download usa as mesmas permissões e o mesmo escopo da consulta.

### Estorno de baixa com retorno físico conferido

O armazém registra a evidência de devolução integral da baixa aprovada. A revisão independente restaura o saldo físico com um movimento vinculado ao estorno e recompõe o saldo protegido nos comprovantes de recebimento originais. O lote devolvido continua sujeito aos mesmos bloqueios de validade e qualidade. A baixa, as alocações e as decisões anteriores permanecem no histórico, e o dossiê mostra a quantidade estornada e a baixa líquida.

`GET /api/stock/transferred-lots/issue-reversals` lista os estornos da filial e aceita o filtro opcional `status` com `PENDING`, `APPROVED` ou `REJECTED`. O filtro é aplicado antes do limite de 100 solicitações. As baixas elegíveis para solicitar estorno continuam sujeitas ao próprio limite de 100.

O painel baixa a última consulta em JSON versionado por `GET /api/stock/transferred-lots/issue-reversals/export`. O arquivo inclui o filtro de situação, os estornos, as baixas elegíveis e o indicador de truncamento, com as mesmas permissões por filial e quantidades inteiras em texto.

Os filtros `sku` e `issueId` correspondem ao SKU exato e ao UUID da baixa e se aplicam aos estornos e às baixas elegíveis. `limit` aceita de 1 a 100 estornos por página. Use o `nextCursor` como `cursor` na mesma consulta para continuar pela data de registro e UUID. Com paginação, a resposta informa o `total` de estornos em texto no recorte antes da página. A lista de baixas elegíveis conserva seu próprio limite de 100, informado por `eligibleTruncated` quando atingido com registros restantes. O painel usa 50 estornos por página e exporta a consulta exibida.

O dossiê individual em `GET /api/stock/transferred-lots/issue-reversals/:id/export` inclui a solicitação e o parecer, a baixa original com sua revisão, os comprovantes que receberam as alocações da baixa e os movimentos físicos vinculados à baixa e ao estorno. O mesmo recorte por filial é aplicado a todos os registros. O dossiê sinaliza truncamento quando houver mais de 100 alocações ou movimentos.

### Conferência de custódia no destino

`GET /api/stock/transferred-lots/reconciliation` confere por SKU os comprovantes de recebimento, as alocações das liberações e baixas aprovadas, os movimentos de baixa e estorno e o total protegido em relação ao saldo físico livre da filial. Aceita `sku` e `limit` de 1 a 100. A consulta mantém no recorte lotes com custódia esgotada e prioriza os SKUs com divergências.

As quantidades são inteiros textuais. A baixa reportada é líquida de estornos, que aparecem também em coluna própria. A proteção total do SKU inclui as demais fontes de bloqueio de estoque. A conferência é somente leitura.

`GET /api/stock/transferred-lots/reconciliation/export` gera o relatório JSON versionado com os filtros efetivos, as quantidades, as divergências e o indicador de truncamento. O painel usa os parâmetros da última consulta. O download lê os dados vigentes com as mesmas permissões e o mesmo limite.

Com `pagination=1`, os SKUs são consultados por situação e código, com divergências primeiro. `filteredCount` informa o total de SKUs de todo o recorte, e `nextCursor` alimenta o parâmetro `cursor` da próxima página. O painel conserva os filtros ao avançar e baixa o JSON da página exibida. Mudanças de situação entre consultas podem alterar a posição de um SKU na fila.

Com `summary=1`, o painel e o JSON apresentam as contagens exatas de SKUs conferidos e divergentes e a contagem por tipo de divergência. Os totais consideram todo o recorte filtrado, inclusive SKUs fora da página. Um SKU que apresente várias divergências entra na contagem de cada tipo correspondente.

Com `sku` e `details=1`, a consulta e seu JSON detalham os comprovantes, as alocações aprovadas e os movimentos divergentes do SKU na filial de destino. Cada grupo traz até 50 evidências e indica truncamento. Valores ausentes aparecem como `null`. O painel abre as evidências do SKU e mostra os valores esperados e registrados.

Acrescente `evidenceScope=ALL` para incluir também os registros conferidos, com divergências primeiro. O painel individual usa esse recorte para qualquer resultado de conciliação. Cada grupo inclui `total`, a contagem exata antes do limite, e `truncated` identifica quando o JSON exibe apenas parte das evidências.

Na conciliação de custódia, `physicalGap=1` exibe `physicalGapQuantity`, a diferença positiva entre o total protegido no SKU e o estoque físico livre após reservas. Os limites inclusivos `minPhysicalGap` e `maxPhysicalGap` aceitam inteiros não negativos. O filtro se aplica antes da paginação e dos totais, e o JSON preserva as quantidades exatas em texto.

A consulta e o JSON também aceitam `status=MATCHED|DIVERGENT` e `issue` com um código da lista de divergências, como `MOVEMENT_MISMATCH`. Os filtros são combináveis, aplicados ao resultado da conferência antes do limite e mantêm todos os códigos encontrados em cada SKU selecionado. Cada linha no painel oferece o download individual da conferência do SKU.

### Conferência de ajustes de inventário

`GET /api/stock/inventory-adjustments` aceita o filtro de rastreio `status` com `TRACE_CONFIRMED`, `ZERO_DIFFERENCE`, `MISSING_MOVEMENT` ou `DIVERGENT`. O campo `summary` conta as contagens aprovadas no mesmo recorte da filial, depois dos filtros de data, SKU e rastreio e antes do limite da lista. Os totais são inteiros textuais.

Cada linha inclui o diagnóstico `postingReadiness`. A competência analisada (`period`, no formato AAAA-MM) usa o instante de aprovação da contagem no fuso da política contábil da empresa. O campo `periodStatus` indica política ausente, competência não cadastrada, aberta ou fechada. O diagnóstico aponta separadamente as pendências de rastreio físico, calendário, valoração de estoque e regra de lançamento. A contagem sem diferença e sem movimento dispensa lançamento. Esse diagnóstico é consultivo.

Use o filtro `periodStatus` com `OPEN`, `CLOSED`, `PERIOD_MISSING` ou `POLICY_MISSING` para selecionar ajustes pela situação da competência contábil. O painel e o JSON preservam o parâmetro ao paginar. O resumo usa todos os ajustes do recorte filtrado.

`period` seleciona a competência contábil exata no formato AAAA-MM, de acordo com o fuso da política contábil. Sem datas de aprovação explícitas, o recorte cobre toda a competência, inclusive quando o dia na filial avança para outro mês. O parâmetro se combina com os filtros de rastreio e situação da competência e permanece na consulta paginada e na exportação.

`countId` busca uma contagem aprovada pelo UUID completo na filial. Nesse modo, apenas os limites de data informados se aplicam. O filtro combina com SKU, rastreio e competência, inclusive para localizar contagens anteriores ao intervalo padrão. A consulta e o JSON informam o UUID normalizado.

`GET /api/stock/inventory-adjustments/export` baixa a página em JSON com `schemaVersion: 1`, usando a mesma permissão, o mesmo resumo e o mesmo limite da consulta. Use `nextCursor` como `cursor` para avançar com o período e os filtros da página anterior. A consulta ordena por data e hora de aprovação e usa o UUID da contagem como desempate. O painel mantém o período resolvido e os filtros ao avançar ou baixar a página. O resumo continua considerando todas as contagens do recorte.

O campo `reviewStep` sugere a próxima etapa aplicável em ordem de dependência. `NO_ADJUSTMENT` indica contagem sem ajuste. `VERIFY_MOVEMENT`, `REVIEW_CALENDAR`, `REVIEW_POSTING_RULE`, `REVIEW_VALUATION_BASIS`, `REVIEW_POSTING_AMOUNT` e `RECONCILE_VALUATION` apontam a primeira conferência ainda necessária. `AWAIT_OFFICIAL_VALUATION` indica documentação conciliada e integração oficial ainda pendente. O painel consulta cada etapa com `reviewStep` antes da paginação. O resumo `workflow` mantém as contagens por etapa sob os demais filtros, mesmo com a etapa selecionada ou depois do cursor.

O quadro `valuationImpact` reúne todos os movimentos confirmados no recorte, inclusive com filtro por etapa, antes da paginação. Por competência e moeda, mostra contagens de ajustes, bases documentais aprovadas e declarações conciliadas, além dos totais absolutos de faltas e sobras e do efeito líquido com sinal. Movimentos conferidos sem base válida aparecem com moeda nula e sem valor demonstrado no painel. Os valores e as contagens são strings inteiras exatas no JSON. O quadro representa evidência documental para a integração com a valoração oficial.

`GET /api/stock/inventory-adjustments/:id/export` baixa o dossiê de uma contagem aprovada da própria filial, inclusive anterior ao intervalo padrão. O JSON contém `schemaVersion: 1` e `adjustment` com a decisão, as quantidades, os movimentos conferidos e a situação de valoração e contabilização. O link fica nas evidências da contagem no painel de conferência.

`POST /api/stock/inventory-adjustments/:id/valuation-preview` simula a valoração de uma contagem aprovada da própria filial com movimento físico conferido. Envie `currency` com três letras e `unitCostMinor` como inteiro não negativo em unidades monetárias mínimas. Use uma string para preservar valores além da precisão inteira do JavaScript. A resposta registra as premissas, a diferença física, o efeito monetário com sinal e a evidência da contagem, incluindo os bloqueios para lançamento. A simulação pode consultar competências históricas e tem caráter informativo, sem aplicar a valoração ou contabilizar a diferença.

`GET /api/stock/inventory-adjustments/:id/valuation-bases` consulta as bases documentais de uma contagem aprovada na própria filial, com limite de 100 registros e indicação de truncamento. A gestão contábil propõe a base na mesma rota com `POST`, informando `currency`, `unitCostMinor`, `evidenceReference` e `reason`. O registro congela o movimento físico conferido, o custo unitário, a diferença física e o efeito monetário com sinal.

A controladoria decide em `POST /api/stock/inventory-adjustments/:id/valuation-bases/:basisId/review`, com `decision` (`approve` ou `reject`) e `reason`. A aprovação exige revisão independente e reconfirma o movimento original. Uma proposta rejeitada permite novo envio. A proposta pendente ou aprovada impede outro registro para o mesmo ajuste. A consulta e a exportação do diagnóstico mostram `DOCUMENTED_COST_BASIS` e `postingReadiness.valuationBasis` quando a base aprovada ainda corresponde ao movimento conferido. O bloqueio para lançamento permanece até a integração com a valoração oficial do estoque.

`GET /api/stock/inventory-adjustments/:id/valuation-bases/:basisId/export` baixa o dossiê de uma base em qualquer situação. O JSON versionado preserva os valores documentados em texto, a proposta e a decisão. O campo `currentTrace` informa se existe um movimento físico conferido e se ele é o mesmo da base. O painel mantém a consulta das bases quando o rastreio atual está divergente, e o download exige acesso à filial da contagem.

`GET /api/stock/inventory-adjustments/:id/cost-sources` consulta até 50 recebimentos vigentes do SKU na própria filial, registrados até a aprovação da contagem. Use `purchaseId` para restringir a um pedido e `download=1` para baixar a evidência em JSON. A consulta confere as quantidades, preços e totais registrados no recebimento e compara o total com o débito de estoque e o crédito de transição no razão. Somente uma referência conferida calcula o efeito indicativo pela multiplicação do preço unitário pelo ajuste físico. A consulta preserva a moeda original e o processo de aprovação da base documental.

Use `currency` para restringir as referências à moeda do pedido antes do limite de 50 registros. Com `includeReversed=1`, a consulta inclui recebimentos registrados até a aprovação da contagem que hoje estão estornados. Estornos do recebimento ou do lançamento no razão aparecem como `REVERSED_REFERENCE`. Essas linhas ficam disponíveis para auditoria no painel e no JSON. A proposta documental exige uma referência vigente e conferida.

A gestão contábil pode propor uma base a partir dessa referência pelo painel ou pelo mesmo `POST /valuation-bases` com `receiptSource` contendo `purchaseId` e `receiptId`, além de `reason`. Nesse fluxo, o ERP obtém a moeda e o custo unitário do recebimento conferido. A proposta e o dossiê preservam o vínculo imutável com pedido, recebimento e lançamento no razão. A controladoria volta a conferir a origem e sua vigência ao aprovar. A aprovação segue como evidência documental, e o lançamento continua condicionado à valoração oficial.

Quando a origem de uma base aprovada perde validade, a gestão contábil pode solicitar a retirada pelo painel ou por `POST /valuation-bases/:basisId/withdrawals`, com `reason`. A controladoria registra parecer independente em `POST /valuation-bases/:basisId/withdrawals/:withdrawalId/review`, com `decision` e `reason`. A aprovação revalida a perda de validade da origem e exige que qualquer conferência de valoração pendente tenha recebido parecer. A base retirada preserva os valores e a aprovação original, assim como as conferências históricas da mesma base. A retirada libera uma nova proposta documental. O dossiê inclui as solicitações e os pareceres de retirada.

`GET /api/stock/inventory-adjustments/:id/posting-preview` mostra a prévia contábil à gestão contábil e à controladoria da filial. O cálculo exige movimento físico conferido, competência aberta, regra aplicável aprovada e base documental aprovada para o mesmo movimento. A resposta usa o módulo do valor da base para montar débitos e créditos balanceados, em unidades monetárias mínimas e com valores exatos em strings. Uma base de custo zero retorna total zero e nenhuma partida. O cenário mantém o status bloqueado e a pendência de valoração oficial no diagnóstico.

Com base aprovada e vinculada ao movimento atual, `postingReadiness.ledgerAmount` informa `amountMinor`, `maxLineAmountMinor` e `status` (`WITHIN_LIMIT`, `OUT_OF_RANGE` ou `ZERO_VALUE`). O estado `OUT_OF_RANGE` acrescenta `LEDGER_AMOUNT_OUT_OF_RANGE` aos bloqueios. Se o calendário, a regra e a base já estão conferidos, a fila indica `REVIEW_POSTING_AMOUNT` antes da conciliação documental. A prévia conserva o valor e as partidas teóricas para conferência no painel e no JSON.

`GET /api/stock/inventory-adjustments/:id/valuation-reconciliations` lista até 100 conferências de valoração declarada por contagem aprovada para a gestão contábil e a controladoria da filial. A gestão contábil registra uma referência externa com `POST` no mesmo caminho, informando `valuationReference`, `movementId`, `currency`, `quantityDelta`, `valueDeltaMinor` e `reason`. Movimento, quantidade e valor são strings inteiras exatas. As diferenças de movimento, moeda, quantidade e montante ficam disponíveis em `mismatches`.

A controladoria decide em `POST /api/stock/inventory-adjustments/:id/valuation-reconciliations/:reconciliationId/review`, com `decision` e `reason`. A aprovação exige autor distinto, valores idênticos à base documental e rastreio físico ainda conferido. Uma rejeição permite nova declaração. O diagnóstico do ajuste e sua exportação mostram a conferência aprovada enquanto ela corresponder à base do movimento atual. A referência é declarada e segue pendente de integração com a valoração oficial antes de lançar no razão.

Quando a base aprovada está vinculada a um recebimento, a criação e a aprovação da conferência revalidam o recebimento sob a trava do pedido e cotejam o lançamento, a moeda e o custo unitário com a base original. Uma origem estornada, indisponível ou alterada impede esses dois passos. A controladoria pode rejeitar uma conferência pendente e registrar o motivo no histórico.

`GET /api/stock/inventory-adjustments/:id/valuation-reconciliations/:reconciliationId/export` baixa o dossiê específico em JSON versionado, disponível à gestão contábil e à controladoria da filial. O dossiê preserva a declaração, a revisão e a base documental vinculada, com valores exatos lado a lado para movimento, moeda, quantidade e montante. Também mostra se o movimento declarado segue conferido no ajuste atual e quais bloqueios de contabilização permanecem. O acesso por identificadores independe da paginação da fila e do histórico da contagem.

Na fila, use `currency` com `minVarianceMinor`, `maxVarianceMinor` ou ambos para filtrar a diferença absoluta entre o valor declarado e o documentado. Os limites inclusivos são inteiros não negativos em unidades monetárias mínimas. O recorte considera somente declarações na mesma moeda da base e se aplica à fila, aos totais e ao JSON antes da paginação.

`GET /api/stock/inventory-adjustments/valuation-reconciliations` consulta a fila de conferências da própria filial para gestão contábil e controladoria. Os filtros podem combinar `status`, `sku` exato, `comparison` (`MATCHED` ou `MISMATCHED`) e `mismatch` (`MOVEMENT`, `CURRENCY`, `QUANTITY` ou `AMOUNT`). O filtro `direction` seleciona `SHORTAGE` (falta) ou `SURPLUS` (sobra) pela diferença física da contagem. A classificação compara os campos declarados com a base documental. A fila também informa `currentTrace.status` do ajuste e `currentTrace.movementConfirmed` do movimento declarado. Use `trace=CONFIRMED` para declarações cujo identificador corresponde ao movimento físico conferido e `trace=UNCONFIRMED` para as demais. O resumo traz as contagens exatas `traceConfirmed`, `traceUnconfirmed`, `total`, `matched`, `mismatched` e `byMismatch` em strings decimais para o recorte completo, antes do cursor e do limite. Um registro com divergências em mais de um campo conta uma vez em `mismatched` e uma vez em cada tipo aplicável de `byMismatch`. O limite padrão é 50 e aceita de 1 a 100. Cada página usa a ordem decrescente da sequência do registro. Use `nextCursor` como `cursor` com os mesmos filtros para consultar registros anteriores. A fila mostra a referência declarada, situação, autoria, datas e códigos de divergência. `GET /api/stock/inventory-adjustments/valuation-reconciliations/export` exporta a mesma página e o resumo do recorte com `schemaVersion: 1`.

Na fila de conferências, o filtro opcional `currency` aceita um código de três letras e seleciona a moeda da base documental vinculada. O filtro faz parte do recorte do resumo, da paginação e da exportação JSON. Uma divergência com a moeda declarada continua identificada por `mismatch=CURRENCY`.

Use `createdFrom` e `createdTo` (AAAA-MM-DD) para recortar a data de criação da conferência. Cada limite é opcional e inclusivo no fuso da filial, informado em `timeZone` quando há filtro por data. As datas se aplicam antes dos totais, do cursor e do limite de registros. A consulta e a exportação JSON mantêm o mesmo recorte.

Use `reviewedFrom` e `reviewedTo` (AAAA-MM-DD) para consultar conferências com parecer registrado no intervalo inclusivo do fuso da filial. Os limites são opcionais e se aplicam aos totais, à paginação e à exportação. Se houver um limite de data de parecer, a consulta inclui apenas conferências decididas.

Use `asOf` (AAAA-MM-DD) para consultar as declarações e os pareceres existentes até o fim da data no fuso da filial. Uma declaração decidida depois do corte aparece pendente e sem data de parecer. Os filtros de situação e data de parecer, os totais, a paginação e o dossiê individual usam esse recorte. O dossiê também usa o corte para identificar a situação da base documental e as substituições da declaração. `currentTrace` e `postingReadiness` descrevem a situação atual.

O quadro `pendingAging` conta conferências pendentes no recorte completo, antes do cursor. Os dias corridos são calculados no fuso da filial entre a criação e `reviewAsOf` (AAAA-MM-DD). Se esse parâmetro for omitido, o cálculo usa `asOf` ou, na consulta atual, a data local de hoje. A resposta informa a data e o fuso usados, as faixas de 0 a 2, 3 a 7, 8 ou mais dias e a quantidade criada depois da data de referência. Para uma pendência criada até essa data, a linha informa `reviewAgeDays`. O painel reutiliza a mesma data na navegação e no download JSON.

Selecione uma faixa no quadro ou use `reviewAgeBand` para restringir a fila a conferências pendentes nessa faixa. Os valores aceitos são `DAYS_0_TO_2`, `DAYS_3_TO_7`, `DAYS_8_OR_MORE` e `CREATED_AFTER`. A lista, as contagens e os valores por moeda são recalculados antes da paginação. O quadro `pendingAging` mantém os totais de todas as faixas sob os demais filtros, inclusive no download.

O quadro `totalsByCurrency` agrupa as conferências e as bases documentais distintas pela moeda da base. Os campos `shortageMinor` e `surplusMinor` usam magnitudes não negativas nas unidades monetárias mínimas. Cada base contribui apenas uma vez, inclusive quando o recorte contém uma declaração rejeitada e sua sucessora. Valores e contagens usam strings decimais exatas e cobrem todo o recorte, antes do cursor e do limite.

Cada conferência informa `amountVarianceMinor`, calculado como o valor declarado menos o da base documental. A diferença é nula quando as moedas divergem. Antes do cursor e do limite, `varianceByCurrency` totaliza as diferenças positivas, a magnitude das negativas e o saldo líquido, por moeda da base. O quadro conta declarações feitas na mesma moeda e em outra moeda. Cada declaração do recorte contribui individualmente, inclusive revisões rejeitadas quando elas estão incluídas nos filtros.

Cada linha inclui `declared` e `documented` com o movimento, a moeda, a quantidade e o valor usados na comparação. Movimento, quantidade e valor são strings, o que preserva a precisão também na exportação JSON. A mesa permite conferir os dois lados na própria fila.

O filtro opcional `reference` seleciona por trecho literal da referência declarada, sem distinção entre maiúsculas e minúsculas. A consulta remove espaços nas pontas e aplica o filtro ao recorte inteiro antes dos totais e do cursor. A exportação mantém o mesmo recorte e inclui o valor em `filters.reference`.

`GET /api/stock/inventory-adjustment-rules` consulta o histórico de regras contábeis da filial com filtros opcionais `direction` e `status`. A gestão contábil propõe uma regra via `POST` no mesmo caminho, informando `direction`, `debitAccount`, `creditAccount` e `reason`. Para sobra (`SURPLUS`), use débito em ativo e crédito em receita. Para falta (`SHORTAGE`), use débito em despesa e crédito em ativo. Ambas as contas devem ser ativas e postáveis. Há até uma proposta pendente por direção e filial.

A controladoria decide a proposta em `POST /api/stock/inventory-adjustment-rules/:id/review`, com `decision` (`approve` ou `reject`) e `reason`. A aprovação revalida as contas, exige outro autor e preserva a versão decidida. O campo `postingReadiness.rule` mostra a última regra aprovada na direção do ajuste, desde que suas contas continuem elegíveis. A regra elimina a pendência de configuração. A valoração permanece necessária para preparar o lançamento.

Na mesma rota de criação de uma declaração de valoração, envie `supersedesId` para reapresentar uma conferência rejeitada da mesma contagem, filial e base documental. O painel oferece essa ação junto à conferência rejeitada. Cada registro rejeitado admite uma única reapresentação e o histórico e o dossiê vinculam os dois documentos. A nova declaração começa pendente e exige revisão independente.

A consulta das bases aprovadas e o dossiê individual mostram `receiptSourceStatus` quando há um recebimento vinculado. A verificação atual confirma o vínculo ou sinaliza estorno, recebimento indisponível, evidência incompleta, lançamento ausente, divergência com o razão ou alteração de preço, moeda ou referência. O parecer original e os valores documentados permanecem no histórico.

O painel e `GET /api/stock/inventory-adjustments/:id/posting-evidence` conferem a prontidão documental do ajuste em um único retrato transacional. A consulta verifica movimento físico, competência, regra aprovada, base documental, vigência da origem vinculada, solicitação de retirada pendente, declaração conciliada e limite monetário. Ajustes sem diferença retornam `NOT_REQUIRED`. Quando as verificações internas são satisfeitas, o relatório retorna `DOCUMENTARY_READY` e mantém a valoração oficial pendente. Use `download=1` para obter o JSON.

O painel e `GET /api/stock/inventory-adjustments/:id/valuation-readiness` conferem as evidências para integrar a valoração oficial. Além da prontidão documental, exigem origem em recebimento com lançamento conferido no razão e a última minuta com aprovação independente ainda vigente. O relatório identifica a origem, a conferência, a minuta aprovada e os campos que mudaram desde o registro. `EVIDENCE_COMPLETE` confirma que as evidências permitem registrar a valoração. Use `download=1` para baixar o mesmo retrato em JSON.

A controladoria registra uma valoração oficial por contagem em `POST /api/stock/inventory-adjustments/:id/official-valuation`, informando o `evidenceId` da minuta conferida e a justificativa. A operação exige competência aberta e autor diferente de quem aprovou a minuta. O registro preserva a minuta com moeda, valores exatos, partidas previstas, conciliação e origem de custo. A consulta de prontidão passa a informar `officialValuation=RECORDED` e distingue evidência vigente de evidência desatualizada. O lançamento no razão permanece uma etapa posterior.

A gestão contábil lança o ajuste em `POST /api/stock/inventory-adjustments/:id/post`, com o `evidenceId` da valoração vigente e uma justificativa em `reason`. A operação exige autoria distinta de quem registrou a valoração, competência do instante da aprovação da contagem aberta e contas de débito e crédito ativas e postáveis. O razão recebe uma única partida balanceada com os valores exatos da minuta, sob o módulo `inventory_adjustment`. O registro do lançamento e as partidas são gravados na mesma transação. A consulta de prontidão inclui `posting` e a fila identifica os ajustes lançados no razão.

A controladoria pode estornar o lançamento em `POST /api/stock/inventory-adjustments/:id/reverse-posting` com `effectiveOn` (data contábil no formato AAAA-MM-DD) e `reason`. A data deve ser igual ou posterior à data local do lançamento original e pertencer a uma competência aberta. A operação exige autoria distinta do lançador e contas postáveis. Ela cria uma única partida com os débitos e créditos invertidos, vincula o estorno ao lançamento original e preserva os movimentos físicos. A consulta de prontidão e o JSON mostram `posting.reversal`, e a fila permite selecionar `reviewStep=REVERSED`.

O painel confere o ciclo contábil por ajuste em `GET /api/stock/inventory-adjustments/:id/accounting-cycle`. A consulta identifica valoração ou lançamento pendentes e compara as partidas e os metadados esperados do lançamento e do estorno com o razão efetivo. O relatório detalha partidas ausentes, adicionais ou divergentes, com saldo líquido por moeda e conta. Use `download=1` para obter a mesma conferência em JSON.

A controladoria pode registrar um retrato imutável da conferência interna com justificativa quando o ajuste está em `DOCUMENTARY_READY`. O painel e `POST /api/stock/inventory-adjustments/:id/posting-evidence/records` preservam autoria, data, conteúdo e condição da valoração oficial. No histórico paginado, a gestão contábil e a controladoria da filial podem baixar cada registro original. O `GET /api/stock/inventory-adjustments/:id/posting-evidence/records/:recordId` devolve o retrato original mesmo após alterações na prontidão. Acrescente `/comparison` ao caminho para identificar os campos alterados em relação à documentação vigente. As duas consultas aceitam `download=1` para baixar o JSON.

Um relatório em `DOCUMENTARY_READY` inclui `postingDraft` com competência, moeda, montante e as duas partidas equilibradas da regra aprovada. O montante vem da base documental conciliada. Débitos e créditos são expressos em unidades monetárias mínimas como strings decimais. A minuta aparece no painel e integra o retrato imutável para conferência. A operação é documental e preserva o razão. Registros históricos criados antes da minuta mantêm o conteúdo original e a comparação usa os campos gravados na época.

A gestão contábil da filial pode emitir um parecer por registro que contém minuta. Use `POST /api/stock/inventory-adjustments/:id/posting-evidence/records/:recordId/review` com `decision` igual a `approve` ou `reject` e uma justificativa em `reason`. A revisão exige um responsável distinto do autor do registro. A aprovação confere a documentação atual e exige a mesma minuta vigente em competência aberta. Uma minuta desatualizada pode receber parecer de rejeição. O parecer é imutável e aparece no histórico, na comparação e na consulta individual, no campo `review`, com decisão, justificativa, responsável e data. A valoração oficial continua pendente no razão.

Com `validity=1` no `GET /api/stock/inventory-adjustments/:id/posting-evidence/records`, o ERP faz uma única conferência atual para comparar todos os registros da página no mesmo retrato transacional. O painel e o JSON mostram `validity=CURRENT|OUTDATED`, a presença de minuta no registro original em `hasPostingDraft` e os totais da página em `validitySummary`. Use `cursor` para avançar e `download=1` para baixar a página em JSON.

No histórico, selecione uma minuta como referência para comparar com outra minuta da mesma contagem, inclusive entre páginas. A rota `GET /api/stock/inventory-adjustments/:id/posting-evidence/records/comparison` recebe identificadores distintos em `from` e `to`. A resposta inclui os dois registros congelados, os pareceres que estiverem registrados e os campos documentais alterados. Os deltas de valor total, débito e crédito são calculados como `to` menos `from` em unidades monetárias mínimas. Em moedas distintas, os deltas são `null` e a comparação mantém os valores originais de cada lado. O parâmetro `download=1` baixa o dossiê em JSON. A operação é somente de leitura.

A comparação com a documentação atual, em `GET /api/stock/inventory-adjustments/:id/posting-evidence/records/:recordId/comparison`, mostra as evidências antes e depois em `documentChanges` e identifica os bloqueios novos e resolvidos em `blockerChanges`. `draftComparison` informa a disponibilidade da minuta em cada lado. Quando ambos têm minuta, a resposta detalha as partidas alteradas por conta e calcula a diferença de valor em unidades monetárias mínimas para a mesma moeda. Os deltas são `null` com moedas distintas ou quando falta uma das minutas. O painel e o download JSON usam a mesma comparação.

Acrescente `reviewReadiness=1` à comparação para conferir a disponibilidade de aprovação e rejeição para o perfil autenticado. Em `reviewReadiness`, `approveBlockedBy` e `rejectBlockedBy` informam a primeira restrição de cada decisão, com valor nulo quando disponível. A fila revalida a documentação ao abrir o formulário de parecer. O comando de parecer consulta novamente as evidências antes de gravar a decisão.

A fila de minutas e pareceres da filial, em `GET /api/stock/inventory-adjustments/posting-drafts`, permite selecionar o SKU exato e a situação `decision=PENDING|APPROVED|REJECTED`. Os totais de parecer consideram toda a seleção de SKU antes do filtro de decisão. A fila contém somente os registros com minuta, em ordem de registro decrescente, e devolve `nextCursor` para avançar mantendo o recorte. O limite padrão e máximo é de 50 registros. Com `validity=1`, a consulta verifica a vigência da minuta em um retrato transacional, uma vez por contagem na página, e o limite padrão e máximo passa a 10. Use `download=1` para exportar a página em JSON. A gestão contábil pode abrir o dossiê e emitir parecer pelo painel.

Use `period=AAAA-MM` para selecionar a competência gravada na minuta. Com `latest=1`, a fila seleciona apenas a última minuta de cada contagem no recorte de SKU e competência. Em seguida, aplica o filtro de parecer. Os totais também usam apenas essas últimas minutas, calculados antes do filtro de parecer e da paginação.

Use `minPendingDays` de 0 a 3650 para localizar minutas sem parecer que atingiram a idade informada. O cálculo usa períodos completos de 24 horas desde o registro. O filtro pode ser usado com `decision=PENDING` ou sem situação explícita. A resposta inclui `pendingDays` em cada registro e `pendingAtMinimumAge` no resumo do recorte antes da paginação.

Use `asOf=AAAA-MM-DD` para consultar minutas e pareceres registrados até o fim do dia em UTC. O corte de uma data futura é limitado ao instante da consulta. O tempo pendente e a seleção da última minuta por contagem também respeitam esse corte. Quando pedida, a vigência é comparada com a documentação atual, assim como o dossiê individual aberto a partir da fila.

Use `reviewedFrom` ou `reviewedTo` para filtrar as minutas pela data do parecer em UTC, com limites inclusivos e opcionais. As datas filtram o resumo e os valores antes da paginação e podem ser combinadas com aprovação ou rejeição. Com `latest=1`, o filtro é aplicado depois da seleção da última minuta. Com `asOf`, somente pareceres já visíveis no corte entram no recorte. O painel mantém as datas na exportação.

Ao combinar `latest=1` e `validity=1`, `approvedDraftTotals` soma o valor exato das minutas aprovadas da página por moeda e vigência. A mesma contagem contribui uma vez, pela última minuta do recorte. Uma minuta mais recente rejeitada impede que o total inclua uma aprovação anterior da mesma contagem. Os valores são documentais e expressos em unidades monetárias mínimas.

Use `latest=APPROVED` para selecionar a minuta mais recente com parecer aprovado por contagem no recorte de SKU, competência e data de corte. Um registro posterior pendente ou rejeitado fica no histórico e a fila ainda pode localizar a aprovação anterior para conferência. O recorte também pode ser limitado a `draftValidity=CURRENT` ou `OUTDATED` com `validity=1`. O filtro de vigência é aplicado à página examinada e o próximo cursor avança mesmo quando nenhuma minuta da página corresponde à vigência selecionada. Os valores aprovados por moeda e `validitySummary` descrevem a página examinada. A contabilização continua condicionada à valoração oficial do estoque.

Use `amountSummary=1` para obter em `draftAmountTotals` o número de minutas e a soma exata dos valores documentais por moeda e situação do parecer. Os totais consideram a seleção de SKU, competência, corte e última minuta. São calculados antes dos filtros de decisão, idade, vigência e paginação. Em consultas históricas, a situação do parecer corresponde à data de corte. Para contar cada ajuste uma vez, combine com `latest=1`.

Use `currency` para selecionar a moeda da minuta. Informe também `minAmountMinor`, `maxAmountMinor` ou ambos para limitar o montante à faixa inclusiva, em unidades monetárias mínimas. O painel e o JSON preservam os valores como inteiros textuais e os totais respeitam a moeda e a faixa informadas. Com `latest=1`, o filtro monetário é aplicado depois de selecionar a última minuta de cada contagem.

Com `validity=1&validityDetails=1`, cada minuta retorna `changedFields` e a página retorna `changeSummary`, com os totais de registros examinados, registros exibidos e minutas afetadas por campo. Use `validity=1&changedField=periodStatus`, por exemplo, para exibir as minutas cuja situação da competência mudou. O filtro aplica-se após a conferência da página. O cursor avança pelos registros examinados e pode aparecer em uma página sem correspondências. As contagens por campo e os totais de aprovadas descrevem a página examinada. A situação e o motivo do parecer registrado seguem disponíveis no dossiê.
