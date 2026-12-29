# Mudanças regulatórias

O cadastro reúne título, jurisdição, data de vigência, URL HTTPS fornecida pelo analista e avaliação de impacto. O endereço passa por validação sintática, sem consulta da página pelo servidor. A revisão humana verifica a autoria, a situação e a aplicabilidade da fonte.

O analista registra preparação, simulação e envio. Preparação e simulação exigem referência de evidência. O revisor pode devolver para alterações ou aprovar. Alterações em rascunho guardam os dados antes e depois. A devolução exige nova preparação e simulação. A identidade do revisor precisa ser independente de quem atuou na análise. O responsável pelo registro de ativação é independente da análise e da revisão e informa uma referência da evidência de ativação.

O estado **Ativação registrada** indica que a operação foi documentada. O módulo não muda parâmetros, não aciona integrações, não agenda vigências e não certifica conformidade. As evidências são referências fornecidas pelas pessoas responsáveis, como números de revisão ou endereços de repositórios aprovados.

`createRegulatoryChange` e `actOnRegulatoryChange` devem receber um cliente PostgreSQL vinculado a uma transação. A consulta detalhada devolve a trilha. A lista devolve as últimas 100 mudanças da filial. A migração `024-regulatory-changes.sql` depende de empresas e filiais.

`GET /api/regulatory/changes` aceita o filtro opcional `status` com os valores `DRAFT`, `PREPARED`, `SIMULATED`, `IN_REVIEW`, `APPROVED` e `ACTIVATION_RECORDED`. O filtro é aplicado antes do limite de 100 registros e mantém as permissões da consulta por empresa e filial.

`GET /api/regulatory/changes/export` baixa o registro em JSON versionado com o filtro aplicado, as mudanças mais recentes e o indicador `truncated` quando o recorte ultrapassa 100 registros. O painel usa a situação da última consulta concluída, com as mesmas permissões e o mesmo escopo da filial.

A consulta e a exportação aceitam também o código exato de `jurisdiction` e um intervalo inclusivo da data de vigência (`effectiveFrom` e `effectiveTo`, em `AAAA-MM-DD`). O dossiê individual em `GET /api/regulatory/changes/:id/export` inclui a mudança vigente e o histórico com autoria, justificativas, referências de evidências e revisões registradas.

Use `decidedFrom` ou `decidedTo` (`AAAA-MM-DD`) para filtrar pela data UTC do último parecer registrado, seja aprovação ou solicitação de ajustes. Os limites são inclusivos e podem ser combinados com jurisdição, etapa, vigência e referência da evidência. Ao informar uma data de parecer, a consulta inclui apenas mudanças com parecer no intervalo. O JSON preserva o recorte da consulta, incluindo as datas informadas.

O filtro `evidenceReference` localiza trechos literais de referências registradas em qualquer ciclo, sem distinção entre maiúsculas e minúsculas. Use `limit` de 1 a 100 e avance com `nextCursor` como `cursor`. A página e o JSON mostram `filteredCount` para todo o recorte, com ordenação decrescente por atualização e UUID. Como a página consulta o estado vigente, atualizações concorrentes podem mudar a posição dos registros.

Use `title` para buscar um trecho literal do título vigente, sem distinção de maiúsculas e minúsculas. A busca combina com os demais filtros e afeta a contagem, o resumo e a paginação no painel e no JSON.

O painel usa `summary=1` para exibir a distribuição de mudanças por jurisdição e etapa. Tanto a consulta quanto o JSON retornam `summary.total` e `summary.groups` com contagens em texto decimal, calculadas depois dos filtros e antes da paginação.

Use `reviewOutcome=APPROVED|CHANGES_REQUESTED|NO_DECISION` para filtrar pelo último parecer. O resultado do parecer acompanha a etapa atual em um campo separado. Uma mudança devolvida pode estar novamente em preparação, simulação ou revisão. `reviewOutcome=ALL` inclui o resultado e o horário do último parecer sem recortar a lista. O painel e o JSON aplicam todos os filtros antes dos totais e da paginação.

Em **Conferir ciclos de revisão**, o painel consulta `GET /api/regulatory/changes/:id/review-comparison` e separa as evidências do ciclo vigente das evidências do último ciclo devolvido. O quadro mostra a devolução, os campos cujo valor atual difere do registro devolvido e as etapas registradas, com autoria, data e evidência. Cada solicitação de ajustes inicia um novo ciclo, inclusive quando os campos do registro permanecem iguais. Use `?download=1` para baixar o mesmo relatório em JSON versionado no escopo da filial.

Com `includeTiming=1`, a comparação e o JSON incluem os minutos completos entre abertura e preparação, preparação e simulação, simulação e envio, envio e decisão e aprovação e ativação registrada. A decisão corresponde à devolução ou à aprovação do ciclo. O tempo fica nulo enquanto um dos eventos do intervalo estiver ausente, ou se as datas estiverem fora de ordem. O painel consulta e exporta o relatório com essa opção.

## Acompanhamento de vigências

O histórico da mudança e o dossiê JSON mostram a data local em que a ativação foi registrada, o fuso usado na consulta e a diferença em dias corridos em relação à vigência. Em `activationTiming`, valores negativos representam registros anteriores à vigência, zero indica o mesmo dia e valores positivos representam registros posteriores. O campo fica nulo até o registro da ativação.

O histórico individual, o dossiê JSON e a comparação de ciclos aceitam `asOf=AAAA-MM-DD`. O recorte usa os registros até o fim do dia UTC e reconstitui a situação, os campos do cadastro e as evidências disponíveis nessa data. O painel permite consultar o histórico e os ciclos com o mesmo corte e baixar os respectivos JSONs. Mudanças criadas depois da data de corte ficam fora da consulta.

Use `actions=1` no histórico individual ou no dossiê para obter a disponibilidade de cada ação e o primeiro bloqueio de perfil, etapa ou segregação. O painel oferece as ações permitidas dentro do histórico atual. No corte UTC, as ações ficam bloqueadas para leitura histórica.

`listRegulatoryDeadlines` lista mudanças abertas na filial até um horizonte inclusivo de 1 a 180 dias. A data de referência usa o fuso da filial ou da política da empresa. A lista inclui as vigências vencidas e ordena pela data mais antiga, com desempate pelo UUID. As referências de preparação e simulação são do ciclo atual. Solicitação de ajuste ou revisão do rascunho reinicia esse recorte. A classificação usa a data de vigência já registrada e o estado interno do fluxo.

`GET /api/regulatory/changes/deadlines` aceita `jurisdiction` para filtrar um código de país ou subdivisão, como `BR` ou `BR-SP`. A consulta normaliza espaços externos e maiúsculas, compara o código completo e aplica o filtro antes do limite de 100 mudanças. O painel sugere os códigos do registro da filial e aceita outros códigos válidos.

`GET /api/regulatory/changes/deadlines/export` oferece a página da fila em JSON versionado com as evidências do ciclo vigente, os filtros aplicados e o cursor usado. O link usa o recorte da última consulta no painel. O download consulta a situação vigente com as mesmas permissões, ordenação e limite.

A fila combina jurisdição e horizonte com a etapa do processo (`status` de `DRAFT` a `APPROVED`) e a situação do prazo (`deadlineStatus` com `OVERDUE`, `DUE_TODAY` ou `UPCOMING`). A situação do prazo usa a data local da filial. Os dois filtros valem antes do limite e são preservados na exportação.

Para triar vigências vencidas, informe `overdueFrom`, `overdueTo` ou ambos. Os limites aceitam números inteiros positivos e são inclusivos. A diferença em dias corridos usa a data local da filial. O recorte exclui vigências de hoje e futuras e é aplicado antes dos totais e da paginação. O JSON preserva os limites numéricos consultados.

A fila também aceita `title` como trecho literal do título, sem distinção de maiúsculas e minúsculas, e `effectiveFrom` e `effectiveTo` como datas inclusivas de vigência. Os filtros podem ser combinados com jurisdição, etapa e atraso. O painel e o JSON mantêm os totais do recorte inteiro e o horizonte da filial.

Use `evidenceStatus=PREPARATION_MISSING|SIMULATION_MISSING|COMPLETE` para selecionar a primeira pendência de evidência do ciclo atual ou as mudanças com preparação e simulação registradas. A fila considera somente registros posteriores ao último retorno ao rascunho. O filtro se aplica antes dos totais e da paginação e é preservado na exportação.

A lista e a exportação aceitam `limit` de 1 a 100, com padrão 100. Quando houver continuidade, use `nextCursor` como parâmetro `cursor` junto aos filtros da página anterior. O cursor verifica a filial, a jurisdição selecionada e a data de vigência. A navegação pode prosseguir quando a última mudança da página avança de etapa. A resposta inclui o total e a distribuição por etapa e prazo em `summary`, calculados antes da paginação e representados como textos decimais exatos. O painel permite avançar e voltar à primeira página com os filtros aplicados. O atalho **Aguardando revisão** seleciona `IN_REVIEW` para o perfil revisor.
