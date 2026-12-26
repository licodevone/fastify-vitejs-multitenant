# Projeção de tesouraria

`getCashForecast(pool, actor, { asOf })` consulta compras e vendas em um único snapshot de leitura do PostgreSQL para a filial do perfil. Tesouraria, Controladoria e Gestão Contábil têm acesso. A data de referência agrupa os saldos em atraso, com vencimento hoje, em até sete dias, entre oito e 30 dias, após 30 dias ou sem vencimento conhecido. A base é o estado atual dos documentos. Selecionar uma data anterior compara os vencimentos com essa data e mantém os saldos atuais.

O cálculo deduz pagamentos das contas a pagar e usa os saldos de fatura de venda depois de recebimentos, devoluções e reembolsos. As notas bloqueadas aparecem como exposição separada. O valor líquido projetado corresponde ao saldo a receber menos os valores a pagar e reembolsar. O vencimento do reembolso usa `refundDueDate`, quando presente. O vencimento comercial da fatura usa `dueDate`. Valores sem vencimento continuam nos totais e ficam destacados no agrupamento próprio.

Todos os valores retornam em unidades monetárias mínimas como texto decimal. Cada código de moeda tem seu próprio total. Documentos antigos sem moeda válida são exibidos separadamente com `currency: null`. A projeção usa compromissos internos e ainda depende de saldos bancários conciliados, câmbio, parcelas, autorizações e retornos dos bancos para compor uma posição de caixa efetiva.

O painel exporta a previsão da carteira em `GET /api/treasury/forecast/export?asOf=AAAA-MM-DD`. O JSON versionado mantém a data de referência da última consulta, as permissões, os totais e os documentos do mesmo cálculo. Os saldos usados são os vigentes no momento do download.

A consulta e a exportação também aceitam os filtros combináveis `currency` (código ou `UNKNOWN` para moeda não identificada), `bucket` (faixa de vencimento) e `field` (tipo de documento). As linhas, os totais por moeda e o líquido projetado refletem o mesmo recorte. Sem esses filtros, a consulta mostra toda a carteira da filial.

`dueFrom` e `dueTo` delimitam um intervalo inclusivo em AAAA-MM-DD, com qualquer limite opcional. Ao informar um limite, o recorte abrange somente os documentos com vencimento conhecido. Para localizar os sem vencimento, deixe as datas vazias e use `bucket=unknownDueDate`. O recorte combina com os demais filtros e vale para os totais antes da paginação.

`counterparty` localiza documentos por trecho literal do nome registrado do fornecedor ou do cliente, sem distinguir maiúsculas de minúsculas. O nome acompanha o documento no painel e no JSON. O filtro se combina com os demais e é aplicado antes dos totais e da paginação.

`counterpartyRole` seleciona o papel comercial do documento (`supplier` ou `customer`). `counterpartyLink` distingue documentos com identificador cadastral registrado (`LINKED`) dos sem identificador (`UNLINKED`). Ambos podem ser combinados com os demais filtros e se aplicam aos documentos e aos totais antes da paginação. A coluna de vínculo no resumo abre o recorte correspondente ao papel e à situação apresentados, preservando os demais filtros. O saldo usa o vínculo registrado no pedido e a consulta e o JSON preservam a privacidade dos identificadores cadastrais.

O painel e o JSON apresentam `counterpartySummary` para todo o recorte filtrado. O resumo separa os totais por nome registrado no pedido, papel comercial e moeda. Cadastros homônimos no mesmo papel ficam em grupos distintos, e os documentos sem vínculo cadastral compõem um grupo próprio. `linked` indica se a origem tinha vínculo cadastral. Quando há mais de um grupo para o mesmo nome e papel, o `ordinal` do resumo corresponde ao `counterpartyOrdinal` dos documentos. A numeração é própria do recorte atual. Nenhum identificador do cadastro de parceiros é exibido.

`documentId` seleciona o UUID completo de um pedido da filial e `invoiceId` seleciona o identificador exato da nota ou fatura. Os filtros podem ser combinados entre si e com os demais, antes dos totais e da paginação. Clicar no documento de uma linha abre a previsão daquele pedido e nota/fatura no mesmo recorte. A exportação inclui os filtros atuais.

A interface exibe até 50 documentos por página, com o identificador completo do pedido. A API e a exportação aceitam `limit` (1 a 100) e `offset` (posição inicial a partir de zero). Use `pagination.nextOffset` e mantenha a data de referência e os filtros para navegar. `pagination.total` e os totais monetários cobrem todo o recorte. O JSON da interface inclui os documentos da página mostrada, calculados sobre os saldos vigentes no momento do download. Consultas sem parâmetros de página continuam retornando todos os documentos.

## Orçamento de liquidez

A tesouraria cadastra o saldo inicial de um cenário, sua moeda e o saldo mínimo diário desejado. A data inicial e a final são inclusivas e o horizonte é de até 366 dias. Um controlador distinto aprova ou rejeita as premissas. O registro e o parecer são imutáveis. Valores inteiros exatos são recebidos preferencialmente como strings em unidades monetárias mínimas.

A projeção usa os documentos em aberto da filial na moeda do cenário no instante da consulta. Valores vencidos entram no primeiro dia. Pagamentos bloqueados, documentos sem vencimento e vencimentos após o fim do horizonte aparecem em totais separados. Cada dia mostra entradas, saídas, saldo de fechamento e insuficiência frente ao mínimo. O primeiro dia abaixo do mínimo refere-se ao saldo de fechamento. O registro serve ao planejamento interno, sem registrar saldo bancário ou movimentação no razão.

O painel permite filtrar planos por situação (`status=PENDING|APPROVED|REJECTED`), moeda (`currency`), trecho literal da referência (`reference`, sem distinção de maiúsculas) e horizonte (`from` e `to`). O horizonte inclui planos com pelo menos um dia em comum com o intervalo informado, incluindo as datas de início e fim. Os filtros de `GET /api/treasury/liquidity-plans` são combináveis e se aplicam antes do limite de 100 planos. O campo `truncated` sinaliza quando há mais registros no recorte da filial.

O download do recorte usa `GET /api/treasury/liquidity-plans/export` com os filtros da última consulta. O JSON inclui `schemaVersion: 1`, `filters`, `plans` e `truncated`. A exportação aplica as mesmas permissões e o mesmo escopo da listagem e preserva os valores monetários como texto.

Use `planId` para localizar um plano pelo UUID completo. Quando houver mais resultados, a página seguinte recebe `nextCursor` em `cursor`, com os mesmos filtros e `limit` de 1 a 100 (padrão 100). A paginação usa o instante de criação e o UUID na ordem decrescente. O download contém a página exibida.

`GET /api/treasury/liquidity-plans/:id/export` baixa as premissas persistidas, a autoria, a situação e o parecer registrado. O dossiê individual usa o mesmo escopo da fila e está disponível em todas as situações do plano. A leitura usa apenas o plano e sua revisão.

O painel permite baixar a projeção vigente de um plano aprovado em `GET /api/treasury/liquidity-plans/:id/projection/export`. O JSON com `schemaVersion: 1` inclui o plano e os saldos, insuficiências e totais calculados no mesmo snapshot, com as permissões da consulta. As datas e a moeda vêm do plano e os valores monetários permanecem como texto. A carteira é consultada no momento do download.

O painel e o JSON da projeção e dos cenários agrupam em `shortfallPeriods` os dias consecutivos cujo saldo de fechamento fica abaixo do mínimo. Cada período inclui início e fim inclusivos, número de dias, maior insuficiência e sua primeira ocorrência em caso de empate. `recoveryDate` mostra o primeiro dia seguinte cujo fechamento atinge o mínimo. O valor é nulo quando o horizonte termina com o saldo abaixo do mínimo.

O detalhamento `GET /api/treasury/liquidity-plans/:id/days/:date` apresenta os documentos que compõem as entradas e saídas de um dia dentro do horizonte aprovado. Os valores exatos do dia cobrem todos os documentos do recorte e usam o mesmo retrato da carteira que a página de detalhes. `carriedForward` identifica vencimentos anteriores à abertura que entram no primeiro dia. A consulta aceita `limit` de 1 a 100 e `offset` a partir de zero. O painel baixa a página em `GET /api/treasury/liquidity-plans/:id/days/:date/export`, que aplica o mesmo escopo e consulta a carteira vigente.

O detalhamento aceita `direction=INFLOW|OUTFLOW` e `timing=OVERDUE|DUE_ON_DAY`. Os filtros recortam os documentos antes da paginação. `totals` mostra os valores exatos do recorte e `day` preserva a projeção inteira do dia.

`GET /api/treasury/liquidity-plans/:id/exclusions` detalha os documentos fora da projeção de um plano aprovado. Informe `reason=BLOCKED`, `UNDATED` ou `AFTER_HORIZON` para consultar respectivamente pagamentos bloqueados, documentos sem vencimento ou após o horizonte. Um pagamento bloqueado pertence à primeira categoria independentemente do vencimento. O painel consulta e baixa a página em JSON pelo caminho `/exclusions/export`, preservando o motivo, `limit` e `offset`. Os totais cobrem a categoria inteira, na moeda do plano e com os saldos da carteira no momento da requisição.

Os documentos de um dia e os excluídos da projeção também aceitam `documentId`, com o UUID completo do pedido, e `invoiceId`, com a referência exata da nota ou fatura e distinção entre maiúsculas e minúsculas. Esses filtros são combináveis com a seleção existente e são aplicados antes dos totais e da paginação. O campo `day` mantém a projeção integral do dia. A API e o JSON informam os filtros aplicados no campo `filters`.

A consulta `GET /api/treasury/liquidity-plans/:id/scenario` compara um plano aprovado com o saldo inicial e o mínimo alternativos informados em `openingMinor` e `minimumMinor`. As projeções usam a mesma carteira, moeda e datas. Na tela do plano, a comparação destaca a primeira insuficiência e mostra os saldos de fechamento e as insuficiências lado a lado. A consulta é somente leitura.

O painel oferece o download da comparação em `GET /api/treasury/liquidity-plans/:id/scenario/export`. O arquivo JSON versionado usa os valores alternativos da última comparação e recalcula ambas as projeções com a carteira vigente no momento do download. Inclui o plano aprovado, suas premissas e revisão, as premissas alternativas e os resultados diários em unidades monetárias mínimas, com as mesmas permissões da consulta.

A comparação informa quantos fechamentos ficam abaixo do mínimo, o menor saldo e a primeira data em que ele ocorre. O saldo inicial necessário mantém todos os fechamentos no mínimo ou acima dele com a carteira consultada e pode ser negativo quando os recebimentos previstos bastam. O reforço inicial necessário é a diferença positiva entre esse valor e o saldo inicial informado. O painel e o JSON apresentam os indicadores para as duas premissas.

### Conferência da abertura com extrato

`GET /api/treasury/liquidity-plans/:id/bank-opening` confere a abertura de um plano aprovado com uma conta da filial. Envie `accountCode`, a data `baselineOn` do fechamento declarado e o saldo `baselineMinor` em unidades monetárias mínimas. O fechamento precisa ser anterior ao início do plano. A consulta acrescenta créditos e subtrai débitos da moeda do plano, estritamente depois do fechamento informado e antes da abertura do plano. Ela mostra a quantidade de lançamentos encontrados, os totais e a diferença entre o saldo calculado da conta e a abertura do plano. O cálculo usa o extrato importado e a premissa informada. A confirmação bancária permanece pendente. Use `download=1` para baixar o mesmo JSON.

O painel confere até 30 contas juntas por `POST /api/treasury/liquidity-plans/:id/bank-opening/accounts`. Envie `baselineOn` e `accounts`, com `accountCode` e `baselineMinor` para cada conta na mesma data e na moeda do plano. A API rejeita códigos repetidos ou de outra filial e retorna o detalhe por conta, os totais exatos e a diferença consolidada do conjunto selecionado. A cobertura se limita às contas informadas e aos lançamentos importados. O painel baixa o resultado consultado em JSON. Para baixar pela API, envie a mesma consulta com `?download=1`.

O cenário alternativo aceita `receiptDelayDays` e `outflowAdvanceDays` de 0 a 365, combináveis. O atraso alcança os recebimentos previstos, inclusive os vencidos trazidos para a data inicial. A antecipação traz as saídas previstas para mais cedo, até o primeiro dia do plano. Ambos usam dias corridos e mantêm as exclusões da projeção base. O atraso pode ainda deslocar recebimentos para depois do horizonte. O painel e o JSON mostram quantidades e valores exatos dos documentos deslocados.

`shiftedLimit` (1–100) ou `shiftedOffset` ativa a página de documentos deslocados no cenário. Cada linha guarda o vencimento, a data usada no plano, a data alternativa e o valor exato. `toDate: null` indica um recebimento deslocado para depois do horizonte. A paginação recorta os documentos e conserva os totais da simulação na consulta e no download.
