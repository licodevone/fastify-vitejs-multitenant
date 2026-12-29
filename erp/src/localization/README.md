# Conferência interna Brasil–Portugal

O controle e a gerência contábil podem consultar documentos reais de compra e venda da filial. A busca lista até 100 documentos de parceiros ativos do outro país, com papel comercial compatível e situação diferente de cancelado. Em uma venda, a filial é a origem. Em uma compra, a filial é o destino. O país do parceiro vem do cadastro mestre, e a jurisdição da filial vem da organização.

A conferência recebe o tipo e identificador do documento e uma data de referência. Ela verifica o vínculo comercial e sua versão, a estrutura do identificador fiscal cadastrado, a moeda BRL ou EUR e a presença de valor positivo. A data deve ser igual ou posterior à criação do documento no fuso da filial. Os valores monetários são retornados como texto decimal em unidades mínimas. Uma mudança posterior no parceiro é sinalizada para revisão. O recorte usa o cadastro vigente na consulta e a versão do vínculo armazenada no documento.

O resultado indica se o cenário passou nas verificações internas. O sistema não altera pedidos, parceiros ou lançamentos. Apuração tributária, situação cadastral oficial, despacho aduaneiro e integrações externas exigem validação própria.

## Evidência da conferência Brasil–Portugal

O perfil de controle registra a captura com documento, data de referência e justificativa. A evidência armazena os lados da operação, o valor exato, a referência do cadastro e as pendências observadas na consulta. É possível registrar uma captura com pendências para documentar a devolução.

A gerência contábil aprova ou devolve a captura com justificativa. Para aprovar, a captura precisa estar completa e corresponder aos dados que o servidor consulta novamente no momento da revisão. Uma mudança requer nova captura. O registro da evidência e o parecer ficam em tabelas imutáveis.

Em cada conferência, **Comparar com os dados atuais** consulta `GET /api/localization/cross-border/evidence/:id/comparison`. O painel sinaliza correspondência, alterações ou indisponibilidade do documento de origem. O JSON versionado, disponível também por `?download=1`, inclui as áreas alteradas, os códigos das pendências atuais e a elegibilidade para aprovação pelo perfil consultante. A leitura preserva as permissões da filial, e a aprovação repete a validação antes de gravar o parecer.

O painel e seu download usam `details=1` para mostrar os valores capturados e atuais por campo do documento, do parceiro, da origem e do destino. Valores em unidades mínimas permanecem como texto exato. O detalhe também identifica pendências novas e resolvidas, sem incluir identificadores fiscais. Quando o documento atual estiver indisponível, `detail` é nulo.

O painel consulta as evidências da filial por situação da revisão (`status=DRAFT|APPROVED|RETURNED`), tipo (`sourceKind=purchase|sales`) e UUID (`sourceId`) do documento e intervalo inclusivo da data de referência registrada (`businessFrom` e `businessTo`, em `AAAA-MM-DD`). Os filtros de `GET /api/localization/cross-border/evidence` são combináveis e se aplicam antes da paginação. Com `limit` de 1 a 100, a consulta também retorna `nextCursor`. Use esse valor em `cursor` com os mesmos filtros para continuar a leitura por data de criação e UUID decrescentes. O resumo representa o recorte inteiro, inclusive quando o cursor alcança o final. As consultas sem `limit` ou `cursor` conservam a prioridade de rascunhos e o limite de 100 evidências.

Os filtros `evidenceId` (UUID da evidência) e `readiness` (`READY` ou `INCOMPLETE`) também agem antes do limite. O resultado da conferência corresponde à captura registrada. O campo `summary` conta o recorte inteiro por situação e resultado da captura e representa as contagens em textos decimais.

Use `reviewedFrom` ou `reviewedTo` para limitar a consulta à data do parecer em UTC, no formato `AAAA-MM-DD`. Os dias informados são inclusivos. Ao aplicar qualquer um desses filtros, o recorte inclui apenas evidências com parecer registrado dentro do intervalo. O painel e o JSON preservam o filtro e calculam o resumo antes da paginação.

Use `asOf=AAAA-MM-DD` para consultar as capturas e os pareceres registrados até o fim da data em UTC. A conferência revisada depois do corte aparece em revisão no recorte histórico, e os dados daquele parecer ficam fora da lista. A situação, os filtros de revisão, os resumos e a paginação usam a mesma data no painel e na exportação. O painel conserva a comparação com os dados atuais e oferece os atos de revisão na consulta sem corte histórico.

O dossiê individual e seu JSON também aceitam `asOf`. A consulta mantém a captura original e inclui somente o parecer disponível ao fim do dia em UTC. A exportação individual exige um parecer já registrado na data escolhida. O download pelo painel usa a data selecionada na fila.

A comparação e seu download preservam `asOf` para determinar a existência da evidência e a situação do parecer até o fim do dia UTC. O campo `sourceBasis: CURRENT` identifica que a captura é comparada com a fonte vigente na consulta. No recorte histórico, `canApprove` é falso.

Use `reviewActions=1` na comparação para incluir `reviewActions.approve` e `reviewActions.return`, com `allowed` e `blocker` por decisão. O painel abre as ações na comparação e indica impedimentos por perfil, autoria, parecer existente ou corte histórico. Para aprovação, também indica captura incompleta, origem indisponível ou dados alterados. A devolução continua disponível para uma revisão independente de rascunho com pendências. O download mantém as mesmas opções da consulta no perfil ativo.

`issueCode` filtra pelo código exato de uma pendência registrada na captura. Com esse filtro ou com `summarizeIssues=1`, o painel e o JSON incluem `issueSummary`, com a quantidade de evidências que registraram cada código em todo o recorte, antes da paginação. Uma evidência com códigos diferentes conta uma vez em cada código. O resumo usa as capturas preservadas e não inclui identificadores fiscais.

Os filtros `partnerId`, `originCountry` e `destinationCountry` consultam o UUID e os países preservados na captura. Os países usam duas letras maiúsculas, como `BR` e `PT`. As contagens e a página usam o mesmo recorte. A exportação da fila mantém os filtros escolhidos e os metadados da evidência.

Use `currency` para filtrar pelo código de três letras da moeda registrada na captura. Com esse filtro ou com `summarizeAmounts=1`, o painel e o JSON mostram, por moeda, o total de capturas, quantas têm valor positivo válido e a soma exata em unidades mínimas antes da paginação. Cada captura contribui separadamente, inclusive quando há mais de uma captura do mesmo documento. Uma captura sem código de moeda válido entra no grupo de moeda nula, sem contribuir para a soma.

Use `minCapturedMinor` e `maxCapturedMinor` para selecionar uma faixa inclusiva do valor registrado. Cada limite é opcional e aceita até 30 dígitos inteiros em unidades monetárias mínimas. Com a faixa, somente capturas com moeda e valor positivo válidos entram no recorte. Combine com `currency` para selecionar uma única moeda. O painel e o JSON mostram os totais por moeda antes da paginação, inclusive com corte histórico.

O painel baixa a página consultada em JSON versionado por `GET /api/localization/cross-border/evidence/export`, com os mesmos filtros, limite e cursor. O arquivo contém identificador interno, situação e datas de registro e revisão para cada evidência da página, além do resumo agregado e da indicação de truncamento. A exportação usa as mesmas permissões da consulta.

O JSON de revisão usa `formatVersion: 1` e os dados congelados, inclusive quando o pedido ou o parceiro são alterados depois. O pacote documenta a conferência interna e pode ser consultado pelo controle ou pela gerência da mesma filial após aprovação ou devolução.
