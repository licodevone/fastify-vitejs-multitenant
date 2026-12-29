# Cotações de câmbio do piloto

A empresa registra cotações por par direcionado, data civil e fonte declarada. Uma taxa de `5.005` no par `USD` → `BRL` representa 5,005 unidades de BRL para uma unidade de USD. O registrador cadastra a taxa em formato decimal textual. Outro usuário, com perfil de revisão, aprova ou rejeita a versão e registra a justificativa. Uma nova versão pendente ou rejeitada preserva a última aprovação utilizável.

O histórico aceita filtros por moeda de origem, moeda de destino, data, fonte e situação da revisão (`PENDING`, `APPROVED` ou `REJECTED`). `GET /api/fx/quotes/export` usa as permissões e os filtros da consulta, inclusive o cursor. O arquivo JSON versionado informa o recorte efetivo, os valores decimais em texto e o cursor da próxima página quando há mais de 100 registros no recorte. O download consulta as cotações da empresa no momento da solicitação.

O histórico e o JSON aceitam `rateFrom` e `rateTo` para filtrar por intervalo inclusivo da data da cotação. O dossiê em `GET /api/fx/quotes/:id/export` baixa a versão exata selecionada, com a taxa decimal em texto, a fonte e os dados da decisão, no mesmo escopo da empresa.

Use `reviewedFrom` e `reviewedTo` para limitar o histórico a cotações revisadas no intervalo inclusivo em UTC. Os limites podem ser informados separadamente e aplicam-se antes da contagem e da paginação. Cotações pendentes ficam fora desse recorte.

Use `asOf=AAAA-MM-DD` para ver o cadastro e baixar o JSON com o estado ao fim da data em UTC. O recorte exclui versões registradas depois do corte. Pareceres posteriores ficam pendentes com data, autoria e motivo nulos. O uso das aprovações, os filtros de revisão e os totais são calculados no corte, antes da paginação. O painel histórico leva a mesma data ao dossiê e à comparação entre versões. A comparação seleciona a aprovação anterior entre as versões já aprovadas até o fim da data.

Com `limit` de 1 a 100, a consulta e a exportação informam `total`, a contagem exata das cotações filtradas antes do cursor. Mantenha os filtros e o limite ao enviar `nextCursor` como `cursor`. O painel exibe 50 cotações por página e preserva o recorte no JSON.

`GET /api/fx/quotes/:id/comparison` compara a versão selecionada com a última aprovação de número inferior na mesma empresa, par, data e fonte. A diferença decimal em texto é a taxa selecionada menos a anterior. Sem aprovação anterior, `previousApproval` e `difference` são nulos. O painel oferece a consulta e o JSON por `download=1`.

Use `reviewAction=1` na comparação para saber se o perfil autenticado pode aprovar ou rejeitar. O diagnóstico usa as regras de perfil, autoria e situação do comando de revisão. O painel oferece as decisões no comparativo atual. Com `asOf`, o JSON identifica que a revisão está bloqueada na consulta histórica.

No registro e no JSON, `minPendingDays` seleciona cotações ainda sem parecer com pelo menos a idade informada, de 0 a 36500 dias corridos. Cada linha do recorte informa `pendingDays`, calculado entre a data de registro e a data atual ou de corte, ambas em UTC. O filtro é aplicado antes da contagem e da paginação.

A fila e a exportação filtram pela data de registro em UTC com `createdFrom` e `createdTo`. Cada limite é inclusivo e opcional. Os filtros podem ser combinados com a data da cotação, com a data do parecer e com o corte histórico. A versão aprovada utilizável é determinada no histórico até o corte antes de aplicar o filtro de registro.

No histórico e na exportação, `approvalUse` identifica a última aprovação de cada par, data e fonte como `CURRENT` e as aprovações anteriores como `HISTORICAL`. Versões pendentes ou rejeitadas têm valor nulo. O painel permite filtrar por uso antes da paginação. Uma nova revisão pendente ou rejeitada preserva a última aprovação utilizada na conversão por padrão.

A conversão usa uma taxa aprovada da mesma empresa, no par, na data e na fonte informados. Informe o valor de origem como número inteiro textual em unidades monetárias mínimas e as escalas das moedas de origem e destino. Por exemplo, `amountMinor: "100"` com ambas as escalas iguais a 2 representa uma unidade da moeda de origem. Para o exemplo acima, o resultado é `"501"` unidades mínimas da moeda de destino, com arredondamento ao inteiro mais próximo e empates afastados de zero.

O resultado inclui o identificador, a versão, a taxa e os dados de revisão. Para reproduzir uma simulação histórica após nova revisão, informe também o `quoteId` da versão aprovada anterior. A operação é somente leitura e usa aritmética inteira para preservar precisão. O fluxo não substitui a data, não inverte a direção automaticamente e não gera lançamentos. A origem da taxa é declarada pelo registrador. Fontes oficiais, regras contábeis locais e uso em operações reais exigem verificação e integração próprias.

## Cobertura diária da cotação

`GET /api/fx/coverage` recebe `baseCurrency`, `quoteCurrency`, `source`, `rateFrom` e `rateTo`. O painel e o JSON mostram até 366 dias corridos inclusive, com a aprovação utilizável e a última versão por data. Cotações ausentes, sem aprovação e em revisão ou rejeitadas têm estados próprios. Uma aprovação anterior permanece utilizável enquanto uma nova versão aguarda revisão ou quando a nova versão é rejeitada. O resumo conta dias por situação e separa aprovações com substituição em revisão. O painel abre os dossiês e baixa o mesmo recorte por `download=1`.

`GET /api/fx/coverage/comparison` aceita os filtros da cobertura e `compareSource`, uma segunda fonte distinta. Para o mesmo par e data, mostra a aprovação utilizável de cada fonte e a diferença decimal exata, calculada como a segunda taxa menos a primeira. A diferença fica nula quando falta uma aprovação. O resumo separa cobertura exclusiva, ausência nas duas fontes e taxas iguais ou diferentes. Baixe o mesmo relatório por `download=1`.

Use `gapsOnly=1` para exibir somente dias sem aprovação utilizável. Na comparação, o dia aparece se faltar aprovação em pelo menos uma das fontes. O resumo continua considerando todo o intervalo e o JSON da consulta ou do download inclui `filters.gapsOnly` e as datas do recorte.

Na comparação de duas fontes, `minAbsoluteDifference` seleciona dias com aprovação nas duas fontes e diferença absoluta igual ou superior ao valor. Informe um decimal positivo com ponto e até 12 casas decimais. O cálculo é exato e preserva o sinal da diferença exibida. `atOrAboveMinimum` indica quantos dias atingiram o valor, e os demais totais cobrem o intervalo completo. Selecione esse filtro ou `gapsOnly` por consulta.

Use `asOf=AAAA-MM-DD` na cobertura ou na comparação para consultar as versões e os pareceres registrados até o fim desse dia em UTC. Versões registradas depois do corte ficam fora do recorte. Se o parecer ocorrer depois do corte, a versão aparece como pendente e a última aprovação disponível naquela data continua utilizável. A data de corte vale para as duas fontes e consta no JSON. Os links do painel abrem os dossiês atuais.
