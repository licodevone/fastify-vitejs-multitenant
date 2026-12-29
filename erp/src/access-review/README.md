# Revisão de acessos do ambiente de demonstração

Cada revisão preserva a identificação, o papel e, quando aplicável, a alçada da concessão tal como constavam no catálogo de personas da filial no momento da abertura. A justificativa de abertura e a decisão têm autores, datas e armazenamento protegido contra edição. Cada concessão pode ter uma revisão pendente por vez.

O perfil solicitante abre a revisão. Os perfis revisores podem recomendar manter, retirar ou investigar a concessão. O titular e o solicitante ficam impedidos de tomar a decisão, mesmo quando possuem um perfil de revisão. Uma nova revisão exige outra referência. A lista mostra até 100 revisões, priorizando as pendentes.

`GET /api/access-review/reviews` aceita filtros combináveis por situação (`status=PENDING|REVIEWED`), parecer (`decision=retain|remove|investigate`), UUID completo da revisão (`id`) e intervalo inclusivo de abertura em UTC (`openedFrom` e `openedTo`, em `AAAA-MM-DD`). A consulta aplica os filtros antes do limite de 100 registros e preserva as permissões e o escopo da filial. O painel oferece os mesmos filtros e inicia com todas as situações.

`decidedFrom` e `decidedTo` limitam a consulta à data do parecer em UTC, com extremos inclusivos e opcionais. Revisões pendentes ficam fora desse recorte. O painel e o JSON aplicam a janela às linhas e à contagem antes da paginação.

Use `asOf=AAAA-MM-DD` para reconstituir o registro ao fim desse dia em UTC. A lista e o JSON aplicam os filtros e os totais às aberturas, pareceres, evidências de retirada e conferências disponíveis no corte. O painel histórico preserva o mesmo corte na consulta, nos dossiês e nas comparações exportadas.

`GET /api/access-review/reviews/export` baixa um resumo JSON versionado da última consulta do painel. O arquivo inclui o filtro, o indicador de truncamento e apenas identificador da revisão, situação, decisão e datas de abertura e decisão. O resumo omite identificação de pessoas, dados da concessão e campos de texto livre.

Lista e exportação aceitam `limit` (1–100) e `cursor` (UUID de revisão da filial). Ao paginar, o painel usa a data de abertura e o UUID para manter a posição mesmo quando uma revisão recebe parecer. O total textual abrange o recorte inteiro, e `nextCursor` aponta a próxima página. As chamadas sem parâmetros de paginação mantêm a ordenação inicial que prioriza pendências.

Cada revisão tem um dossiê JSON em `GET /api/access-review/reviews/:id/export`. O relatório informa a empresa, a filial e a revisão registrada, com versão do formato, concessão preservada, autoria, datas e parecer quando disponível. A consulta usa as permissões da lista e lê apenas a revisão da filial ativa.

O painel compara o papel e a alçada preservados na revisão com o catálogo atual da filial. `GET /api/access-review/reviews/:id/comparison` retorna `MATCHED`, `CHANGED` ou `UNAVAILABLE` e identifica os campos alterados quando a concessão está disponível. O caminho `/comparison/export` baixa a mesma consulta em JSON, respeitando o acesso à revisão e o escopo da filial.

Na consulta e no JSON, `includePrevious=1` acrescenta o parecer desta revisão e o último parecer da mesma concessão já registrado quando a revisão foi aberta. O parecer anterior contém somente o identificador da revisão, a decisão e a data da decisão. A consulta histórica exclui pareceres registrados após a abertura.

Na comparação, `asOf=AAAA-MM-DD` também reconstitui a situação e o parecer desta revisão ao fim do dia em UTC. A consulta e o download incluem `asOf` e `catalogBasis: CURRENT`, pois a concessão de referência da comparação vem do catálogo vigente da filial.

`GET /api/access-review/coverage` consulta todas as concessões do catálogo atual da filial. Para cada perfil, apresenta a última decisão registrada, as diferenças de papel ou alçada em relação à concessão atual e a revisão pendente quando existir. As contagens distinguem concessões sem decisão, concessões correspondentes à última decisão e concessões modificadas. As pendências são contadas separadamente e podem coexistir com uma decisão anterior. O painel oferece o download em JSON por `?download=1`. A consulta usa as mesmas permissões do catálogo e preserva o escopo da filial.

`GET /api/access-review/coverage/follow-up` destaca concessões vigentes com recomendação de retirada ou investigação, alteração desde a última decisão, ausência de decisão, idade mínima atingida ou revisão pendente. `minimumAge` aceita de 0 a 3650 dias completos desde a decisão, com padrão de 90. O filtro opcional `reason` recorta as linhas e conserva as contagens da filial. Uma concessão pode aparecer em vários motivos. O painel inclui links para os dossiês e baixa o mesmo recorte com `download=1`.

Use `removalByRole=1` para agrupar retiradas recomendadas pelo papel da concessão. O detalhamento mostra pendências, evidências registradas, conferências e os indicadores de prazo quando solicitados. Os totais respeitam os filtros de concessão e a data de corte, antes do filtro de situação da evidência e da paginação. Sem filtro de situação, o detalhamento consulta todas as retiradas recomendadas.

`minimumPendingAge` aceita de 0 a 3650 dias completos desde a abertura da revisão pendente. O filtro se combina com `reason` e mantém as contagens gerais da filial. A fila e o JSON incluem a data de abertura (`pendingOpenedAt`) e os dias completos em revisão (`pendingAgeDays`), que são nulos quando a concessão está sem revisão pendente.

Use `limit` de 1 a 100 para paginar o acompanhamento e informe `nextCursor` como `cursor` com os mesmos filtros. O cursor identifica uma concessão do recorte vigente. O painel e o JSON mantêm as contagens integrais e mostram até 50 concessões por página no painel.

`grantRole` seleciona o papel vigente da concessão. `latestDecision` seleciona `retain`, `remove`, `investigate` ou `NONE` para concessões sem decisão. Os filtros se combinam com motivo e idade, e o campo `summary.matching` conta as concessões do recorte. As contagens gerais da filial permanecem disponíveis no painel e no JSON.

`changedField=role|approvalLimitMinor` localiza concessões cujo papel ou alçada vigente difere do registro do último parecer. O filtro se combina com os demais e se aplica antes do cursor. Quando informado, `summary.byChangedField` apresenta a contagem integral da filial para cada campo. Uma concessão pode contar nos dois campos. O painel identifica quais campos mudaram em cada concessão exibida.

Após uma recomendação de retirada, o perfil solicitante pode registrar a referência da evidência externa pelo painel ou por `POST /api/access-review/reviews/:id/removal-evidence` com o campo `reference`. O titular da concessão e o autor do parecer ficam impedidos de registrar a evidência. A revisão aceita um único registro imutável com autoria e data, vinculado à filial. A lista mostra a data do registro, e o dossiê individual inclui a referência e a autoria. A exportação resumida preserva os campos originais.

O registro documenta a declaração do operador referente à retirada externa. O catálogo de permissões, as sessões e o acesso efetivo são administrados pelo mecanismo existente de demonstração. Provisionamento, revogação efetiva, SSO e verificação com identidades corporativas são entregas posteriores.

Use `evidenceAction=1` na lista ou no dossiê para consultar se o perfil autenticado pode registrar a evidência de retirada. O diagnóstico considera o perfil, a separação entre titular, autor do parecer e operador, o registro prévio da evidência e a data de corte. O painel usa esse diagnóstico para oferecer a ação. A exportação resumida conserva os campos originais.

Os perfis de revisão podem documentar a conferência independente pelo painel ou por `POST /api/access-review/reviews/:id/removal-evidence/verification` com o campo `note`. A conferência exige evidência registrada e uma identidade diferente do titular, do autor do parecer e do operador que registrou a referência. A trilha preserva uma conferência imutável com data, autoria e nota no dossiê, e expõe somente a data nos relatórios resumidos que filtram evidência. O fluxo documenta a conferência humana da evidência fornecida.

`removalEvidence=ALL|PENDING|RECORDED` limita a fila e o JSON às recomendações de retirada, com opção de selecionar evidência ausente ou registrada. A consulta conta ambas as situações em `removalSummary` antes desse recorte e da paginação, respeitando os demais filtros. O JSON filtrado contém a data da evidência quando disponível. Referência e autoria ficam no dossiê individual.

O mesmo filtro aceita `AWAITING_VERIFICATION` para evidência registrada ainda sem conferência e `VERIFIED` para evidência conferida. `RECORDED` abrange toda evidência registrada.

Use `verificationAction=1` na lista ou no dossiê individual para consultar a disponibilidade da conferência de retirada e seu primeiro bloqueio para o perfil autenticado. A lista usa os dados de autoria necessários para avaliar a segregação e devolve somente o diagnóstico da ação. Com `asOf`, a conferência fica bloqueada na visão histórica. O JSON resumido continua restrito ao registro da página.

No acompanhamento das concessões vigentes, `latestRemovalEvidence=ALL|PENDING|RECORDED|OVERDUE` considera a evidência somente do último parecer concluído de retirada da concessão. Para consultar atrasos, informe também `removalDeadlineDays` de zero a 3650. Uma pendência fica em atraso ao atingir o prazo em dias completos desde o parecer. A data do registro encerra a contagem da evidência entregue. `summary.removalSummary` totaliza pendências, registros e atrasos no recorte dos outros filtros antes da paginação. O JSON da fila inclui situação, data e tempo decorrido. A referência e a autoria permanecem no dossiê da revisão.

Use `latestRemovalEvidence=AWAITING_VERIFICATION` para localizar evidências aguardando conferência ou `VERIFIED` para localizar evidências conferidas. Ambas as situações também integram o total `recorded`. O resumo inclui suas contagens antes da paginação e do filtro da situação da evidência. O acompanhamento e o JSON trazem a situação e a data da conferência quando há evidência registrada. O dossiê da revisão contém a nota e a autoria.

Informe `verificationDeadlineDays` de zero a 3650 para acompanhar o tempo de conferência, em dias completos a partir do registro da evidência. Nas evidências conferidas, a contagem termina na data da conferência. O filtro `latestRemovalEvidence=VERIFICATION_OVERDUE` exige esse prazo e lista apenas evidências ainda pendentes que já o atingiram. O total `verificationOverdue` considera o recorte dos demais filtros antes da paginação. O prazo de apresentação da evidência continua sendo contado desde o parecer.

Com `removalDeadlineDays` e `removalTimeliness=1`, o acompanhamento classifica as evidências já registradas como entregues no prazo ou fora do prazo. A entrega é classificada fora do prazo quando o número de dias completos entre o parecer e o registro atinge o limite informado. Use `latestRemovalEvidence=RECORDED_ON_TIME|RECORDED_LATE` para selecionar um dos grupos. O resumo conta as duas situações antes desse filtro e da paginação. A data de corte `asOf` considera somente registros de evidência até o fim do dia indicado em UTC.

Com o mesmo prazo, `latestRemovalEvidence=VERIFIED_ON_TIME` seleciona as conferências concluídas antes de atingir o limite e `VERIFIED_LATE` seleciona as concluídas ao atingir o limite ou depois. O campo `verificationTimeliness` informa essa classificação na linha, e `verifiedOnTime` e `verifiedLate` contabilizam as conferências no resumo antes do filtro de situação e da paginação. A classificação é recalculada pelo prazo da consulta, mantendo as datas originais do dossiê.

Use `asOf=AAAA-MM-DD` no acompanhamento para reproduzir o estado da trilha ao fim daquele dia em UTC. O último parecer, a revisão pendente, o registro da evidência e a conferência são apurados até o corte. A duração dos prazos em aberto usa a mesma data. O painel, a paginação e o JSON de exportação preservam esse filtro. Os perfis, os papéis e as alçadas são lidos do cadastro atual. O dossiê individual usa a mesma data de corte e mantém a concessão registrada na abertura.

Em **Comparar revisões entre datas de corte**, selecione duas datas em ordem crescente. A rota `GET /api/access-review/coverage/comparison` recebe `from` e `to` em AAAA-MM-DD e compara a situação ao fim de cada dia em UTC, dentro da mesma consulta consistente. A comparação usa as concessões do cadastro atual da filial e inclui somente as que tiveram mudança no último parecer, na revisão pendente, no registro da evidência ou na conferência entre os dois estados. As contagens por etapa podem incluir a mesma concessão em mais de uma etapa. Use `download=1` para exportar o relatório com os dois estados e a lista de transições.

Use `personaId` para selecionar um perfil da filial pelo identificador exato ou `stage=decision|pending|evidence|verification` para localizar transições de uma etapa. Os totais gerais e por etapa são calculados no recorte do perfil, antes do filtro de etapa. `summary.matching` indica quantas concessões correspondem à etapa escolhida. O JSON preserva todas as etapas alteradas de cada concessão selecionada.

No histórico de revisões, use `verifiedFrom` e `verifiedTo` para selecionar retiradas cuja evidência foi conferida no intervalo inclusivo em UTC. Cada limite é opcional. Com `asOf`, somente conferências disponíveis até o fim da data de corte entram na consulta. O painel e a exportação usam o mesmo recorte antes da paginação. A nota e a autoria da conferência ficam no dossiê individual.

Use `evidenceRecordedFrom` e `evidenceRecordedTo` para selecionar retiradas pela data de entrega da evidência, com limites opcionais e inclusivos em UTC. O recorte se combina com a data do parecer, a data da conferência e o corte histórico, inclusive quando a evidência ainda aguarda conferência. Os totais e a exportação aplicam o intervalo antes da paginação. O resumo exportado inclui datas, e o dossiê individual contém a referência e a autoria.
