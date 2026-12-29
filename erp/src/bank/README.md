# Extrato e conciliação do piloto

A tesouraria importa um lote JSON de até 100 lançamentos com código e rótulo interno da conta, referência, data, moeda, direção e valor inteiro positivo em unidades monetárias mínimas. O código identifica a conta dentro da filial. Referências iguais na mesma conta são repetidas de forma segura quando todos os dados conferem. Uma divergência reverte a gravação de todo o lote.

Cada importação confirmada retorna um `receipt` imutável com conta, autoria, horário, quantidades inseridas e repetidas e totais em unidades monetárias mínimas por moeda, direção e situação (`NEW` ou `REPEATED`). O recibo é gravado na transação da importação e uma repetição da mesma chave de idempotência devolve o recibo original. O histórico começa com as importações feitas após a migração 186.

Tesouraria e controle consultam os recibos da filial em `GET /api/bank/statements/import-receipts`, com código de conta opcional em `accountCode` e limite de 1 a 100, padrão 50. Use `nextCursor` como `cursor` para avançar no mesmo recorte. `GET /api/bank/statements/import-receipts/export` retorna a mesma página em JSON versionado com os filtros aplicados e sem referências individuais das linhas.

`from` e `to` filtram a data de importação do recibo em UTC, com os dois limites inclusivos e formato AAAA-MM-DD. Use o mesmo intervalo ao paginar ou exportar. O recorte é combinável com conta e situação atual de conciliação.

`reference` localiza recibos que contêm uma linha vinculada com aquele trecho literal na referência do extrato. Cada recibo aparece uma vez. Quando há busca por referência, o painel e o JSON mostram `referenceMatchLineCount` como texto decimal, com uma contagem por posição correspondente do arquivo, inclusive as repetidas. Os totais, as pendências e a situação continuam descrevendo o lote inteiro. O dossiê abre com a mesma referência, e recibos sem trilha de linhas ficam fora dessa busca.

Use `reconciliationStatus` para filtrar a situação atual antes da paginação. `UNMATCHED` indica que ao menos uma posição do arquivo ainda está a conciliar. `MATCHED` indica que todas as posições estão conciliadas. `UNAVAILABLE` identifica recibos sem trilha ou com linha indisponível e nenhuma pendência identificada. A contagem `unmatchedLineCount` é retornada em texto decimal, conta posições repetidas separadamente e é nula para recibos sem trilha.

Com `summarize=1`, o painel e o JSON exibem `totals`, com a quantidade de recibos por situação atual e as somas exatas de linhas inseridas e repetidas. Os totais abrangem todos os lotes que correspondem aos filtros, antes do cursor. A busca por referência seleciona lotes e conserva suas contagens integrais de importação.

O dossiê de cada recibo está disponível em `GET /api/bank/statements/import-receipts/:id` e `GET /api/bank/statements/import-receipts/:id/export`. A trilha registra, na ordem do arquivo, o identificador do lançamento, a moeda, a direção, a situação da importação e o valor exato em unidades monetárias mínimas. As importações a partir da migração da trilha registram `lineEvidenceStatus: RECORDED` na mesma transação. Recibos anteriores têm o estado `UNAVAILABLE` e lista vazia.

O dossiê também mostra a referência do lançamento vinculado quando disponível. O filtro `reference` aceita até 120 caracteres e busca um trecho literal sem distinguir maiúsculas e minúsculas. Pode ser combinado com `reconciliationStatus`; os totais de conciliação e a exportação seguem a mesma seleção, com as repetições na ordem do arquivo. O objeto `receipt` permanece com as contagens e os totais originais do lote.

Quando o dossiê exibe linhas a conciliar, a ação **Abrir pendências deste recorte** abre a fila com o mesmo recibo e trecho de referência. A fila consulta a situação vigente e mantém o download do dossiê no recorte original.

O dossiê também pode localizar uma posição do arquivo (`lineNumber`, de 1 a 100), um lançamento por UUID (`statementEntryId`) ou uma situação da importação (`importStatus=NEW|REPEATED`). Os filtros se combinam com a referência e a conciliação atual, e os totais resumem apenas as linhas selecionadas. Cada UUID no painel abre o dossiê do lançamento. Ao usar filtros de posição, UUID ou situação da importação, o atalho para a fila abre as pendências do recibo e conserva o trecho da referência informado.

Cada linha também mostra a situação atual de conciliação, separada da situação da importação. O filtro opcional `reconciliationStatus` aceita `MATCHED`, `UNMATCHED` e `UNAVAILABLE`. O resumo agrupa as posições do arquivo por moeda, direção e situação atual dentro do recorte. Um lançamento que aparece mais de uma vez no arquivo contribui em cada posição registrada. Contagens e valores são exportados como texto decimal.

Use `currency` e `direction=DEBIT|CREDIT` para selecionar os valores do recibo original. Com uma moeda informada, `minAmountMinor` e `maxAmountMinor` delimitam uma faixa inclusiva em unidades mínimas. A faixa usa o valor capturado na importação e é aplicada antes dos resumos de integridade e conciliação. O JSON preserva a seleção e o recibo integral.

`POST /api/bank/statements/import-preview` permite à tesouraria conferir a importação com o mesmo JSON usado no registro. A resposta identifica empresa, filial e conta, classifica cada linha como nova, repetida ou divergente, e indica se a referência já aparece no arquivo ou no extrato registrado. Os totais cobrem as linhas declaradas por moeda, direção e situação e usam textos decimais exatos. Um rótulo de conta divergente ou uma referência com dados diferentes bloqueia o lote. A prévia lê a situação atual e a importação confere o lote na própria transação antes de gravá-lo.

A tesouraria e o controle consultam a filial. O controle vincula um débito ao pagamento registrado de uma compra ou a um reembolso de venda, ou vincula um crédito ao recebimento de uma venda, quando moeda e valor coincidem. Cada lançamento e documento financeiro admite um vínculo ativo. O extrato distingue o reembolso pelo campo `matchedRefundId`. O vínculo e a trilha no documento são gravados na mesma transação.

A consulta `GET /api/bank/statements` aceita os filtros opcionais `accountCode`, `reference`, `status`, `from` e `to`. O painel permite combiná-los para localizar linhas de uma conta por trecho literal da referência, sem distinção de maiúsculas e minúsculas, situação atual da conciliação (`MATCHED` ou `UNMATCHED`) e data bancária de lançamento. Cada limite de data é inclusivo e usa o formato AAAA-MM-DD. A paginação ordena as linhas por data de lançamento e identificador, ambos decrescentes. Envie `nextCursor` como `cursor` para avançar com os mesmos filtros. O parâmetro opcional `limit` aceita de 1 a 100 linhas e o padrão é 100. `truncated` indica que há mais linhas após a página exibida.

O campo `summary` contabiliza todas as linhas do recorte antes da paginação, separadas por moeda, direção e situação. Quantidade de linhas e total em unidades monetárias mínimas são enviados como texto decimal exato. `GET /api/bank/statements/export` baixa a mesma página, totais, cursor seguinte e indicação de truncamento em JSON, com os filtros efetivos e `schemaVersion: 1`.

O campo `netByCurrency` mostra a movimentação líquida por moeda no mesmo recorte completo. O valor `netMinor` corresponde à soma dos créditos menos a soma dos débitos em unidades monetárias mínimas, em texto decimal com sinal quando negativo. A movimentação parte das linhas importadas e representa a variação do recorte selecionado.

Com `accountTotals=1`, o relatório e a exportação incluem `movementsByAccount`, com entradas, saídas, variação líquida e contagens por conta e moeda. As contagens de lançamentos e de linhas a conciliar usam o recorte completo antes da paginação. O painel de extratos consulta e exporta esse resumo por padrão.

O filtro `linkStatus` compara o vínculo atual de cada linha do extrato com seu último evento de conciliação. Use `ALL` para consultar todos os estados ou selecione `CONSISTENT`, `DIVERGENT` ou `NO_HISTORY`. Uma linha sem eventos pode ainda estar aguardando sua primeira conciliação. Cada linha consultada inclui a situação e o ID do último evento em `linkAudit`. O painel e a exportação mostram em `linkAuditSummary` as contagens de todos os estados, considerando os outros filtros e antes da paginação.

Para consultar conciliações vigentes, use o UUID completo da compra ou venda em `matchedOrderId` e o tipo em `matchedDocumentType` (`PURCHASE_PAYMENT`, `SALE_RECEIPT` ou `SALE_REFUND`). Os filtros combinam com os demais e afetam as linhas e os totais antes da paginação. Conciliações desfeitas continuam disponíveis no histórico individual do lançamento.

Tesouraria e controle podem consultar o dossiê de um lançamento da filial em `GET /api/bank/statements/:id`. O JSON contém o lançamento, a conciliação vigente e até 100 recibos recentes com evidência registrada do lançamento. Cada recibo identifica todas as posições correspondentes no arquivo, inclusive repetições. `importReceiptsTruncated` sinaliza quando há mais recibos documentados. O painel baixa o mesmo dossiê em `GET /api/bank/statements/:id/export`.

O controle pode desfazer a conciliação de recebimentos e reembolsos de vendas com versão e justificativa. O lançamento importado volta a ficar disponível, e o vínculo anterior permanece no histórico do documento. O razão preserva o lançamento financeiro original.

A fila de pendências reúne lançamentos de extrato sem vínculo, recebimentos e reembolsos de clientes sem conciliação e pagamentos de fornecedores ainda registrados e pendentes. A data de referência inclui registros com data efetiva até aquele dia e define a idade em dias corridos. Recebimentos, reembolsos e pagamentos usam o fuso contábil cadastrado para a empresa. O extrato mantém a data bancária informada na importação. A situação de conciliação corresponde à consulta atual, inclusive quando a data de referência é anterior.

O controle e a tesouraria podem filtrar por moeda, direção, origem e faixa de idade. O parâmetro opcional `source` aceita `STATEMENT`, `SUPPLIER_PAYMENT`, `CUSTOMER_RECEIPT` e `CUSTOMER_REFUND`. O parâmetro opcional `ageBucket` aceita `DAYS_0_7`, `DAYS_8_30`, `DAYS_31_60` e `DAYS_61_PLUS`. Os totais de valor e quantidade são calculados para todo o recorte, separados por moeda, direção e origem. O detalhe mostra primeiro os pendentes mais antigos, com até 100 linhas e indicação de que há mais resultados. Valores e totais usam texto decimal em unidades monetárias mínimas para preservar a precisão.

O filtro opcional `accountCode` usa o código cadastrado da conta, em maiúsculas. O recorte inclui somente linhas pendentes do extrato dessa conta na filial. A combinação com uma origem de documento interno retorna uma fila vazia. A distribuição por idade também considera a conta selecionada, e a exportação registra o filtro efetivo.

O filtro opcional `reference` localiza linhas pendentes do extrato por trecho literal, sem distinção de maiúsculas e minúsculas. Pode ser combinado com a conta. Os totais e as faixas de idade usam o mesmo recorte antes do limite, e a exportação inclui o trecho consultado quando preenchido.

Use `receiptId` em `GET /api/bank/reconciliation-worklist` ou na exportação para consultar os lançamentos pendentes de um recibo de importação da filial. A fila cruza a trilha do lote com o extrato atual da conta e contabiliza cada lançamento uma vez, inclusive quando aparece em várias posições do arquivo. O filtro é aplicado aos totais, faixas de idade e detalhe antes da paginação e aparece em `filters.receiptId` no arquivo. A consulta retorna 404 para um recibo inexistente no escopo e 409 para um recibo histórico sem trilha.

O campo `agingBuckets` detalha os totais nas faixas de 0 a 7, 8 a 30, 31 a 60 e 61 ou mais dias corridos. Ele considera data, moeda, direção e origem e preserva o total de cada faixa com pendências quando a seleção de idade restringe a lista e os totais do recorte.

`GET /api/bank/reconciliation-worklist/export` disponibiliza o mesmo relatório em JSON versionado (`schemaVersion: 1`), com filtros efetivos em `filters`. O download aplica as permissões da consulta e recalcula as pendências vigentes no momento em que é solicitado. O arquivo preserva o limite de linhas, o indicador de truncamento e os totais exatos de todo o recorte.

Use `minAmountMinor` e `maxAmountMinor` como limites inclusivos em unidades monetárias mínimas, com até 19 dígitos e sem casas decimais. Os limites são opcionais e aplicam-se às linhas, aos totais e às faixas de idade antes da paginação. Combine com `currency` para selecionar uma única moeda. O download mantém os limites informados como texto.

Quando houver mais linhas, a fila retorna `nextCursor`. Envie esse valor como `cursor` na consulta ou no download com os mesmos filtros. A ordenação usa data, origem, referência e identificador, e o cursor aplica-se às linhas da página. Os totais e as faixas de idade continuam cobrindo todo o recorte. As pendências refletem a conciliação vigente no momento de cada consulta.

Para priorizar pendências pelo maior valor, selecione uma moeda em `currency` e use `sort=HIGHEST_AMOUNT`. A fila compara os valores exatos em unidades monetárias mínimas e mantém a ordem por data, origem, referência e identificador nos empates. Os totais e as faixas de idade se mantêm em todas as páginas. O download registra a ordenação em `filters.sort`.

O painel usa `currencyTotals=1` para mostrar, por moeda e antes do cursor, a quantidade e o valor das entradas e saídas do recorte, com a diferença entre os lados. Os campos `creditCount`, `debitCount`, `creditMinor`, `debitMinor` e `netMinor` são textos decimais. Os valores representam as evidências pendentes e podem incluir o documento interno e a linha do extrato da mesma operação. O download mantém o mesmo resumo e registra a opção em `filters.currencyTotals`.

Use `from` e `to` no formato AAAA-MM-DD para definir um intervalo inclusivo de lançamentos. O limite final padrão é `asOf`. Quando informado, `to` deve ser igual ou anterior a `asOf`, que continua sendo a data de referência da idade das pendências. O intervalo filtra as linhas, os totais e as faixas de idade antes do limite de resultados. Os documentos internos usam a data no fuso contábil da empresa. A exportação registra os limites informados em `filters.from` e `filters.to`.

Tesouraria e controladoria podem baixar o dossiê JSON diretamente nas linhas de extrato da fila de conciliação. O arquivo usa as permissões e o escopo da consulta do lançamento.

A trilha do lançamento registra as novas conciliações e desconciliações na mesma transação da alteração do vínculo. O painel e o dossiê exibem até 100 eventos, com ação, tipo e identificador do documento, pedido, autoria e horário. O campo `reconciliationHistoryTruncated` indica histórico adicional. Operações anteriores à migração continuam representadas pelo vínculo vigente e pelos registros dos documentos de origem.

O dossiê da linha e a versão JSON em `/api/bank/statements/:id/export` aceitam `auditLink=1`. O campo `linkAudit` confere o tipo, o pedido e a referência do documento vigente com o último evento. Após uma desconciliação, a ausência de vínculo é o resultado esperado. `CONSISTENT` indica compatibilidade com o evento, `DIVERGENT` identifica campos diferentes, e `NO_HISTORY` indica ausência de eventos para comparar. O painel mostra a conferência no histórico da linha do extrato.

Use `historyAction` (`MATCHED` ou `UNMATCHED`), `historyFrom` e `historyTo` para filtrar os eventos do dossiê e `historyLimit` (de 1 a 100) para paginar. As datas são opcionais, inclusivas e seguem `AAAA-MM-DD` em UTC. O campo `historyPage` mostra as datas informadas, o total antes da paginação e o `nextCursor`, que pode ser enviado como `historyCursor` nos mesmos filtros. O painel consulta até 25 eventos por página e permite exportar o recorte. A conferência do vínculo vigente continua usando o último evento geral da linha.

Use `documentId` com o UUID do pedido de compra ou venda para conferir pagamentos, recebimentos e reembolsos daquele pedido na filial. O filtro aplica-se às linhas, aos totais e às faixas de idade. A exportação inclui `filters.documentId` com o UUID normalizado.

A controladoria pode usar `GET /api/bank/statements/:id/match-candidates` para consultar documentos compatíveis com um lançamento da filial. A consulta considera pendências vigentes de mesma moeda, valor exato e direção compatível, com até 100 candidatos por tipo. Se houver mais candidatos, `truncated` indica o limite. A conciliação continua exigindo seleção do documento e revalida a disponibilidade ao confirmar.

O painel e o JSON aceitam `competition=EXCLUSIVE|SHARED` na busca de documentos. O filtro seleciona candidatos exclusivos do lançamento ou candidatos que também podem conciliar outra linha livre da filial. A disputa inclui todas as contas da filial e respeita `maxDays` e `through`. O filtro vem antes da contagem e do limite por origem e inclui as linhas concorrentes na resposta.

Com `competingLines=1`, cada documento informa o total `competingLineCount` e até dez outras linhas bancárias livres da filial em `competingLines`. A disputa respeita a moeda, a direção, o valor exato, a data final `through` e a distância `maxDays` em relação à data local do documento. O painel abre os dossiês dessas linhas, e `download=1` exporta a mesma consulta em JSON.

Com `dateEvidence=1`, os candidatos são ordenados por proximidade da data do extrato dentro de cada origem. O relatório mostra a data do documento no fuso contábil, a diferença em dias corridos com sinal e a quantidade exata de candidatos antes do limite. `minDays` e `maxDays` ativam a comparação e aplicam uma faixa inclusiva de distância absoluta, de 0 a 366 dias. A mesma faixa vale para as linhas concorrentes. Documentos sem data válida aparecem ao fim da consulta quando os dois limites estão ausentes.

Use `datePosition=BEFORE|SAME_DAY|AFTER` para selecionar candidatos pela posição da data local do documento em relação à data da linha do extrato. O filtro exige data válida no documento, combina com a distância máxima e o corte e é aplicado antes da contagem e do limite. Na busca de concorrentes, a mesma posição é verificada em relação à data de cada outra linha bancária. O painel e o JSON usam o mesmo recorte, com `dateEvidence.datePosition` indicando o filtro adotado.

Para refinar a busca, combine `reference`, trecho literal do identificador de pagamento, recebimento ou reembolso, com `documentId`, UUID completo do pedido de compra ou venda. A pesquisa por referência ignora maiúsculas e minúsculas e trata `%` e `_` como caracteres comuns. Os filtros são opcionais e se aplicam antes do limite de candidatos.

Ao selecionar **Localizar no extrato** em uma pendência, o painel mantém o pedido, a referência e o tipo do documento nas páginas da consulta de extratos. A ação para buscar esse documento usa `referenceMode=EXACT` para comparar a referência inteira, com distinção de maiúsculas e minúsculas, e `source` para restringir a origem a `SUPPLIER_PAYMENT`, `CUSTOMER_RECEIPT` ou `CUSTOMER_REFUND`. A decisão de conciliar continua separada da consulta.

A controladoria também pode abrir a busca de candidatos diretamente nas linhas de extrato exibidas na fila de pendências, inclusive no recorte de um recibo. A seleção e a confirmação usam o mesmo fluxo do registro de extratos.

A lista de candidatos mostra a referência, a contraparte, o pedido completo e a data de registro no ERP ao lado do lançamento bancário. A ação de cada linha leva somente aquele candidato ao diálogo de confirmação.

Para uma pendência de pagamento, recebimento ou reembolso, a ação **Localizar no extrato** consulta lançamentos ainda sem conciliação com a mesma moeda, direção e valor. A consulta do extrato e a exportação aceitam `currency`, `direction` e `amountMinor` como filtros combináveis. O valor exato é informado em unidades monetárias mínimas, como centavos, e o filtro vale para a página e seus totais.

O extrato é declarado pelo operador. Conectores bancários, confirmação externa, conciliação de contralançamentos, transferência de fundos e cálculo de saldo bancário seguem pendentes.

### Trilha de conciliações e desconciliações

`GET /api/bank/reconciliation-events` consulta a trilha registrada da filial para tesouraria e controladoria. Os filtros opcionais `eventFrom` e `eventTo` delimitam a data UTC da ação, inclusive nas duas datas. Também é possível filtrar por `accountCode`, `currency`, `direction` (`CREDIT` ou `DEBIT`) ou `action` (`MATCHED` ou `UNMATCHED`). Cada linha mostra a conta, o lançamento do extrato, o documento vinculado, a autoria, a direção e o valor exato em unidades monetárias mínimas.

`documentType` aceita `PURCHASE_PAYMENT`, `SALE_RECEIPT` ou `SALE_REFUND`, combinável com `orderId` (UUID de compra ou venda). A consulta e o download aplicam esses filtros aos eventos, totais e páginas. A contagem de desconciliações de cada linha considera todo o histórico selecionado da linha no intervalo UTC, inclusive eventos de outros pedidos ou tipos de documento.

A resposta totaliza todo o recorte por ação, tipo de documento e moeda. A soma agrega o valor da linha a cada ação registrada. A contagem de linhas distintas permite identificar recortes em que a mesma linha teve várias ações. A trilha abrange os eventos persistidos desde sua implantação. Use `nextCursor` para continuar a consulta por identificador de evento decrescente e `limit` de 1 a 100, com padrão 50. O painel abre o dossiê do lançamento e baixa a página e o resumo em JSON versionado via `download=1`.

`activityByDirection` reúne, por moeda e direção, as contagens de linhas distintas, as contagens de conciliações e desconciliações e as respectivas somas por ação. As contagens e os valores são textos decimais exatos. O painel e a exportação preservam o resumo do recorte completo em cada página, inclusive quando as mesmas linhas aparecem em vários eventos.

`statementEntryId` filtra pelo UUID completo da linha do extrato. No painel, **Filtrar por esta linha** inicia uma nova página preservando o período e os demais filtros ativos. Os resumos e a exportação JSON usam o mesmo recorte. Um UUID válido sem eventos na filial retorna uma página vazia.

`reference` busca um trecho literal da referência da linha do extrato sem distinguir maiúsculas de minúsculas. `documentId` identifica a referência completa do pagamento, recebimento ou reembolso, com distinção entre maiúsculas e minúsculas. Os filtros aceitam até 120 caracteres, podem ser combinados e valem para a página, os resumos e o JSON. A contagem de desconciliações por linha ainda considera todas as ações da linha no intervalo, inclusive as de outros documentos.

O filtro `minimumUnmatches` seleciona linhas com pelo menos 1 a 1000 desconciliações no intervalo UTC da consulta. A contagem por linha, exposta em `entryUnmatchedEventCount`, considera o intervalo aplicado antes dos filtros de ação e do cursor. Assim é possível consultar conciliações de linhas que foram desconciliadas várias vezes. O painel e o JSON mantêm essa contagem e resumem todas as ações do recorte filtrado, inclusive além da página.

## Conferência dos valores de um recibo

O parâmetro `integrity` confere moeda, direção e valor do recibo com o lançamento atual, na conta e filial de origem. Use `ALL` para conferir todas as linhas ou filtre por `CONSISTENT`, `DIVERGENT` ou `MISSING`. A exportação inclui os valores divergentes e as contagens por situação antes do filtro de integridade, mantendo cada posição importada. Recibos históricos sem evidência por linha retornam `integritySummary: null` nessa consulta.

## Conferência do documento conciliado

O parâmetro `auditDocument=1` no dossiê do lançamento compara moeda, direção e valor com o pagamento, recebimento ou reembolso vinculado no ERP. Também verifica se o documento aponta para a mesma linha bancária e se o pagamento de compra está conciliado. O resultado diferencia vínculo consistente, divergência, documento ausente no escopo da filial e lançamento sem conciliação. O histórico no painel e o download do dossiê incluem a conferência.

## Busca de lançamentos pela data do documento

`nearDate` ordena as linhas do extrato pela menor distância em dias em relação a uma data de referência. Empates seguem por data e UUID decrescentes. `maxDays` aceita 0 a 366 e restringe a distância de forma inclusiva antes dos totais e da paginação. A API, o painel e a exportação exibem `daysFromReference` com sinal. O atalho da fila de conciliação usa a data de registro do documento como referência e mantém moeda, direção e valor exato.

Com `nearDate`, informe `datePosition=BEFORE|SAME_DAY|AFTER` para selecionar linhas conforme a posição da data de referência em relação à data do extrato. Por exemplo, `BEFORE` encontra lançamentos posteriores à data de referência do documento. O filtro aplica-se antes dos totais e da paginação e combina com `maxDays`.

## Tempo até a primeira conciliação

A trilha bancária aceita `firstMatchTiming=1` para medir minutos completos entre a importação da linha e seu primeiro evento de conciliação. A consulta considera os primeiros eventos que pertencem ao recorte selecionado, antes da paginação. Uma nova conciliação da mesma linha não gera outra medição. O painel e o JSON mostram quantidade, mínimo, máximo e média em minutos inteiros por conta, moeda e direção. Eventos anteriores à importação entram na contagem de cronologia inválida e ficam fora da média.

O filtro `minimumFirstMatchMinutes` seleciona apenas as primeiras conciliações com prazo medido maior ou igual ao mínimo informado (0 a 5256000 minutos). Ele se combina com os demais filtros antes dos totais e da paginação. Com a medição habilitada, cada evento indica se foi a primeira conciliação e, quando a cronologia é válida, os minutos transcorridos.

`minAmountMinor` e `maxAmountMinor` filtram a trilha pelo valor da linha do extrato em unidades monetárias mínimas. Informe `currency` para delimitar a comparação a uma moeda. Os limites são inclusivos, aceitam inteiros não negativos de até 19 dígitos e se aplicam antes dos totais e da paginação. O JSON registra os limites exatos em texto.

## Idade das pendências de conciliação

A fila de conciliação aceita `minAgeDays` e `maxAgeDays` para selecionar uma faixa inclusiva de idade. A idade em dias é a diferença entre a data de referência e a data da linha do extrato ou do documento no fuso já usado pela fila. A seleção limita as pendências antes dos totais, da análise de candidatos e da paginação, e os limites constam no JSON exportado.

Use `pendingAge=1` para incluir no extrato e na exportação o início da pendência e sua duração em horas completas. O prazo começa na importação ou na desconciliação mais recente, quando esta é a última ação da trilha. `minimumPendingHours` aceita de 0 a 87600 horas e aplica o mínimo inclusivo antes dos totais e da paginação. Esse filtro considera apenas linhas ainda pendentes com cronologia válida.

Use `pendingOrigin=ALL|IMPORTED|REOPENED|DIVERGENT` para triar linhas atualmente sem conciliação. `IMPORTED` identifica linhas sem evento na trilha, `REOPENED` identifica linhas cujo último evento foi uma desconciliação e `DIVERGENT` identifica linhas cujo último evento ainda registra vínculo. O resumo `pendingOriginSummary` informa a contagem e o valor por origem, moeda e direção antes do filtro de origem e da paginação, respeitando os demais filtros. A linha também exibe o tempo em aberto.

## Conferência da partida no razão

A controladoria pode usar `auditLedger=1` no dossiê de uma linha conciliada para comparar moeda e valor com a partida original de pagamento, recebimento ou reembolso. O relatório mostra o lado financeiro da partida, com contas, competência, valor exato e ocorrência de estorno. Partidas ausentes, ambíguas ou divergentes têm estados próprios. A conferência usa a mesma empresa e filial da linha e pode ser exportada pelo painel.

A consulta de extratos aceita `ledgerStatus=ALL|CONSISTENT|DIVERGENT|MISSING_ENTRY|AMBIGUOUS|UNMATCHED` para a controladoria. O painel e a exportação mostram a classificação por linha e o ID da partida quando única. O resumo por situação considera os outros filtros antes da seleção do estado do razão e da paginação. O dossiê leva aos valores e às contas conferidos.

## Disponibilidade de candidatos na fila

Com `candidateCoverage=1`, a fila informa quantas linhas bancárias atualmente livres na filial correspondem à moeda, direção e valor exato de cada documento pendente até a data de referência. `candidateState=NONE|UNIQUE|MULTIPLE` filtra os documentos pela quantidade de candidatos e mantém o resumo por situação antes desse filtro e da paginação. A contagem não associa documentos a linhas ou reserva candidatos. O painel e o JSON mostram a mesma cobertura.

Use `candidatePerspective=STATEMENT` para conferir, em cada linha bancária livre, quantos pagamentos de fornecedores, recebimentos ou reembolsos de clientes registrados na filial poderiam conciliá-la. A cobertura usa moeda, direção e valor exato, com documentos efetivos até `asOf` no fuso contábil da empresa. O recorte aceita filtros de linhas bancárias, como conta, referência e recibo de importação, além de `candidateState`. O resumo por disponibilidade considera as linhas antes do filtro de situação de candidatos e da paginação. Ao abrir a busca de documentos nesta perspectiva, o painel aplica o mesmo limite de data com `through` ao endpoint `GET /api/bank/statements/:id/match-candidates`.

Em ambas as perspectivas, informe `candidateMaxDays` de 0 a 366 para conferir candidatos dentro de uma distância inclusiva entre a data local do documento e a data da linha de extrato. O zero exige a mesma data. O limite `asOf` permanece aplicável. O painel transporta a janela para o detalhe de extratos ou documentos, e a exportação registra o valor em `filters.candidateMaxDays`.

`candidateDatePosition=BEFORE|SAME_DAY|AFTER` seleciona candidatos conforme a data local do documento em relação à linha bancária nas duas perspectivas. O critério pode ser combinado com `candidateMaxDays`, vale para as outras linhas que disputam cada candidato e é mantido no detalhe e no JSON.

Na perspectiva `candidatePerspective=STATEMENT`, use `candidateOverlap=ALL` para medir candidatos compartilhados. `SHARED` seleciona linhas com pelo menos um candidato que também pode conciliar outra linha bancária livre da filial. `EXCLUSIVE` seleciona linhas com candidatos que só correspondem à própria linha. A disputa considera todas as contas da filial até `asOf`, respeita a janela de dias e inclui linhas fora dos filtros de exibição. A página e o JSON mostram `sharedCandidateCount` por linha e `candidateOverlapSummary` antes dos filtros de candidatos e da paginação.

Use `candidateAmounts=1` para totalizar as pendências por moeda, direção e classe de disponibilidade dos candidatos. Quando o compartilhamento é solicitado, a resposta também totaliza por classe de compartilhamento. Cada linha é contada uma vez em cada classificação aplicável. Os totais exatos são calculados em unidades monetárias mínimas antes dos filtros de disponibilidade e compartilhamento e da paginação. Os demais filtros e a janela de datas permanecem aplicáveis.

Na perspectiva do extrato, combine `candidateMaxDays` ou `candidateDatePosition` com `candidateGap=ALL|OUTSIDE_WINDOW|NO_COMPATIBLE_DOCUMENT` para triar linhas sem candidato no recorte de datas. `OUTSIDE_WINDOW` indica que existe documento pendente de mesmo valor, moeda e direção na filial, com data até `asOf`, fora do critério de data selecionado. `NO_COMPATIBLE_DOCUMENT` indica que a consulta não encontrou tal documento até a data de referência. O painel e a exportação incluem o motivo por linha e `candidateGapSummary` antes dos filtros de candidatos e da paginação.

`invoiceId` filtra pelo identificador exato da nota ou fatura antes dos totais e da paginação. Combine com `documentId` para restringir ao pedido, pois notas de pedidos distintos podem compartilhar identificador. A projeção de caixa abre a mesma fila com a data de referência, o pedido, a nota ou fatura e o tipo da liquidação. A fila mostra apenas liquidações já registradas e ainda pendentes, e usa seus valores para buscar candidatos.

## Conferência de documentos projetados

`GET /api/bank/statements/:id/projected-documents` compara uma linha livre com os saldos atuais em aberto da projeção de tesouraria. A correspondência exige moeda, direção e valor exatos. O relatório separa pagamentos disponíveis, pagamentos bloqueados, recebimentos e reembolsos. Use `dueFrom` e `dueTo` para selecionar vencimentos com limites inclusivos. Os totais consideram o recorte completo e a lista mostra até 100 documentos. `download=1` baixa o mesmo JSON. Para conciliar a linha, registre primeiro o pagamento, recebimento ou reembolso.

`POST /api/bank/statements/:id/projected-documents/review` registra uma conferência documental imutável por linha livre. A controladoria informa `documentId`, `invoiceId`, `field` e `reason`, com identidade distinta de quem importou a linha. O comando confere novamente o saldo exato e preserva o retrato consultado, a justificativa, a autoria e a data. O registro continua visível no painel e no JSON após a conciliação efetiva. A conferência preserva a condição da linha, os saldos dos documentos e as partidas do razão.

O relatório de uma linha conferida também lista em `reconciliationCandidates` os registros aguardando conciliação do mesmo pedido e da mesma nota ou fatura. A correspondência exige tipo, moeda, direção e valor exatos. O painel permite à controladoria selecionar uma referência em `POST /api/bank/statements/:id/projected-documents/reconcile`. Recebimentos e reembolsos exigem justificativa. A rota revalida a seleção e usa as operações de conciliação de compras ou vendas, com trilha e idempotência. O pagamento, recebimento ou reembolso precisa estar registrado antes desse comando, que preserva os saldos e as partidas do razão.

Para linhas já conferidas, `reconciliationAudit` indica se a conciliação ainda é aguardada, confirmada na mesma fatura, divergente, desconciliada após a conferência ou carente de evidência. O relatório expõe a referência efetiva, o último evento registrado após a conferência e os campos divergentes. A comparação verifica o tipo, o pedido, a fatura, a moeda e o valor, além da correspondência entre extrato, documento efetivo e trilha bancária. Uma desconciliação preserva a conferência original e permite consultar novos candidatos.

## Conferência de saldo do extrato

Em **Conferir saldo do extrato**, a tesouraria ou a controladoria informa os saldos inicial e final do extrato de origem, a conta, a moeda e o período inclusivo. A consulta soma créditos e subtrai débitos da mesma conta e moeda na filial. O JSON de `GET /api/bank/statements/balance-check` aceita `accountCode`, `currency`, `from`, `to`, `openingMinor`, `declaredClosingMinor` e `download=1`. Valores informados e calculados usam inteiros com sinal em texto e unidades monetárias mínimas. A diferença é calculada como saldo calculado menos saldo final informado.

O resultado distingue saldo consistente, divergência e recorte sem lançamentos. A conferência mantém separadas as contagens e somas das linhas ainda pendentes de conciliação. Os saldos informados são usados na consulta e acompanham o relatório, sem gravar valores ou alterar vínculos.

A conferência do saldo e dos pontos de controle aceita `asOf=AAAA-MM-DD` para considerar somente importações registradas até o fim da data em UTC. As pendências usam o último evento de conciliação conhecido no corte. Para vínculos sem evento anterior ao corte, a data do vínculo atual identifica conciliações legadas já registradas. O painel e o JSON preservam a data consultada. O registro da evidência usa a conferência atual.

Selecione **Incluir evolução diária** ou envie `daily=1` para obter o saldo anterior e o saldo calculado por data de lançamento, com créditos, débitos e pendências de conciliação. A série contempla apenas as datas com movimentação, transporta o saldo entre elas e usa o mesmo recorte do resumo e do JSON. O detalhamento aceita até 366 dias inclusivos.

`POST /api/bank/statements/balance-check/checkpoints` compara saldos de fechamento declarados em datas específicas com a evolução calculada dos lançamentos importados. Envie os mesmos campos de conta, moeda, período e saldos da conferência de extrato e inclua `checkpoints`, uma lista com até 366 objetos `{ "date": "AAAA-MM-DD", "closingMinor": "10000" }` com datas distintas dentro do período. Dias sem lançamento carregam o saldo anterior. A resposta mostra as diferenças por data e os totais de conferências, inclusive quando o fechamento do período confere. Se a última data tiver saldo declarado na lista, ele deve coincidir com `declaredClosingMinor`. Use `download=1` para obter o JSON como arquivo. A operação é somente de leitura.

`checkpoints` também aceita o par opcional `creditMinor` e `debitMinor` por data. Envie os dois valores como totais não negativos em unidades monetárias mínimas. A conferência individual e `movementSummary` comparam os totais brutos independentemente dos saldos. Assim, a resposta identifica créditos e débitos divergentes mesmo quando suas diferenças se compensam e o saldo fecha.

A tesouraria pode registrar a conferência por `POST /api/bank/statements/balance-check/evidence` com os campos de saldos e `checkpoints`, incluindo `sourceReference` para identificar o extrato externo. O ERP recalcula e congela o relatório. O registro por filial tem lista paginada e dossiê em JSON. A controladoria pode registrar um parecer em `POST /api/bank/statements/balance-check/evidence/:id/review` com `decision` e `reason`. A aprovação exige saldos consistentes e créditos e débitos conferidos em todos os dias com lançamentos. A revisão recalcula o recorte para detectar mudanças após o registro. O parecer interno permanece vinculado ao relatório congelado.

O painel e `GET /api/bank/statements/balance-check/evidence/:id/comparison` mostram o saldo congelado e o atual, os dias que mudaram e os totais de cada versão. Novos movimentos tornam a evidência desatualizada, inclusive quando os valores líquidos se compensam. Mudanças somente nas pendências de conciliação aparecem no comparativo e preservam o estado `CURRENT` dos lançamentos. A revisão usa a mesma comparação. `download=1` baixa o JSON sem modificar o parecer registrado.

Use `approvalDetail=1` na comparação para identificar as datas com lançamentos sem totais declarados de créditos e débitos, as divergências diárias de saldo e de movimentos e a situação do saldo final. O painel e o JSON mostram esses critérios para a conferência registrada e para o extrato atual. `evidenceBlocker` informa a primeira pendência de saldo ou movimentos segundo o comando de aprovação.

Use `reviewActions=1` para consultar separadamente a disponibilidade e o primeiro bloqueio de aprovação e rejeição para o perfil autenticado. O painel consulta essas opções ao abrir a comparação atual e usa os mesmos critérios do comando para exibir as ações. O download preserva o diagnóstico para o perfil que o solicita.

O registro de evidências em `GET /api/bank/statements/balance-check/evidence` aceita `accountCode`, `currency`, `recordedFrom` e `recordedTo` com datas inclusivas em UTC, além de `reviewStatus=ALL|PENDING|APPROVED|REJECTED` e `limit` de 1 a 100. Quando há filtros, o JSON traz `filteredCount` de todo o recorte e `reviewSummary` com os totais por parecer antes do filtro de situação e da paginação. Avance com `nextCursor` e use `download=1` para baixar o registro da página, com os dossiês individuais disponíveis separadamente.

Com `validity=1`, o ERP confere as evidências aprovadas da página com os movimentos atuais em uma única visão do banco. Cada aprovada recebe `validity=CURRENT|OUTDATED`. O campo `validitySummary` contabiliza as aprovadas vigentes e desatualizadas na página. O cálculo aceita até 10 registros por página, com 10 por padrão, e está disponível no painel e na exportação. Mudanças restritas aos vínculos de conciliação preservam a vigência dos movimentos.

Use `asOf=AAAA-MM-DD` para consultar o registro e os pareceres até o fim do dia em UTC. Evidências registradas depois do corte ficam fora da consulta. Pareceres posteriores aparecem como pendentes no recorte e seus dados ficam fora da página e do JSON. Os filtros de parecer, os totais e o cursor usam a situação no corte. Se combinado com `validity=1`, o ERP compara as evidências aprovadas no corte com o extrato atual.

O dossiê individual aceita a mesma data de corte e preserva o relatório congelado da evidência. Se a evidência foi registrada depois da data escolhida, o dossiê retorna 404. Na consulta histórica, o link de download do painel inclui o corte e a comparação de vigência continua usando o extrato atual.

Use `reviewedFrom` e `reviewedTo` para selecionar pareceres por dias inclusivos em UTC, ou `minReviewHours` para selecionar evidências que aguardaram pelo menos o número informado de horas completas entre registro e parecer. Esses filtros excluem evidências sem parecer no recorte, respeitam `asOf` e são aplicados antes da contagem e do cursor. O painel e o JSON mostram `reviewHours` por evidência, com horas inteiras em texto ou valor nulo para cronologia inconsistente.
