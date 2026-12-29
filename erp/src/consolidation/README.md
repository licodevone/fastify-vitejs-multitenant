# Balancete de movimentos por grupo

O piloto reúne os movimentos mensais do razão de empresas com participação registrada no grupo para o período consultado. A consulta usa o mês original de cada lançamento e abrange as filiais de cada participante. A saída distingue períodos abertos, fechados e sem cadastro de lançamentos.

O perfil de controle de grupo exige também uma concessão ativa para a combinação de usuário, empresa e filial. A concessão de demonstração pertence à matriz da Horizonte e abrange Horizonte e Vértice. Os perfis contábeis comuns continuam limitados às consultas do próprio escopo.

Os saldos locais permanecem discriminados por empresa, conta e moeda. Os totais do grupo somam somente contas com equivalência explícita. A lista de saldos locais mantém os códigos de origem, sinaliza as contas sem equivalência e informa a quantidade dessas linhas. Cada valor monetário é uma string inteira em unidades monetárias mínimas.

Uma única consulta retorna a posição do grupo. Ela usa as equivalências cadastradas no piloto e preserva os períodos dos lançamentos. Quando existirem contas locais sem equivalência, o total de grupo pode ficar incompleto e a origem permanece disponível para conferência. O balancete apresenta movimentos do mês antes de eliminações e sem saldos de abertura, ajustes de consolidação, regras cambiais, cálculo de participação ou validação oficial.

O painel e o JSON do balancete mostram a cobertura das equivalências em `mappingCoverage`, agrupada por empresa e moeda. Cada linha conta as contas locais com movimento mapeadas e sem equivalência e mostra os débitos, créditos e o movimento líquido excluídos dos totais do grupo. Os valores permanecem em texto nas unidades monetárias mínimas da moeda. A tabela de cada empresa exibe a situação da competência e a equivalência de cada conta local.

`GET /api/consolidation/groups/:id/trial-balance?period=AAAA-MM&balances=1` e a exportação `/trial-balance/export` com os mesmos parâmetros acrescentam `position`. O painel oferece essa opção em Detalhamento. A posição usa o razão acumulado das empresas participantes na competência consultada, incluindo saldos constituídos antes da adesão ao grupo. O saldo anterior inclui as competências anteriores. As partidas do módulo de abertura na competência formam o ajuste de abertura. Os demais lançamentos da competência, incluindo os estornos registrados como correções contábeis, formam o movimento líquido. O saldo final combina o saldo anterior, o ajuste e o movimento, com sinal de débito menos crédito.

`position.accounts` lista as contas locais por empresa e moeda. `position.totals` agrega as equivalências atuais por conta do grupo e moeda. `position.unmapped` mostra os saldos excluídos dos totais por empresa e moeda. As correções e os estornos entram na competência em que estão no razão. A posição usa a moeda original de cada saldo e antecede eliminações intercompanhia.

Use `asOf=AAAA-MM-DD` na consulta e na exportação do balancete para incluir somente lançamentos ocorridos até o fim da data em UTC. O corte se aplica aos movimentos, à cobertura das equivalências e aos saldos acumulados. As equivalências e as situações de fechamento usam o cadastro atual, conforme indicado em `basis`. O painel abre os detalhes da cobertura e das conciliações com a mesma data de corte.

Em **Ver contas e filiais**, a consulta `GET /api/consolidation/groups/:id/mapping-gaps?period=AAAA-MM&companyId=...&currency=...` detalha as contas sem equivalência de uma empresa participante na competência solicitada. Exibe nome, tipo e situação do plano local quando cadastrados e discrimina por filial a quantidade de partidas e os valores excluídos. Os totais da empresa e da moeda abrangem todo o recorte. Cada página apresenta até 50 contas em ordem de código. Para avançar, informe o `nextAfterAccount` da resposta em `afterAccount`. O download usa `download=1` e preserva o mesmo recorte e a página consultada.

Use `branchId` para limitar o recorte ao código exato da filial da empresa participante e `account` para buscar um trecho literal do código da conta local, sem distinção entre maiúsculas e minúsculas. Os critérios são combináveis e se aplicam às partidas, aos totais e à paginação. O JSON devolve os critérios informados em `filters`.

Use `asOf=AAAA-MM-DD` para considerar os lançamentos ocorridos até o fim da data em UTC. O painel e o download aplicam o corte às partidas antes dos totais e da paginação. O relatório continua usando o plano de contas e o cadastro de equivalências atuais e identifica essa base como `accountBasis: "CURRENT_CHART_AND_MAPPING"`.

A opção **Conferir cobertura das filiais** utiliza `GET /api/consolidation/groups/:id/branch-review?period=AAAA-MM`. A conferência percorre as empresas participantes na competência e inclui todas as filiais, inclusive aquelas com zero lançamentos. O relatório mostra o estado de fechamento da competência na empresa e o número exato de lançamentos, partidas, lançamentos sem partidas, lançamentos com partidas insuficientes ou valores inconsistentes e partidas sem equivalência por filial. Use `download=1` para baixar o JSON com a mesma cobertura.

Em **Ver lançamentos com ocorrências**, a consulta `GET /api/consolidation/groups/:id/branch-review/issues` recebe `period`, `companyId` e `branchId`. O filtro opcional `issue` aceita `MISSING_LINES`, `INVALID_LINES` ou `UNMAPPED_LINES`. Cada lançamento aparece uma vez e pode ter mais de uma ocorrência. A consulta mostra o total do recorte e até 100 lançamentos ordenados pelo identificador do razão. Use `nextAfterEntry` em `afterEntry` para avançar e `download=1` para exportar a página com os mesmos filtros.

Na conferência e no detalhe, use `asOf=AAAA-MM-DD` para incluir lançamentos da competência ocorridos até o fim da data escolhida em UTC. O corte é aplicado antes dos totais e da paginação. O painel transmite a data aos detalhes e aos arquivos JSON. As empresas participantes, a situação da competência e os mapeamentos são consultados no cadastro atual.

`module`, `currency` e `account` selecionam códigos exatos de módulo, moeda e conta local. O filtro por conta inclui lançamentos que contenham essa conta, mantendo a contagem de partidas e os valores do lançamento inteiro. O total considera os filtros antes do cursor.

## Prévia de eliminação intercompanhia

Com uma concessão ativa para o grupo, o controle pode indicar duas linhas mapeadas do razão para uma competência. As linhas precisam pertencer a empresas diferentes com participação vigente, ter a mesma moeda e registrar valores iguais em sentidos opostos. A consulta oferece até 100 linhas recentes da competência e indica quando há mais registros. Lançamentos de abertura, estornos e originais já estornados até a competência ficam fora da seleção.

A prévia devolve as duas linhas de origem e o par balanceado de ajustes propostos, em unidades monetárias mínimas e com débito e crédito invertidos por empresa e conta de grupo. A seleção do par é uma indicação do operador. A confirmação documental ocorre na conciliação bilateral. O lançamento da eliminação permanece pendente.

`GET /api/consolidation/groups/:id/elimination-preview/export?period=AAAA-MM` exporta em JSON versionado as linhas disponíveis para conferência. O arquivo inclui grupo, competência, valores em texto e indicador de truncamento. A rota usa as permissões e os limites da consulta e realiza apenas leitura.

A consulta e o download aceitam os filtros combináveis `currency` (código de três letras) e `amountMinor` (valor exato como inteiro positivo em unidades monetárias mínimas). O valor localiza o mesmo débito ou crédito antes do limite. A seleção do par reaplica as regras da prévia após a consulta.

Em **Buscar contrapartidas**, selecione uma partida da consulta ou informe o identificador do lançamento e o número da partida de referência. A consulta e o JSON recebem `anchorEntryId` e `anchorLineNumber` juntos, devolvem a referência em `anchor` e aplicam os filtros às contrapartidas de outras empresas, na mesma moeda e com débitos e créditos invertidos. A busca percorre as partidas elegíveis da competência antes do limite de 100 resultados e permite localizar contrapartidas mais antigas. Uma referência fora do recorte autorizado ou inelegível para eliminação retorna `404`.

## Evidência de conciliação bilateral

A lista de conciliações aceita o filtro opcional `status` em `GET /api/consolidation/groups/:id/reconciliations?period=AAAA-MM`. Os valores são `DRAFT` (em revisão), `APPROVED` e `REJECTED`. O filtro é aplicado ao grupo e à competência consultados antes do limite de 100 registros.

Os filtros `evidenceReference` (trecho literal em qualquer uma das evidências bilaterais, sem distinção de maiúsculas) e `recordId` (UUID completo da conciliação) podem ser combinados com `status`. A busca preserva as duas evidências da conciliação encontrada. O painel exporta o recorte em JSON versionado em `GET /api/consolidation/groups/:id/reconciliations/export`, com os mesmos filtros, permissões e indicador de truncamento da lista.

O painel pagina as conciliações da mais recente para a mais antiga e aceita filtro de moeda. As duas rotas aceitam `currency` em três letras maiúsculas, `limit` entre 1 e 100 e `cursor` com o UUID devolvido em `nextCursor`. O cursor pertence à mesma competência e ao mesmo grupo, mesmo que a conciliação avance de situação. Reutilize os filtros ao buscar a próxima página. Com qualquer um dos três parâmetros, `summary` mostra contagens e somas exatas de valores registrados por situação e moeda sobre o recorte inteiro, antes da paginação. Registros sem moeda ou valor disponível têm contagem própria. Valores representam os retratos das conciliações, inclusive das rejeitadas quando incluídas no recorte da consulta.

Com `currency`, use `minAmountMinor` ou `maxAmountMinor` para filtrar pelo valor registrado na conciliação. Os limites são inclusivos e aceitam inteiros decimais em texto, em unidades monetárias mínimas. A faixa é aplicada ao resumo antes da paginação. O painel e a exportação JSON preservam os limites exatos.

O filtro `minPendingHours` inclui conciliações sem parecer há pelo menos o número informado de horas completas, de 0 a 87600. O cálculo usa o momento da consulta ou, com `asOf`, o último instante da data em UTC. Um parecer posterior à data de corte mantém a conciliação pendente naquela data. O resumo e a exportação consideram todo o recorte antes do cursor.

`decidedFrom` e `decidedTo` selecionam conciliações pela data UTC do parecer, com limites inclusivos. O corte `asOf` mantém apenas os pareceres já registrados naquela data. O resumo cobre todo o recorte, o cursor deve pertencer a ele, e o JSON registra os limites consultados.

O painel oferece um dossiê JSON versionado por conciliação em `GET /api/consolidation/groups/:id/reconciliations/:recordId/export`. O arquivo reúne a prévia preservada no registro, as referências de evidência de cada empresa, a justificativa, a autoria e o parecer disponível no momento do download. Os valores permanecem em texto. A consulta exige papel de controle ou revisão do grupo e concessão vigente para o usuário na empresa e filial.

Use `asOf=AAAA-MM-DD` para consultar o registro, o JSON da fila ou o dossiê até o fim do dia em UTC. Registros posteriores ficam fora do recorte. Registros já capturados e ainda sem parecer naquele dia aparecem em revisão, com o resumo calculado nessa situação antes da paginação. O painel histórico oferece consulta e exportação.

Em cada conciliação, **Comparar com o razão atual** reaplica os critérios de elegibilidade e mapeamento à mesma dupla de linhas e competência. `GET /api/consolidation/groups/:id/reconciliations/:recordId/comparison` retorna a prévia registrada e a atual, com estado `MATCHED`, `CHANGED` ou `UNAVAILABLE`. O último estado indica que a dupla já não é elegível e tem a prévia atual nula. Adicione `download=1` para baixar o JSON versionado, com os mesmos controles de acesso do dossiê. A comparação reflete a consulta atual. O fluxo de aprovação verifica novamente a elegibilidade e a igualdade com a prévia registrada.

Com `detail=1`, o painel e o JSON relacionam os campos alterados na prévia e nas partidas identificadas pelo lançamento e número da linha. Cada diferença inclui o valor registrado e o atual. Valores monetários permanecem em texto nas unidades mínimas. Quando a dupla não pode ser comparada, `differences` é nulo e `unavailableReason` informa o motivo.
