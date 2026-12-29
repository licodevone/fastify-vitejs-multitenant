# Registro profissional do piloto

O perfil de gestão de RH cadastra equipes, posições e colaboradores por filial. O leitor de RH consulta os registros da própria filial. Cada posição pode apontar para outra posição preexistente como supervisora. O vínculo de supervisão permanece fixo após o cadastro, de modo que novas posições não formam ciclos.

O colaborador tem nome profissional, código interno e histórico de lotações. Cada transferência encerra o período anterior e inicia outro na mesma data, com uma transação única. A data final é exclusiva e a nova data precisa ser posterior ao início da lotação anterior. O encerramento e as transferências registram motivo, identidade e momento da ação. A consulta distingue lotações agendadas, ativas e encerradas na data civil de São Paulo.

O cadastro aceita somente os campos profissionais previstos. Vínculo trabalhista, folha, CPF, remuneração, dados pessoais adicionais, correção de vigências e atualização da hierarquia continuam fora deste recorte.

`GET /api/hr/registry` aceita os filtros combináveis `code` (código interno completo) e `name` (trecho literal do nome profissional), sem distinção de maiúsculas. O filtro `assignmentStatus` aceita `ASSIGNED` para colaboradores com atribuição vigente e `UNASSIGNED` para colaboradores sem atribuição vigente. O filtro `teamId` seleciona os colaboradores com atribuição vigente em uma equipe por UUID. A vigência usa a data civil de São Paulo, com início inclusivo e fim exclusivo. Uma equipe inexistente ou fora da filial retorna uma lista de colaboradores vazia. O recorte da equipe também fica vazio quando combinado com `UNASSIGNED`. Situação ou identificador inválido retorna 400.

O filtro opcional `asOf=AAAA-MM-DD` usa a data indicada para avaliar a vigência e classificar as atribuições no cadastro e no dossiê individual. Os filtros de equipe e de situação usam essa mesma data. O painel apresenta a posição vigente no dia selecionado, com ações de alteração disponíveis na consulta sem data de referência explícita. As atribuições e a estrutura correspondem aos registros disponíveis no momento da consulta.

O filtro `positionId` seleciona colaboradores com lotação vigente na posição indicada, por UUID, na mesma data de referência. Combine com equipe, situação, código ou nome. Posições de outra filial ou inexistentes retornam um recorte vazio.

O painel exibe a posição vigente de cada colaborador em páginas de 50. A consulta aplica os filtros antes da paginação e mantém o histórico completo de cada colaborador selecionado e a estrutura de equipes e posições da filial.

Envie `limit` de 1 a 100 para obter `total`, a contagem exata dos colaboradores filtrados antes da paginação em texto decimal. Quando houver outra página, `nextCursor` contém o UUID do último colaborador exibido. Reenvie esse valor em `cursor` com os mesmos filtros para continuar em ordem de código. O cursor deve pertencer à filial. Sem `limit` e `cursor`, a resposta preserva o formato anterior e retorna até 100 colaboradores.

O histórico no painel oferece o dossiê individual em `GET /api/hr/collaborators/:id/export`. O JSON versionado registra a data de referência, o cadastro profissional e todas as atribuições com vigências, autoria e motivo de encerramento. O download mantém o escopo por filial dos perfis de gestão e leitura de RH.

`GET /api/hr/positions` lista a estrutura de posições da filial para a gestão e a leitura de RH. O filtro opcional `teamId` seleciona a equipe por UUID. Um UUID inválido retorna 400. Uma equipe inexistente ou fora do escopo retorna uma lista vazia. A resposta contém os identificadores da posição, da equipe e da posição superior, além do título. O painel consulta esse recorte na seção de equipes e posições.

`GET /api/hr/positions/export` exporta a mesma estrutura como JSON versionado, com `schemaVersion: 1`, `filters.teamId` e `positions`. O arquivo contém somente os campos organizacionais da listagem. O download no painel usa a equipe da última consulta bem-sucedida.

Na consulta de posições, `title` busca um trecho literal do título sem distinção de maiúsculas. `supervisorPositionId` seleciona as posições diretamente subordinadas ao UUID informado. O painel e a exportação combinam os dois filtros com equipe e mantêm o escopo da filial.

O resumo `/api/hr/staffing-summary` informa, por equipe e para toda a filial, quantas posições estão cadastradas, quantas têm atribuição vigente e quantos colaboradores distintos estão atribuídos. O início da atribuição é inclusivo e o fim é exclusivo. Uma posição sem atribuição vigente pode ter atribuições futuras e o cadastro não define capacidade ou vagas. A resposta não expõe nomes nem códigos de colaboradores.

O filtro opcional `teamId` seleciona uma equipe da filial por UUID. O total usa o recorte escolhido e continua contando colaboradores distintos. Uma equipe inexistente ou fora do escopo retorna um recorte vazio.

O filtro opcional `asOf` aceita uma data histórica ou futura no formato `AAAA-MM-DD` e pode ser combinado com `teamId`. O resumo usa a estrutura atual de equipes e posições e avalia a vigência das atribuições na data escolhida. Por padrão, usa a data civil de São Paulo. Uma data inválida retorna 400.

`GET /api/hr/staffing-summary/export` retorna o resumo em JSON versionado, com a equipe em `filters.teamId` e a data efetiva em `asOf`. O painel baixa a equipe e a data exibidas na última consulta bem-sucedida e recalcula as contagens com as atribuições registradas no momento do download. O arquivo mantém as mesmas permissões da consulta e inclui identificadores e nomes de equipes, além das contagens agregadas.

Com `includePlanned=1`, o painel, o resumo e a exportação dividem as posições sem atribuição vigente entre as que têm (`positionsWithoutAssignmentWithFuture`) e as que não têm (`positionsWithoutAssignmentWithoutFuture`) atribuição com início posterior à data de referência. Cada posição conta uma vez, mesmo com várias atribuições futuras registradas. As duas contagens somam o total de posições sem atribuição vigente, usando os registros disponíveis na consulta.

O parâmetro opcional `plannedThrough` informa uma data final de planejamento posterior a `asOf` no formato `AAAA-MM-DD` e ativa as contagens de atribuições futuras. O painel, a API e o JSON mostram quantas posições sem atribuição vigente têm o primeiro início futuro até essa data (`positionsStartingThrough`), inclusive, e quantas têm o primeiro início depois dela (`positionsStartingAfter`). Ambos os números excluem posições sem atribuições futuras, que aparecem em contagem própria.

`GET /api/hr/staffing-movements` resume movimentações por equipe no intervalo inclusivo `from` e `to` (AAAA-MM-DD), com filtro opcional `teamId`. A consulta usa a filial autenticada e as datas de vigência registradas, inclusive mudanças futuras dentro do intervalo. Atribuições consecutivas do mesmo colaborador com fim e início na mesma data contam como transferência. Dentro da equipe, a transferência conta uma vez. Entre equipes, conta uma saída na origem e uma entrada no destino. Inícios e encerramentos sem transição consecutiva contam separadamente. As contagens são agregadas em texto decimal, sem identificadores ou dados de colaboradores. O painel e a API baixam o mesmo JSON por `?download=1` junto aos filtros da consulta.

Com `monthly=1`, o relatório também mostra as contagens nos meses de vigência com movimentações. A série mensal mantém a equipe e as datas consultadas, inclusive quando a primeira ou a última competência está incompleta. O painel e o JSON preservam os totais do intervalo e os agregados por equipe.

Use `transferRoutes=1` para detalhar as transferências por equipe de origem e de destino. Cada transferência entra uma vez nesse quadro, inclusive quando origem e destino são a mesma equipe. Ao selecionar `teamId`, a matriz inclui as transferências que partem da equipe ou chegam a ela. O painel e o JSON exibem somente equipes e contagens agregadas.

`GET /api/hr/staffing-history` reúne até 24 competências no intervalo inclusivo `from` e `to` (AAAA-MM-DD), com filtro opcional `teamId`. Cada linha representa a lotação registrada no último dia do mês ou na data final quando o mês estiver parcial. A contagem de colaboradores é distinta e a das posições usa o cadastro atual da filial. O início da atribuição é inclusivo e o fim é exclusivo. O painel baixa o mesmo relatório em `?download=1`, com contagens em texto decimal e sem nomes, códigos ou identificadores de colaboradores.

`GET /api/hr/staffing-comparison` compara a quantidade de colaboradores atribuídos por posição nas datas `from` e `to` (AAAA-MM-DD) usando a estrutura atual da filial. O relatório agrega por equipe e totaliza o recorte. Separa posições que passaram a ter atribuição, deixaram de ter, aumentaram ou reduziram a contagem mantendo atribuição nas duas datas, ou conservaram a contagem. Uma troca de colaborador que mantém a contagem entra no último grupo. A seleção opcional `teamId` recorta a equipe. O painel e `?download=1` oferecem o mesmo relatório, com contagens em texto decimal e sem dados individuais.

Com `compareCollaborators=1`, `collaborators` mostra quantos colaboradores distintos tinham uma atribuição nas duas datas (`bothDates`), somente na inicial (`onlyBefore`) ou somente na final (`onlyAfter`). O painel inclui essa visão e a mantém no JSON baixado. Uma transferência entre equipes pode aparecer como saída de uma equipe e entrada em outra, enquanto a mesma pessoa conta uma vez no total da filial como presente nas duas datas. As contagens comparam apenas as datas selecionadas, sem inferir continuidade ao longo do intervalo.
