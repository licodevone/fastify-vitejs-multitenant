# Ondas de implantação

O piloto registra ondas por empresa e filial. A equipe de planejamento abre a onda e aponta evidências para quatro critérios fixos. A data planejada é opcional e serve para coordenação. O status avança por decisões explícitas.

A consulta `GET /api/rollout/waves` aceita `status` opcional com `DRAFT`, `APPROVED`, `IN_PROGRESS`, `PAUSED` ou `CONCLUDED`. O filtro é aplicado antes do limite de 100 ondas da filial. Omitir o filtro exibe todas as situações, em ordem decrescente de atualização.

O painel baixa o recorte consultado por `GET /api/rollout/waves/export`. O JSON versionado inclui a situação aplicada, as ondas com seus checklists e `truncated` quando o recorte contém mais de 100 ondas. O download usa as mesmas permissões e o mesmo escopo de empresa e filial da consulta.

| Critério | Evidência sugerida |
| --- | --- |
| Treinamento | Registro da capacitação da equipe e responsáveis pelos processos |
| Migração | Execução ensaiada, lote e relatório de resultado |
| Conciliação | Conferência dos totais e divergências entre origem e destino |
| Retorno | Versão do plano de retorno e resultado do ensaio |

A gerência de aprovação precisa ter identidade distinta de quem criou a onda ou alterou seu checklist. Ela aprova, inicia, pausa, retoma e conclui a onda. Aprovação, início, retomada e conclusão exigem os quatro critérios com evidência preenchida. Durante a pausa, a equipe de planejamento pode substituir ou remover referências. A trilha preserva as referências anteriores. A retomada exige uma nova decisão após corrigir o checklist.

As referências são fornecidas pelos operadores. O registro não verifica o conteúdo dos documentos, não executa implantação e não aplica o plano de retorno. O piloto controla o procedimento interno de uma filial, enquanto dependências entre ondas e execução externa exigem coordenação própria.

`createRolloutWave` e `actOnRolloutWave` precisam de um cliente PostgreSQL vinculado a uma transação. `getRolloutWave` inclui a trilha. `listRolloutWaves` mostra as últimas 100 ondas da filial e seus checklists. A migração `029-rollout-waves.sql` depende de empresas e filiais.

## Operação paralela e autorização de virada

O planejamento registra revisões por data local da filial em uma onda em andamento ou pausada. Cada revisão identifica as evidências do legado e do ERP e compara entre 1 e 30 métricas declaradas em unidades equivalentes, como quantidade de documentos, saldo físico por SKU ou total monetário em unidades mínimas de uma única moeda. A diferença é calculada como ERP menos legado, com aritmética inteira exata. As referências e os valores constituem declarações do operador.

Uma observação pendente deve ser revisada antes de registrar outra revisão para a mesma data. Um perfil aprovador independente registra a decisão. Uma aprovação atesta a conferência dos dados apresentados. Divergências permanecem visíveis e bloqueiam a virada até uma nova revisão reconciliada. A operação conserva observações e decisões anteriores em histórico imutável.

A autorização exige onda em andamento, checklist completo e pelo menos duas datas distintas cujas últimas revisões estejam aprovadas e reconciliadas. Todas as últimas revisões do ensaio devem atender às mesmas condições. O registro preserva a justificativa e os identificadores das observações consideradas e encerra a coleta de evidência paralela dessa onda. A autorização documenta a decisão no piloto. O estado da onda segue o fluxo existente de implantação e a administração da virada permanece externa à aplicação.

`GET /api/rollout/waves/:id/parallel-run/authorization-audit` confronta as observações registradas na autorização com a última revisão de cada data disponível no instante da decisão. As revisões aprovadas até esse instante e sem divergência compõem as evidências elegíveis. O relatório distingue vínculo ausente, sem evidência elegível ou duplicado, inclui contagens integrais e exibe até 25 ocorrências. O painel da operação paralela permite consultar o relatório e baixar o mesmo conteúdo com `download=1`.

## Ensaios de implantação e retorno

Em ondas em andamento ou pausadas que já tenham a autorização interna registrada, o planejamento anexa a referência do ensaio, do backup e da restauração. A equipe informa a contagem de uma mesma população antes e depois da restauração, o prazo de recuperação e a duração medida em minutos inteiros. O sistema preserva a precisão das contagens, as referências e a justificativa.

Cada onda admite um ensaio pendente por vez. Um aprovador com identidade distinta das pessoas que criaram o ensaio e a onda pode confirmar o resultado quando as contagens coincidem e a duração fica dentro do prazo. A devolução exige justificativa e preserva o ensaio anterior. O planejamento pode registrar uma nova evidência com referência própria. A confirmação documenta as medições declaradas. A execução e a conferência dos artefatos referenciados são responsabilidades dos operadores.

`createCutoverRehearsal` e `reviewCutoverRehearsal` usam um cliente PostgreSQL vinculado a uma transação. `listCutoverRehearsals` apresenta os últimos 100 ensaios da onda. A migração `067-rollout-rehearsals.sql` depende da autorização de virada da migração `063-rollout-parallel-run.sql`.

`GET /api/rollout/waves/:id/rehearsals/export` baixa os ensaios em JSON versionado. O arquivo usa as mesmas permissões e o mesmo escopo por empresa, filial e onda da listagem. O download inclui as referências de backup e restauração, as contagens exatas em texto, os tempos em minutos, a autoria, as decisões e o indicador de truncamento.

Na tela, na consulta e no JSON, os ensaios podem ser filtrados por situação da revisão (`status=PENDING|CONFIRMED|RETURNED`), resultado da recuperação (`outcome=WITHIN_TARGET|OUTSIDE_TARGET`) e referência exata (`reference`, sem distinção de maiúsculas). Os filtros atuam antes do limite e a exportação registra o recorte aplicado.

Use `asOf=AAAA-MM-DD` para consultar os ensaios registrados até o fim da data de corte em UTC. Um parecer posterior ao corte aparece como pendente naquele recorte. O painel e a exportação conservam o corte entre as páginas. Os comandos de registro e revisão ficam disponíveis na consulta atual.

`createdFrom` e `createdTo` recortam pela data de registro em UTC. Cada limite é opcional e inclusivo. A faixa pode ser combinada com a situação do parecer e a data de corte e é aplicada antes da contagem e da paginação. O download usa os mesmos filtros da fila.

`failureCause=COUNT_MISMATCH` seleciona ensaios com contagem divergente dentro do prazo. `TIME_EXCEEDED` seleciona contagens iguais com prazo excedido. `BOTH` exige os dois desvios. A seleção preserva o escopo e ocorre antes da paginação. Quando há filtro por causa ou `diagnosis=1`, cada ensaio inclui `diagnosis.failureCause` (nulo quando a meta foi atingida), `countDelta` (restaurado menos referência, em texto decimal exato) e `minutesDelta` (duração menos prazo).

Use `reviewActions=1` para incluir a disponibilidade de confirmação e devolução por ensaio. Painel e JSON mostram o bloqueio específico do perfil autenticado conforme o estado da onda, a autoria, a revisão anterior ou a meta de recuperação. Na consulta histórica, as ações são somente para leitura. O comando revalida os critérios ao registrar o parecer.

Envie `limit` de 1 a 100 para obter `filteredCount`, a contagem de todo o recorte. Quando `nextCursor` estiver preenchido, envie esse UUID em `cursor` com os mesmos filtros para avançar pela ordem decrescente de criação e UUID. O painel mantém a contagem do recorte e os filtros no JSON da página selecionada.

`GET /api/rollout/waves/:id/rehearsals/:rehearsalId/comparison` compara um ensaio com o registro imediatamente anterior na mesma autorização, por data de criação e identificador. Mostra os resultados e decisões dos dois ensaios, as referências de backup e restauração que mudaram e a variação exata, em texto, das contagens e dos tempos. `previous` e `variation` são nulos para o primeiro ensaio. As diferenças comparam as medições declaradas em cada registro. O painel oferece a consulta por ensaio e o mesmo arquivo JSON com `download=1`.

Na consulta histórica, a comparação e o download conservam `asOf=AAAA-MM-DD` e incluem somente ensaios e pareceres disponíveis até o fim do dia UTC. Uma consulta direta a um ensaio registrado depois do corte retorna 404.

## Janela de corte e registro de comunicação

Após a autorização interna, o planejamento registra início, término, público e referência da comunicação feita à operação. As datas aceitam ISO 8601 com fuso explícito e são armazenadas como instantes. A comunicação deve ocorrer até o início da janela e até o momento do registro. A aplicação documenta a comunicação declarada pelo operador. A equipe realiza a comunicação por seus canais operacionais.

Um aprovador independente do autor da janela e da onda pode confirmar ou devolver a versão. A confirmação mais recente define a versão vigente, inclusive enquanto outra revisão aguarda decisão. A devolução preserva o histórico e permite que o planejamento apresente nova versão. A criação e a revisão acontecem em ondas em execução ou pausadas com corte autorizado. Ondas concluídas preservam a leitura.

`createCutoverWindow` e `reviewCutoverWindow` usam um cliente PostgreSQL vinculado a uma transação. `listCutoverWindows` apresenta as últimas 100 versões e a referência da versão vigente. A migração `069-rollout-cutover-windows.sql` depende da autorização de virada da migração `063-rollout-parallel-run.sql`.

`GET /api/rollout/waves/:id/cutover-windows/export` baixa o registro de janelas comunicadas em JSON versionado com a referência da onda, o público, os instantes informados e os pareceres. O arquivo mantém a janela vigente, o indicador de truncamento e as permissões da consulta por empresa e filial.

A consulta e o JSON aceitam filtros por situação (`status=PENDING|CONFIRMED|RETURNED`), trecho literal da referência do comunicado (`reference`) e datas da janela em UTC (`from` e `to`, em `AAAA-MM-DD`). A data inicial e a final são inclusivas no calendário. Uma janela entra no recorte quando ocupa parte do intervalo. `effectiveWindowId` sempre aponta para a janela vigente da onda, inclusive quando ela está fora do recorte.

Use `reviewAction=1` na consulta ou no download para incluir `reviewAction.allowed` e `reviewAction.blocker` por janela. O diagnóstico aplica o perfil, o estado da onda, a independência em relação aos autores da onda e da janela e a existência de parecer. O painel usa esse diagnóstico para oferecer confirmação ou devolução. O comando revalida as condições dentro da transação.

Envie `limit` de 1 a 100 para consultar uma página e receber `filteredCount`, o total do recorte antes do cursor. Quando `nextBeforeRevision` tiver valor, envie esse valor em `beforeRevision` com os mesmos filtros para avançar para as revisões anteriores. O painel permite voltar à primeira página e baixar em JSON a página consultada com seus filtros e o total do recorte.

## Suporte após o corte

Após a autorização de corte, o planejamento pode abrir ocorrências na mesma empresa e filial da onda, inclusive depois de concluída. Cada referência é única na onda e identifica uma rejeição documental, uma divergência de conciliação, um problema de desempenho ou outra pendência operacional. O planejamento registra o início da tratativa e a resolução com justificativa e referência da evidência.

Um aprovador distinto de quem abriu e resolveu a ocorrência pode encerrá-la ou devolvê-la à tratativa. O histórico preserva todas as transições, evidências, identidades e datas. A abertura da ocorrência preserva o estado da onda, e a referência pode apontar para o chamado mantido pela equipe responsável.

`createRolloutSupportIssue` e `actOnRolloutSupportIssue` usam um cliente PostgreSQL vinculado a uma transação. `listRolloutSupport` apresenta as 100 ocorrências mais recentes. A migração `072-rollout-support.sql` depende da autorização de corte da migração `063-rollout-parallel-run.sql`.

`GET /api/rollout/waves/:id/support/export` baixa em JSON versionado as ocorrências pós-corte da onda, com situação, histórico de tratativas, responsáveis, justificativas e referências às evidências. O arquivo respeita os perfis de planejamento e aprovação, o escopo da filial e o limite da consulta do painel. O campo `truncated` indica se há ocorrências adicionais.

A fila permite avançar com `cursor` igual ao `nextCursor` devolvido pela página anterior e `limit` de 1 a 100. A ordem usa o instante do registro e o UUID para desempate. Cada página mantém a contagem total e por situação da onda no recorte filtrado. O painel exporta a página exibida com os mesmos filtros e cursor.

A fila de suporte e o JSON aceitam filtros combináveis por situação vigente (`status`), categoria (`category`), gravidade (`severity`) e trecho literal da referência (`reference`). Os filtros se aplicam antes do limite e a situação vem da transição mais recente de cada ocorrência. A proposta de interrupção ou retomada continua sujeita à conferência da onda inteira.

`minimumReopens` filtra pelo número mínimo de reaberturas registradas no histórico da ocorrência. O valor zero inclui todas as ocorrências dos demais filtros e ativa a contagem. Com esse filtro, cada linha mostra `reopenCount`, e `counts.reopenedIssues` indica quantas ocorrências do recorte completo já foram reabertas pelo menos uma vez. O painel e o JSON mantêm essas contagens na navegação.

`openedFrom` e `openedTo` filtram as ocorrências pela data de abertura em UTC, com limites inclusivos no formato `AAAA-MM-DD`. É possível informar apenas um dos limites. O intervalo se combina com os demais filtros e é aplicado antes dos totais e da paginação. A exportação JSON preserva as datas consultadas.

`activityFrom` e `activityTo` selecionam pela data da última transição em UTC, com limites inclusivos. Uma ocorrência sem transições usa a própria data de abertura. Com o filtro, cada linha inclui `lastActivityAt`. O painel e o JSON mantêm o intervalo na paginação e as contagens abrangem todo o recorte.

`idleHours=1` mostra as horas completas sem atividade desde a última transição, ou desde a abertura quando ainda não houve transição. O campo `idleHours` é texto decimal para ocorrências por encerrar e fica nulo para as encerradas. `minimumIdleHours` e `maximumIdleHours` delimitam uma faixa inclusiva de 0 a 87600 horas completas. Cada limite é opcional e seleciona apenas ocorrências por encerrar, antes da contagem e da paginação. Com `asOf`, a duração é medida até o fim do dia de corte em UTC. A fila e o JSON preservam os limites informados.

`stageTiming=1` inclui `stageMinutes` no painel e no JSON. O relatório acumula os minutos completos aguardando atendimento (`open`), em atendimento (`inProgress`) e aguardando validação (`resolved`), incluindo os ciclos reabertos. Os tempos de ocorrências abertas são calculados na consulta, e os das encerradas param no encerramento. Use `pendingRole=rollout_planner` para as ocorrências abertas ou em atendimento e `pendingRole=rollout_approver` para as resolvidas que aguardam validação. O filtro é aplicado antes dos totais e da página, e o campo `pendingRole` fica nulo para ocorrências encerradas.

`GET /api/rollout/waves/:id/support/trend` apresenta a evolução diária de aberturas, reaberturas, resoluções, encerramentos e pendências ao fim do dia, incluindo dias sem movimentação. Informe `from` e `to` para um período inclusivo de até 90 dias UTC. `category` e `severity` filtram a série e o total pendente no início do período. A ocorrência resolvida segue pendente até o encerramento. O painel permite exportar a mesma série com `download=1`.

Com `stageBreakdown=1`, a série também mostra `stagesAtStart` antes do primeiro dia e `stagesAtEnd` ao fim de cada dia, com contagens de ocorrências em aberto, em atendimento e aguardando validação. Os totais usam as transições registradas, incluindo reaberturas e atividades anteriores ao período. O painel e sua exportação incluem esse detalhamento.

Na série diária, `completionTiming=1` mede o tempo da abertura ao encerramento no dia UTC em que cada ocorrência foi encerrada, inclusive quando ela já estava aberta antes do intervalo ou foi reaberta. O painel e o JSON exibem a quantidade medida, a quantidade com cronologia inválida, o mínimo, a média e o máximo em minutos inteiros. Com `targetHours` de 1 a 87600 horas, acrescentam a quantidade que excedeu a meta. A comparação com a meta usa a duração exata.

Com `triageSummary=1`, a fila e a exportação resumem as pendências filtradas por gravidade, etapa e perfil da próxima ação. Cada grupo inclui a quantidade de ocorrências, o maior tempo em horas completas sem atividade e a referência, o ID e o horário da ocorrência há mais tempo sem atualização. A referência é escolhida pela hora da última transição ou abertura, com desempate pela abertura e pelo ID. O resumo usa o recorte completo antes do cursor e do limite.

Use `asOf=AAAA-MM-DD` na fila de ocorrências da onda e em seu download para consultar aberturas e transições registradas até o fim do dia em UTC. Os filtros de situação, reabertura e última atividade usam somente os eventos desse recorte. A triagem, a meta e os tempos de espera usam o último instante da data escolhida. O painel preserva o corte ao paginar e baixar o JSON e concentra os comandos de atendimento na visão atual.

## Interrupção e retomada acompanhadas

Em ondas com corte autorizado, o planejamento propõe interromper a operação vinculando a decisão a uma ocorrência de gravidade alta ou crítica ainda pendente de encerramento. Para propor retomada, o planejamento referencia a ocorrência da última interrupção confirmada e informa a evidência da correção. Todas as ocorrências graves da onda devem estar encerradas para confirmar a retomada.

Cada onda admite uma proposta pendente por vez. Um aprovador independente confirma ou devolve a proposta. A confirmação usa a mesma trava de banco que protege as alterações de suporte para conferir novamente as ocorrências antes de registrar a decisão. O histórico preserva a proposta, as evidências, os responsáveis e o parecer. A última confirmação representa a decisão interna registrada para acompanhamento da operação.

`createRolloutException` e `reviewRolloutException` exigem cliente PostgreSQL transacional. `listRolloutExceptions` retorna até 100 registros por onda e a última confirmação, inclusive quando estiver fora da página. A migração `092-rollout-exceptions.sql` depende da migração de suporte `072-rollout-support.sql`.

`GET /api/rollout/waves/:id/exceptions/export` baixa o JSON versionado das decisões de exceção da onda. O arquivo inclui a decisão vigente, o histórico de propostas e pareceres e a indicação de truncamento. A exportação aplica as permissões e o escopo por empresa e filial da consulta e usa o mesmo instantâneo para o histórico e a decisão vigente.

O painel, a consulta e o JSON aceitam filtros por decisão (`decision=INTERRUPT|CONTINUE`), situação da revisão (`status=PENDING|CONFIRMED|RETURNED`) e UUID da ocorrência (`issueId`). A decisão vigente é calculada sobre toda a onda. O dossiê individual em `GET /api/rollout/waves/:id/exceptions/:exceptionId/export` reúne a proposta, o parecer, a situação atual da ocorrência vinculada e o identificador da decisão vigente.

Os filtros `reviewedFrom` e `reviewedTo` recortam a data de parecer em UTC, com limites inclusivos no formato `AAAA-MM-DD`. Qualquer limite exclui propostas sem parecer. O recorte é aplicado antes da contagem e da paginação e preservado na exportação JSON.

Use `asOf` para consultar as propostas, os pareceres e a decisão vigente ao fim da data indicada em UTC. O dossiê individual também aplica o corte à situação da ocorrência vinculada. O painel usa a mesma data na paginação e nos downloads e oferece os comandos de proposta e revisão na consulta atual.

No painel e no JSON, a lista percorre as decisões em ordem decrescente de revisão. Com `limit` de 1 a 100, a consulta retorna `filteredCount` como texto e `nextCursor` quando houver outra página. Envie essa revisão como `cursor` com os mesmos filtros. A decisão vigente e o total filtrado consideram registros fora da página.

## Dossiê interno de evidências

`getCutoverEvidenceBundle` reúne a onda e seu checklist, as comparações da operação paralela, a autorização de corte, os ensaios, as versões da janela e da comunicação, as ocorrências e as propostas de interrupção e retomada. A consulta e a exportação JSON usam o mesmo contrato, com `schemaVersion` e escopo da filial. O chamador executa a leitura em uma transação com instantâneo consistente.

As lacunas incluem referências ausentes no checklist, autorização ainda ausente, falta de confirmação de ensaio ou janela, ocorrências graves pendentes e decisão vigente de interrupção. O dossiê preserva as flags de truncamento das listagens. O total de ocorrências pendentes e a existência de um ensaio confirmado cobrem toda a onda, mesmo quando o histórico exibido é parcial. A autorização registrada permanece disponível na seção de operação paralela, e a janela vigente é identificada mesmo quando seu registro fica fora da página. A conferência se aplica às evidências registradas no ERP e preserva as decisões dos fluxos originais.

Em ondas com corte autorizado, o aprovador só pode concluir o acompanhamento quando houver ensaio e janela confirmados, todas as ocorrências graves estiverem encerradas e a decisão vigente não indicar interrupção. A conclusão revalida as pendências do dossiê na transação que protege a onda. Um bloqueio preserva o estado e a trilha anteriores. Em ondas sem autorização, a conclusão segue os critérios do checklist.

## Conferência do retrato

`GET /api/rollout/waves/:id/evidence-attestations` lista as conferências da onda. O planejador envia o dossiê com justificativa por `POST` na mesma rota. Cada envio conserva o retrato JSON das evidências, as lacunas e os indicadores de paginação em uma leitura consistente. Uma onda pode ter apenas uma conferência pendente. O detalhe em `/:attestationId` mostra a cópia original.

O histórico aceita `status` (`PENDING`, `CONFIRMED` ou `RETURNED`), `limit` (1 a 50) e `cursor` (UUID da última conferência da página anterior). A fila ordena por data da captura e UUID, mantém o cursor na mesma onda e informa a pendência e a última confirmação sobre todo o histórico. A rota `/export` baixa a página de metadados com os mesmos filtros. O retrato completo continua no dossiê individual.

`reviewedFrom` e `reviewedTo` selecionam os pareceres pela data em UTC, com limites inclusivos e opcionais no formato `AAAA-MM-DD`. O recorte contém conferências com decisão, e `filteredCount` informa o total antes da paginação. O painel e a exportação acompanham o mesmo recorte, com `hasPending` e `latestConfirmedId` calculados sobre toda a onda.

O revisor independente registra confirmação ou devolução em `POST .../:attestationId/review`, mesmo quando o retrato inclui lacunas. A decisão registra a conferência da cópia e conserva o retrato e seu histórico. A situação da onda, a autorização e a execução do corte seguem seus fluxos próprios.

`GET .../:attestationId/comparison` compara o retrato preservado com a versão atual em uma leitura consistente. A consulta apresenta as seções alteradas e as lacunas novas e resolvidas. `OUTDATED` indica diferença observada. `CURRENT` indica igualdade entre históricos completos. `INDETERMINATE` indica igualdade nas páginas consultadas com histórico parcial em pelo menos uma seção. A interface abre a comparação da conferência confirmada mais recente ao consultar a lista.

`GET .../:attestationId/comparison/export` disponibiliza a mesma comparação em JSON versionado (`schemaVersion: 1`), com os identificadores da onda e da conferência. O download refaz a consulta em uma leitura consistente e respeita o acesso à conferência original.

O painel e o JSON mostram a origem da comparação em `provenance`. O bloco inclui os responsáveis e os horários UTC da captura e da revisão do retrato. Os campos da revisão ficam nulos até a decisão. `comparisonStartedAt` identifica o início da transação de leitura consistente de cada consulta ou download.

A comparação individual inclui `sectionChanges` para checklist, observações, ensaios, janelas, ocorrências e exceções. Cada seção mostra seu total de diferenças nas páginas comparadas e até 20 itens, com identificador, referência e situação em cada retrato. `ENTERED_PAGE` e `LEFT_PAGE` indicam mudanças nas páginas quando o histórico do outro retrato está truncado. O indicador `truncated` em cada seção sinaliza quando o total comparado supera os detalhes exibidos.

Nas observações alteradas da operação paralela, cada lado da comparação indica a revisão e as referências do legado e do ERP. A lista `checks` registra a métrica, as contagens exatas e a diferença como texto decimal. O painel e o JSON mostram até 30 métricas por observação em cada retrato.

Nos itens que divergem, `details` preserva as contagens exatas e os tempos do ensaio, os horários da janela ou a categoria e a gravidade da ocorrência, conforme a seção. O painel e o JSON mostram esses campos lado a lado nos retratos anterior e atual.

`summaryChanges` compara as contagens de ocorrências abertas e graves e o indicador de ensaio confirmado. O painel e o JSON mostram os valores anteriores e atuais somente para os indicadores alterados. As contagens exatas consideram o corte inteiro, inclusive quando o histórico de ocorrências é paginado. Campos ausentes no retrato aparecem como `null`.

`milestoneChanges` mostra mudanças na situação da onda, data planejada, autorização de virada, janela vigente e decisão efetiva de interrupção ou retomada. Os identificadores anteriores e atuais são mantidos no painel e no JSON, inclusive quando a decisão não está na primeira página do histórico.

## Fila de conferência dos dossiês

`GET /api/rollout/evidence-attestation-worklist` verifica até dez ondas da filial por página, a partir das ondas criadas mais recentemente. Os filtros opcionais `waveStatus` (situação da onda), `waveId` (UUID completo) e `reviewStatus` (`PENDING` para solicitações em revisão ou `NONE` para ondas sem revisão pendente) atuam antes da paginação e da comparação de evidências. Use os mesmos filtros com `nextCursor` para continuar a consulta, inclusive quando a página não tiver pendências. A fila compara o dossiê atual com a última conferência confirmada e mostra ondas com evidências alteradas, histórico parcial ou sem conferência confirmada.

Use `minimumPendingDays` de 0 a 3650 para selecionar solicitações ainda em revisão pelo número de períodos completos de 24 horas desde o registro. O filtro é aplicado antes da paginação e da comparação. O painel e o JSON mostram a data em UTC do registro pendente e a idade em dias completos. O filtro pode ser usado com `reviewStatus=PENDING` ou sem situação explícita.

Use `pendingFrom` e `pendingTo` para localizar solicitações ainda pendentes pelo dia de registro em UTC. Os limites são opcionais e inclusivos no formato `AAAA-MM-DD`. O intervalo pode ser combinado com a idade mínima e a situação da onda. O painel e o JSON mostram a data e a idade da solicitação. A seleção é aplicada antes da paginação e da comparação das evidências.

`summary.byStatus` contabiliza todas as ondas verificadas na página. Ondas com conferência atual e sem nova solicitação aparecem apenas no resumo. `summary.pendingReview` conta as ondas com nova solicitação em revisão, independentemente da situação da última conferência. O painel acumula as contagens à medida que o operador consulta novas páginas no mesmo recorte.

`GET /api/rollout/evidence-attestation-worklist/export` baixa um JSON com `schemaVersion` igual a `1`, `entries`, `scannedCount`, `summary` e `nextCursor`. A exportação usa os mesmos filtros, cursor, limite e acesso por filial da fila. A consulta e a exportação incluem os filtros aplicados quando informados. O link na tela consulta novamente o recorte da última página carregada e reflete os dados disponíveis no momento do download.

O planejamento pode solicitar uma nova conferência na própria fila quando ainda não houver uma pendente. Quando existe uma solicitação pendente, a fila traz seu identificador e o solicitante em `pendingAttestationId` e `pendingCreatedBy`. O aprovador independente pode baixar e comparar o retrato, confirmar ou devolver a solicitação diretamente na fila. Os procedimentos de implantação e autorização de corte seguem seus fluxos próprios.

Na própria fila, os dois perfis podem comparar o último retrato conferido com o dossiê atual. Se também houver um retrato pendente, cada comparação aparece em um controle identificado. Os detalhes listam os nomes das lacunas novas e resolvidas e permitem baixar o resultado em JSON.

A operação paralela aceita `from` e `to` como datas de negócio inclusivas e `status=PENDING|APPROVED|REJECTED` para a lista de revisões. Use `revision=LATEST` para consultar a última revisão registrada de cada dia ou `revision=SUPERSEDED` para consultar revisões substituídas. A última revisão é determinada antes do filtro de situação, mesmo quando ainda está pendente. A consulta e a exportação em `GET /api/rollout/waves/:id/parallel-run/export` aplicam os filtros antes do limite. A prontidão considera a última revisão de cada dia em toda a onda e a autorização existente.

A consulta da operação paralela e a exportação aceitam `limit` de 1 a 100. Envie `nextCursor` como `cursor` com os filtros da página anterior. O cursor identifica uma observação da própria onda e conserva a posição por data de negócio e revisão mesmo se a observação de referência sair do recorte. A resposta inclui contagens exatas da seleção integral por situação da revisão e presença de divergência, antes do cursor. O painel permite avançar e baixar a página em JSON.

O diagnóstico de prontidão usa as últimas revisões de toda a onda. `readiness.dayCounts` conta os dias observados, pendentes, rejeitados, divergentes e bloqueados. Um dia com mais de um motivo entra uma única vez no total bloqueado. `blockingDays` lista até 25 datas bloqueantes, das mais recentes para as mais antigas, com identificação, revisão e situação da observação. `blockingDaysTruncated` indica que há mais datas. O quadro e o JSON mantêm esse diagnóstico mesmo quando os filtros excluem as datas bloqueantes.

Use `metric` para selecionar observações que contêm um trecho literal do nome de uma métrica, sem distinção entre maiúsculas e minúsculas. `metricResult=MATCHED|DIVERGENT` seleciona observações com pelo menos uma métrica nesse estado. Se os dois filtros forem combinados, a mesma métrica precisa atender aos dois. A consulta filtra antes dos totais e do cursor. Cada observação conserva todas as suas métricas e a prontidão considera toda a onda.

Os parâmetros opcionais `registeredFrom` e `registeredTo` selecionam pela data em que a observação foi registrada, em UTC, no formato `AAAA-MM-DD` com os dois limites inclusivos. Esses parâmetros podem ser usados junto de `from` e `to`, que selecionam a data de negócio declarada na comparação. A página e os totais refletem o recorte combinado, e a exportação JSON registra os parâmetros fornecidos.

`reviewedFrom` e `reviewedTo` aplicam limites inclusivos à data UTC do parecer, com o mesmo formato. Cada limite pode ser usado sozinho e exclui observações pendentes de parecer. O painel exibe as datas do registro e do parecer em colunas separadas. Os filtros de parecer valem para a lista paginada, os totais e o JSON. A prontidão do corte continua considerando a última observação de cada dia em toda a onda.

`GET /api/rollout/waves/:id/parallel-run/observations/:observationId/comparison` compara a observação selecionada com a revisão imediatamente anterior da mesma data de negócio. A primeira revisão retorna `previous: null`. O painel e `?download=1` mostram as referências alteradas, as métricas incluídas, removidas ou alteradas e suas variações exatas de contagem e diferença. A consulta preserva o escopo da filial e os registros históricos.

A lista e o JSON também aceitam `reconciliation=MATCHED` para observações cujas métricas coincidem e `reconciliation=DIVERGENT` para observações com pelo menos uma diferença. O filtro combina com data, situação e revisão. A lista identifica o resultado de cada conciliação e a prontidão mantém o escopo da onda inteira.

## Prontidão para conclusão da onda

`GET /api/rollout/waves/:id/closure-readiness` consulta os controles aplicados à ação de conclusão. O planejamento e a aprovação podem consultar ondas da própria empresa e filial. O parâmetro `download=1` baixa a mesma estrutura em JSON.

Use `closureAction=1` para obter a disponibilidade da conclusão para a identidade autenticada e o primeiro impedimento do comando. O diagnóstico aplica permissão de aprovação, situação da onda, segregação de autoria, checklist e controles do corte. O painel só oferece a conclusão quando a consulta permite a ação. O download inclui o diagnóstico para a identidade que o solicita.

Uma onda em andamento exige os quatro critérios do checklist. Se houver corte autorizado, a consulta também identifica o ensaio e a janela confirmados, a decisão efetiva e as ocorrências graves que aguardam encerramento. As contagens abrangem todo o corte. A lista inclui até 25 ocorrências, com prioridade para as críticas e, em cada gravidade, para as mais antigas. Os identificadores, as referências e a revisão independente permitem localizar os registros de origem.

Use `severeLimit` de 1 a 25 e o `evidence.nextSevereCursor` retornado como `severeCursor` para navegar nas ocorrências graves. O painel e o JSON usam a mesma página, com prioridade por gravidade, data de abertura e UUID. Uma ocorrência encerrada pode continuar servindo de referência para a página seguinte. A consulta preserva as contagens e os bloqueios da onda inteira.

Com `supportSummary=1`, o painel e o JSON incluem `evidence.supportSummary` para ocorrências ainda não encerradas de todas as gravidades. Cada grupo mostra a gravidade, a etapa vigente, a contagem em texto e a data de abertura mais antiga. O resumo permanece integral ao navegar nas ocorrências graves.

O filtro `severeSeverity=CRITICAL|HIGH` restringe as ocorrências pendentes exibidas e paginadas a uma gravidade. O relatório identifica a gravidade e o total filtrado em `evidence.severeSeverity` e `evidence.severeFilteredCount`. Envie a mesma gravidade com o cursor da próxima página. Os bloqueios, os totais da onda e o resumo de suporte continuam abrangendo todas as ocorrências pendentes.

Use `severeStatus=OPEN|IN_PROGRESS|RESOLVED` para localizar ocorrências graves pendentes em uma etapa, inclusive as resolvidas que aguardam encerramento. O filtro pode ser combinado com a gravidade e inclui a data de abertura por ocorrência. O total filtrado é calculado antes do cursor. A prontidão continua considerando todas as ocorrências pendentes da onda.

`severeOpenedFrom` e `severeOpenedTo` recortam as ocorrências graves pela data de abertura em UTC. Cada limite é opcional e inclusivo no formato `AAAA-MM-DD`. O painel e o JSON incluem as datas por ocorrência e o total combinado com gravidade e etapa antes do cursor. Os bloqueios e o resumo de suporte abrangem toda a onda.

Com `evidenceReview=1`, o quadro e o JSON incluem `evidence.evidenceReview`. Para ensaio, janela e decisão, o relatório informa a situação do registro mais recente e conta os registros pendentes, confirmados e devolvidos de todo o corte. A evidência vigente aparece no quadro próprio. Um novo registro em revisão pode coexistir com uma evidência confirmada usada na conclusão.

O estado `CONCLUDED` indica uma conclusão já registrada. As evidências do relatório refletem o momento da consulta, inclusive ocorrências de suporte posteriores. Os retratos históricos são consultados no fluxo de conferência de dossiês.

O painel **Prontidão das evidências para o aceite** reúne situação da onda, lacunas atuais e comparação da última conferência confirmada em um único retrato de leitura. `GET /api/rollout/waves/:id/pilot-acceptance-readiness` retorna `READY` quando a onda está concluída, o dossiê está sem lacunas, a conferência confirmada permanece atual e a revisão mais recente está confirmada. Conferência pendente, devolvida, desatualizada ou com comparação indeterminada aparece separadamente em `blockers`. O JSON em `download=1` inclui datas da última conferência e seções alteradas ou parciais da comparação. O diagnóstico prepara a apresentação das evidências internas ao responsável pelo aceite real.

O aprovador de implantação registra o aceite interno em `POST /api/rollout/waves/:id/pilot-acceptances` com `attestationId` da conferência vigente e `reason`. O ERP revalida a prontidão e congela o retrato usado no parecer com autoria, data e vínculo à conferência. Cada conferência pode fundamentar um único aceite. Alterações posteriores permanecem visíveis na prontidão corrente, enquanto o parecer continua no histórico. `GET /api/rollout/waves/:id/pilot-acceptances` lista os 50 aceites mais recentes da onda. O JSON baixável em `download=1` inclui os retratos de prontidão registrados.

O painel de prontidão e o parâmetro `detail=1` mostram as alterações de itens, indicadores e marcos desde a última conferência confirmada. O download preserva o mesmo detalhe. A comparação reaproveita os limites e as indicações de histórico parcial da conferência individual. Os registros de aceite continuam vinculados ao retrato da decisão. O aceite real exige validação pela empresa-piloto, e a homologação fiscal oficial tem comprovação própria.

O painel e a consulta com `validity=1` calculam a vigência dos aceites em um único retrato das evidências. O último parecer fica `CURRENT` enquanto a mesma conferência confirmada sustenta a prontidão. Mudanças nas evidências, seções parciais e outros impedimentos aparecem como `OUTDATED`, `INDETERMINATE` ou `BLOCKED`. Uma nova conferência pronta aguarda novo parecer em `REACCEPTANCE_REQUIRED`. Os aceites anteriores ficam `SUPERSEDED` quando um novo parecer é registrado, com o identificador que os substitui. A vigência também acompanha o JSON baixável.

A prontidão aceita `acceptanceDiagnosis=1`. O painel e seu JSON identificam o último aceite, a confirmação mais recente e a elegibilidade para um novo registro. Quando as conferências são distintas, `evidenceComparison` compara o retrato que fundamentou o último aceite ao retrato da confirmação mais recente. Os detalhes incluem itens, indicadores, marcos e avisos de seções parciais. A elegibilidade usa o estado atual da onda e considera todos os aceites; o registro continua sujeito às permissões do aprovador.

O diagnóstico devolve `registration.allowed` para o perfil autenticado e `registration.blocker` com o primeiro impedimento do registro. O painel explica quando a ação exige o perfil de aprovação, quando há pendências de prontidão e quando já existe aceite da conferência vigente. Os bloqueios são conferidos novamente ao registrar o aceite.

O histórico da onda aceita intervalo inclusivo em UTC com `acceptedFrom` e `acceptedTo`, limite de 1 a 50 e o `nextCursor` da página anterior em `cursor`. O histórico paginado inclui `filteredCount` com o total do recorte e `filters` com a seleção aplicada. A vigência continua vinculada ao último aceite de toda a onda, inclusive quando ele está fora da página ou do intervalo. O painel exporta a página consultada com os mesmos parâmetros.

O painel e `timing=1` detalham os minutos completos entre a última conclusão registrada da onda, a confirmação vinculada ao parecer e o aceite. O JSON inclui as duas datas em UTC, os dois intervalos individuais e `minutesSincePrerequisites`, medido a partir do mais recente dos dois marcos. Informe `targetHours` de 0 a 87600 para medir esse último intervalo em relação à meta. O aceite registrado até o instante exato da meta fica `WITHIN_TARGET`, e um aceite posterior fica `OVERDUE`. Se faltar um dos dois marcos, a meta fica sem classificação. O relatório mede o intervalo entre evidências internas e a decisão de aceite.

Com `targetHours`, a consulta inclui `targetSummary` com totais dentro da meta, fora da meta e sem classificação no intervalo consultado. Use `targetStatus` com `WITHIN_TARGET`, `OVERDUE` ou `UNCLASSIFIED` para selecionar uma situação. A seleção é aplicada antes da paginação. Os totais por situação preservam o intervalo e `filteredCount` conta os aceites do recorte selecionado.

Na fila pós-corte, `targetHours` define uma meta opcional de 1 a 87600 horas corridas desde a abertura até o encerramento. As pendências têm `targetDueAt` e `targetStatus` e podem ser filtradas por `OVERDUE` ou `WITHIN_TARGET`. A meta é excedida estritamente depois do prazo e reaberturas não reiniciam o relógio. O resumo da API, do painel e do JSON conta as pendências dentro e fora do prazo antes do filtro de situação da meta e da paginação. Ocorrências encerradas não entram nessa medição.

Com `targetBreakdown=1` e uma meta em `targetHours`, o painel e o JSON detalham os totais dentro e fora do prazo por gravidade e etapa. Cada grupo mostra o perfil responsável e, quando houver atraso, a referência e o prazo da ocorrência pendente mais atrasada. Os totais consideram os demais filtros antes de `targetStatus` e da paginação.

Em **Pendências pós-corte da filial**, o painel consolida ocorrências ainda pendentes das ondas autorizadas da empresa e filial autenticadas. Cada onda mostra as contagens por etapa, as pendências altas ou críticas e a referência, a etapa e a data de abertura da ocorrência mais antiga. A consulta `GET /api/rollout/support/overview` aceita `status` (`OPEN`, `IN_PROGRESS` ou `RESOLVED`), `category`, `severity` e `limit` de 1 a 100 ondas (padrão 25). A página começa pela onda com a pendência mais antiga. Use `nextCursor` como `cursor` para avançar com os mesmos filtros. O resumo abrange todo o recorte antes da paginação. Use `download=1` para baixar a página e seu resumo em JSON.

Use `asOf` para reconstituir as pendências ao fim da data indicada em UTC. A consulta considera as autorizações de corte, as ocorrências e as transições registradas antes do fim do dia. Quando há meta de encerramento, a espera é medida até o corte. O painel, o resumo, a paginação e o JSON usam a mesma data.

A visão da filial também aceita `targetHours` (1 a 87600 horas) e `targetStatus=OVERDUE|WITHIN_TARGET`. A meta começa na abertura da ocorrência. O total da filial e os totais das ondas exibidas por situação da meta consideram os demais filtros antes de `targetStatus` e da paginação. O filtro de meta determina quais pendências entram nas contagens operacionais e qual aparece como a mais antiga em cada onda.

`GET /api/rollout/pilot-acceptances` reúne os aceites internos das ondas da filial. Cada linha traz o último parecer, a conferência confirmada atual, a situação do aceite e seus impedimentos. Uma onda pronta sem parecer aparece como `READY_FOR_ACCEPTANCE`. A consulta aceita `waveStatus` e `waveId`. Envie o `nextCursor` retornado como parâmetro `cursor` para avançar em páginas de dez ondas. `filteredCount` conta todo o filtro e `pageSummary` conta os resultados da página. O painel e `GET /api/rollout/pilot-acceptances/export` oferecem a página em JSON.

Use `createdFrom` e `createdTo` no formato `AAAA-MM-DD` para recortar a criação das ondas por dias inclusivos em UTC. `pageBlockers` informa quantas ondas da página apresentam cada impedimento atual. Uma onda pode contribuir para mais de uma contagem.

Use `acceptedFrom` e `acceptedTo` para selecionar a data UTC do último aceite registrado de cada onda, incluindo os dias informados. Ondas sem aceite ficam fora dessa consulta. A faixa usa o último parecer registrado e se aplica antes de `filteredCount` e da paginação. O painel e a exportação preservam o mesmo recorte e continuam avaliando a situação atual do aceite.

Use `confirmedFrom` e `confirmedTo` para selecionar a data UTC do parecer da última conferência confirmada de cada onda. Os limites são opcionais e inclusivos. Ondas sem conferência confirmada ficam fora desse recorte, que se aplica antes de `filteredCount` e da paginação. O painel e o JSON mostram `confirmedAt` para cada onda selecionada e permitem combinar essa faixa com os filtros de aceite e de dias sem novo aceite.

Use `blocker` para localizar ondas com um impedimento atual, por exemplo `WAVE_NOT_CONCLUDED` ou `CONFIRMED_ATTESTATION_OUTDATED`. A consulta reavalia até dez ondas por página, após os filtros da onda e de prazo. `scannedCount` informa quantas foram examinadas, `entries` contém as correspondências e `filteredCount` contabiliza o recorte inicial antes do filtro de impedimento. O cursor avança pela última onda examinada, inclusive quando a página fica sem correspondências. Os resumos da página e a exportação usam as ondas que correspondem ao impedimento selecionado.

Use `acceptanceStatus` para selecionar a situação atual do aceite entre `READY_FOR_ACCEPTANCE`, `CURRENT`, `REACCEPTANCE_REQUIRED`, `OUTDATED`, `INDETERMINATE` e `BLOCKED`. O filtro utiliza a mesma página de ondas examinadas e pode ser combinado com `blocker`. O painel e o JSON preservam os filtros, os totais da página e o cursor, inclusive em páginas examinadas sem correspondências.

Use `minimumPendingDays` de 0 a 3650 para localizar ondas concluídas que ainda aguardam o primeiro aceite. A idade usa períodos completos de 24 horas a partir do evento de conclusão. A consulta traz `concludedAt` e `pendingDays` e aplica a idade antes da paginação e da contagem. O filtro pode ser usado com `waveStatus=CONCLUDED` ou sem situação explícita.

Use `minimumReacceptanceDays` de 0 a 3650 para localizar ondas concluídas cujo último aceite está vinculado a uma conferência anterior à última confirmada. A idade usa períodos completos de 24 horas a partir do parecer de confirmação. O filtro é aplicado antes da paginação e da contagem, inclui `confirmedAt` e `reacceptanceDays`, e mantém visíveis os impedimentos atuais de cada onda. Use com `waveStatus=CONCLUDED` ou sem situação explícita. O filtro de primeiro aceite e o de novo aceite são mutuamente exclusivos.
