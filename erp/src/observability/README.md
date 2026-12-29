# Alertas operacionais

A operação técnica registra sintomas observados na filial com categoria, gravidade, referência única e evidência. As categorias cobrem banco de dados, HTTP, integração e processo. Use identificadores de verificações e registros internos como referências.

A controladoria da mesma filial registra ciência e encerra o alerta com evidência de resolução. O responsável pelas decisões deve ser diferente de quem abriu o alerta. A abertura, a ciência e o encerramento permanecem no histórico. O registro documenta a ocorrência e sua tratativa interna. Notificações automáticas e acionamento externo dependem de integração própria.

O resumo de `GET /api/ops/alerts` conta os alertas abertos ou reconhecidos por categoria, gravidade e idade desde a criação. As faixas são menos de 24 horas, de 24 a menos de 72 horas e a partir de 72 horas. Os filtros opcionais `status`, `category` (`DATABASE`, `HTTP`, `INTEGRATION`, `PROCESS`) e `severity` (`LOW`, `MEDIUM`, `HIGH`, `CRITICAL`) podem ser combinados. Os totais abrangem todo o recorte consultado na filial, incluindo alertas além da página de detalhes. Na consulta de alertas encerrados, o total de pendências é zero.

O painel oferece o download em `GET /api/ops/alerts/export` com os filtros da última consulta. O arquivo JSON versionado usa as mesmas permissões e o mesmo escopo da filial. Inclui a situação selecionada em `filters.status`, ou `null` para todas, a categoria e a gravidade quando selecionadas, o limite de 100 detalhes, a trilha dos alertas listados, os totais exatos do recorte integral e o indicador de truncamento. A exportação consulta os registros vigentes no momento do download.

O filtro `reference` busca um trecho literal da referência sem distinção de maiúsculas. O filtro `ageBand` aceita `UNDER_24H`, `FROM_24H_TO_72H` ou `AT_LEAST_72H`. A fila e o resumo aplicam os filtros antes do limite. A classificação usa a hora de cada consulta, inclusive no download.

A fila e o dossiê exibem `stageAgeHours`, em horas completas desde o registro para um alerta aberto ou desde o reconhecimento para um alerta reconhecido. O valor é nulo após o encerramento. `minStageHours` e `maxStageHours` aceitam inteiros de 0 a 87600 e selecionam alertas ainda pendentes pela faixa inclusiva de idade da etapa vigente antes de calcular o resumo e a página. Cada limite é opcional. O painel e a exportação da fila usam os mesmos limites, inclusive no corte histórico.

Quando há mais alertas, a fila retorna `nextCursor`, o UUID do último alerta da página. Use esse valor em `cursor` com os mesmos filtros e `limit` (de 1 a 100, padrão 100). A posição usa o instante de registro e o UUID no banco, inclusive em caso de empate. O painel exporta a página exibida e o resumo continua abrangendo todo o recorte.

Os filtros opcionais `createdFrom` e `createdTo` consultam datas inclusivas de registro em UTC. Com ao menos um desses limites, `statusCounts` mostra quantos alertas estão atualmente abertos, reconhecidos e encerrados em todo o recorte, antes da paginação. O painel e o JSON preservam o intervalo e as contagens exatas.

Use `closedFrom` e `closedTo` para selecionar datas inclusivas de encerramento em UTC. Cada limite pode ser usado sozinho e combinado com os filtros de registro e da fila. O painel e o JSON incluem `statusCounts` e `resolution` para todo o recorte, mesmo que a página esteja vazia. A resolução contabiliza o tempo entre registro e encerramento. Mínimo, máximo e média são calculados com a duração exata e apresentados em minutos completos. As contagens e durações são textos decimais, com duração nula quando nenhum alerta corresponde aos filtros.

Use `acknowledgedFrom` e `acknowledgedTo` para selecionar alertas pela data inclusiva do reconhecimento em UTC. A seleção pode incluir alertas já encerrados e respeita o corte histórico em `asOf`. O painel e o JSON mostram a contagem, o mínimo, a média e o máximo do tempo entre registro e reconhecimento em `acknowledgment`, calculados no recorte antes da paginação e apresentados em minutos completos.

A opção `resolutionTargetMinutes` aceita uma meta de 1 a 525600 minutos. O painel e o JSON mostram os encerramentos dentro e acima da meta, por gravidade e no total antes da paginação. A comparação usa a duração exata desde o registro, incluindo frações de minuto. Alertas pendentes ficam sem classificação e fora desses totais.

Com a meta informada, use `resolutionTargetStatus=WITHIN|EXCEEDED` para selecionar alertas encerrados dentro ou acima dela. O total `filteredCount` e o cursor consideram o filtro, enquanto `resolutionTarget` mantém os dois grupos do período e dos demais filtros, inclusive na exportação.

O histórico de cada alerta oferece um dossiê JSON por `GET /api/ops/alerts/:id/export`. O arquivo inclui a situação vigente, as referências de evidência e o histórico de ciência e encerramento, com as mesmas permissões e o mesmo escopo da consulta. O identificador permite baixar um alerta mesmo quando ele está fora da página de detalhes mais recentes.

Use `asOf` com uma data UTC no formato AAAA-MM-DD para consultar a situação ao fim daquele dia. A fila, o resumo, as horas na etapa e o dossiê consideram somente alertas e eventos registrados até o corte. Os filtros de situação, encerramento e meta operam sobre esse histórico. A fila histórica oferece o dossiê no mesmo corte.

Use `alertActions=1` na fila ou no dossiê para consultar, por alerta, a disponibilidade de reconhecer e encerrar. Para cada ação, `allowed` indica se o perfil autenticado pode executá-la e `blocker` identifica o primeiro impedimento de perfil, autoria, situação ou consulta histórica. O painel usa o diagnóstico para mostrar a ação da etapa atual, e o JSON preserva o resultado para o perfil que solicita a exportação. O encerramento continua exigindo a referência da evidência e a justificativa.

O detector HTTP observa respostas de operações autenticadas por filial em janelas fixas de cinco minutos por instância. A amostra inclui respostas 2xx, 3xx e 5xx e exclui as rotas de sessão e de operação técnica. Um alerta interno de gravidade alta exige ao menos dez respostas, cinco falhas 5xx e uma proporção de falhas de pelo menos 20%. A referência da janela é única por filial e impede registros duplicados ao reiniciar o processo ou operar mais de uma instância. A evidência guarda a janela e as contagens agregadas. Se a gravação falhar, a próxima tentativa só ocorre após 30 segundos em uma nova resposta elegível da mesma janela. A análise não acumula tráfego entre instâncias ou após reinício.

## Alertas de integração

A cada minuto, a operação técnica verifica evidências persistidas por até sete dias. A revisão exigida na conferência de uma pré-entrada de NF-e de homologação, a rejeição independente de um lote de importação cadastral e uma conferência do estoque inicial com divergências nos movimentos de abertura geram alertas internos de gravidade média. Entregas parciais sem divergência, lotes cadastrais aprovados e conferências com todos os movimentos correspondentes ficam fora do detector. O alerta registra apenas o identificador interno da origem e um resumo fixo. Chaves fiscais, dados de participantes, motivos de rejeição e detalhes dos movimentos de estoque permanecem nas respectivas origens.

A varredura prioriza ocorrências mais antigas entre as ainda sem alerta e registra até 250 por rodada. A referência única por empresa e filial mantém um alerta por evidência entre instâncias, após reinício e após o encerramento do alerta. Indisponibilidades inferiores à janela de sete dias permitem reprocessamento na próxima varredura. A capacidade depende do volume acumulado. A telemetria de conectores externos depende de suas integrações.

A operação técnica e a controladoria podem consultar a cobertura dos detectores da filial em `GET /api/ops/alerts/integration-coverage`. A janela padrão é de sete dias. Os filtros opcionais `from` e `to` devem ser informados juntos no formato `AAAA-MM-DD` para consultar até 31 dias, incluindo as duas datas no fuso da filial. Nesse caso, `calendar` registra as datas e o fuso aplicados, e o limite superior em UTC é a meia-noite posterior à data final. A rota `/export` aceita o mesmo recorte. O relatório informa por fonte as contagens exatas de evidências elegíveis, alertas já registrados e evidências que ainda aguardam registro. A contagem inclui alertas reconhecidos e encerrados e omite os identificadores individuais e os detalhes de origem.

A operação técnica pode acionar `POST /api/ops/alerts/integration-coverage/scan` para varrer imediatamente as evidências da filial autenticada. A solicitação usa a mesma janela, prioridade e deduplicação da varredura automática. O retorno agrega a quantidade de alertas efetivamente criados em `created` e o limite por execução em `batchLimit`.

Rejeições de publicações do catálogo tributário em homologação entram na cobertura pela data do parecer, na fonte `TAX_CATALOG_PUBLICATION`. O alerta inclui apenas a referência interna `TAX-CATALOG-PUBLICATION:<UUID>`. Essa referência permite localizar a evidência no painel e na exportação da filial.

Rejeições de referências fiscais de faturamento de projetos entram na cobertura pela data do parecer, na fonte `PROJECT_BILLING_FISCAL_REFERENCE`. O alerta identifica a evidência por `PROJECT-BILLING-FISCAL-REFERENCE:<UUID>` e preserva o conteúdo da referência e do parecer no histórico do projeto.

Prévias de CT-e e MDF-e devolvidas na revisão interna entram na fonte `TRANSPORT_FISCAL_PREVIEW` na data do parecer. A fila e o JSON identificam a evidência pelo UUID interno da prévia em `TRANSPORT-FISCAL-PREVIEW:<UUID>`. Dados do transporte e o conteúdo do parecer ficam no dossiê fiscal.

Evidências do fluxo Brasil–Portugal devolvidas na conferência independente entram na fonte `CROSS_BORDER_EVIDENCE` na data do parecer. O detector cria um alerta de gravidade média por evidência, com a referência interna `CROSS-BORDER-EVIDENCE:<UUID>`. A captura original, a justificativa e o conteúdo do parecer ficam no módulo de localização.

Ao selecionar uma fonte do relatório em `detailSource` ou a situação `PENDING` ou `MATERIALIZED` em `detailStatus`, a consulta e o JSON incluem até 100 referências internas, datas das evidências e o identificador do alerta registrado, quando disponível. O painel oferece acesso ao dossiê do alerta. Os totais por fonte seguem incluindo todas as evidências do período da filial.

O filtro `detailReference` busca a referência interna completa exibida na tabela, com prefixo da origem e UUID, antes do limite de 100 registros. Pode ser usado sozinho ou com fonte e situação e integra os mesmos filtros na exportação JSON. A busca aceita diferenças entre maiúsculas e minúsculas e preserva os totais da filial no período selecionado.

O detalhamento aceita `limit` de 1 a 100. Quando houver mais evidências, envie `detail.nextCursor` como `detailCursor` na próxima consulta e mantenha o período e os filtros. O painel oferece navegação para o início e para a próxima página. A exportação JSON inclui a página selecionada e os totais de todo o período da filial.

`detailLifecycle=1` inclui o estado do alerta em cada evidência e `detail.filteredCount` com o total do recorte detalhado antes da página. `detailAlertStatus=OPEN|ACKNOWLEDGED|CLOSED` recorta evidências com alerta nesse estado e também ativa os dois campos. Evidências sem alerta têm `alertStatus` nulo. Os totais por fonte preservam toda a janela da filial.

`detailTiming=1` inclui a data UTC do registro do alerta, quando existir, e as horas completas entre a evidência e o alerta. Para evidências pendentes, as horas são contadas até o momento da consulta. `detailMinHours` e `detailMaxHours` aceitam de 0 a 876000 horas completas e selecionam uma faixa inclusiva. Um máximo de 24 inclui esperas de 24 horas e frações até antes de completar a 25ª hora. O total e as distribuições do detalhe usam o recorte antes da página. Os totais por fonte abrangem toda a janela da filial.

Use `detailTimingSummary=1` ou selecione **Mostrar distribuição** para agrupar as esperas por fonte e situação. A distribuição conta as evidências nos intervalos de menos de 1 hora, 1 a 23 horas, 24 a 71 horas e 72 horas ou mais. O painel e o JSON aplicam os filtros do detalhe, incluindo o mínimo de horas, antes de contar todas as páginas. Nas evidências com alerta, o relógio para no momento do registro. Nas pendentes, a contagem segue até a consulta.

Use `detailTargetHours` de 0 a 876000 para comparar a espera com a meta de registro. A duração exata até o alerta, ou até a consulta para evidências pendentes, classifica cada linha como `WITHIN` ou `EXCEEDED`. A meta inclui o seu limite exato. O campo `detail.targetSummary` totaliza as duas classes por fonte e situação, após os filtros do detalhe e antes da paginação. O painel e o JSON usam a mesma classificação.

Com `detailTargetHours`, use `detailTargetStatus=WITHIN` ou `detailTargetStatus=EXCEEDED` para recortar o detalhe e seu resumo pela meta. Os totais gerais de cobertura e a série diária preservam todo o período consultado.

Use `detailAlertFrom` ou `detailAlertTo` para selecionar evidências cujo alerta foi registrado no intervalo inclusivo em UTC. O painel e o JSON mostram a data do registro e a espera em horas completas. O recorte é aplicado antes do total do detalhe e do cursor, enquanto os totais por fonte continuam abrangendo a janela das evidências.

Use `daily=1` com `from` e `to` para obter a série diária no fuso da filial, inclusive em dias sem evidência. A série agrupa pelo dia em que a evidência surgiu e mostra quantas já têm alerta e quantas aguardam registro no momento da consulta. O quadro diário conserva toda a janela da filial, mesmo quando há filtros ou paginação no detalhe. O painel e a exportação JSON usam a mesma série.

Com as datas inicial e final, envie `dailySource` com o código de uma fonte para consultar a série diária dessa integração. O campo `sources` continua com os totais de todas as fontes da filial. No painel, **Consultar dia** abre as evidências da data local escolhida e mantém a fonte selecionada na série.

## Histórico de métricas

O histórico operacional registra contagens de respostas HTTP autenticadas por empresa, filial e janela UTC de cinco minutos. As respostas 4xx e 5xx têm contadores próprios. Rotas de sessão e operação ficam fora da coleta. Os registros guardam somente os limites da janela, a chave de agrupamento, os contadores e um identificador técnico da instância. A consulta é restrita ao perfil técnico ou à controladoria da filial.

Cada instância consolida as contagens em memória e grava os valores cumulativos a cada 15 segundos, além de tentar uma última gravação no desligamento normal. Uma tentativa repetida atualiza o mesmo contador, e a consulta combina as amostras registradas por todas as instâncias. Eventos ainda em memória podem ser perdidos em desligamentos abruptos ou indisponibilidades prolongadas. `ERP_METRICS_RETENTION_DAYS` define a retenção e o limite da consulta entre um e 30 dias, com padrão de sete dias. O relatório conta intervalos sem amostras e identifica separadamente a janela parcial em andamento. A limpeza periódica remove em lotes os registros anteriores à janela de retenção.

`GET /api/ops/metrics/history` inclui em `completeTotals` as contagens exatas de respostas e erros gravados em intervalos completos, além do número de intervalos completos com erro 5xx. Os contadores de respostas e erros são textos decimais. A janela em curso aparece separadamente na cobertura e na lista de amostras.

Com `hourly=1`, o painel e a exportação exibem `hourly`, um resumo em horas UTC dos intervalos completos. Os limites seguem a janela consultada. Cada linha inclui respostas, erros e contagem de intervalos com ou sem amostra. Uma hora sem amostras aparece com contadores zero e cobertura ausente.

O campo `failureStreaks` reúne intervalos completos consecutivos com pelo menos uma resposta 5xx. Uma janela sem amostra ou com zero erros 5xx interrompe a sequência. A janela parcial fica fora da apuração. O painel e o JSON mostram o total do recorte e até 20 sequências recentes, com início inclusivo, término exclusivo, quantidade de intervalos e contagens exatas de respostas e erros.

O campo `coverageGaps` reúne períodos de intervalos completos consecutivos sem amostras persistidas. Inclui `count`, até os 20 períodos mais recentes em `recent`, `truncated` e o maior período em `longest` (nulo se a cobertura for completa), com preferência pelo mais recente em caso de empate. Cada período tem início inclusivo, término exclusivo e quantidade de intervalos. A janela parcial tem cobertura própria. A presença de amostra depende do tráfego observado e da persistência das contagens da filial.

O campo `trafficPeaks` indica o intervalo completo com mais respostas (`busiest`) e o de maior proporção de respostas 5xx (`highestServerErrorRate`). Empates favorecem o intervalo mais recente. Cada resultado é nulo quando não há amostra correspondente no período. O painel e a exportação mostram os contadores exatos do intervalo selecionado.

Use `capacityLimit` ou informe o limite de respostas por cinco minutos no painel para comparar o volume observado com uma meta operacional. O limite é um inteiro decimal positivo de até 30 algarismos. O campo `capacity` no JSON mostra o percentil 95 pelo posto `ceil(0,95 × número de amostras)`, o número de intervalos completos no limite ou abaixo, o número acima e até os 20 excedentes mais recentes. O cálculo usa os volumes agregados da filial como inteiros exatos e considera apenas intervalos completos com amostras persistidas. Sem essas amostras, o percentil é nulo. A comparação indica a frequência de superação do limite escolhido em operação, e um teste de carga mede a capacidade sob condições controladas.

O campo `httpAlertCoverage` compara os intervalos completos do histórico com os alertas automáticos 5xx da filial. Um intervalo é elegível quando ao menos uma instância tem, em sua amostra persistida, dez respostas 2xx, 3xx ou 5xx, cinco falhas 5xx e proporção de falhas de pelo menos 20%. As contagens `eligibleCount`, `recordedCount` e `missingCount` abrangem todo o recorte. O campo `recent` detalha até 20 intervalos elegíveis, com início, número de instâncias que atingiram o limiar e o UUID do alerta quando encontrado. O painel vincula o dossiê, inclusive para alertas já encerrados. `truncated` indica se há outros intervalos elegíveis.

Para investigar um intervalo sem registro, confira a persistência das métricas da filial, os reinícios do serviço e os registros internos de indisponibilidade no horário indicado. O relatório usa as contagens persistidas da janela. Um alerta registrado durante um pico pode ter sido gerado antes de a proporção final cair abaixo de 20%.

`httpAlertStatus=MISSING|RECORDED` filtra os detalhes de cobertura de alertas HTTP no painel e no JSON. O filtro é aplicado antes do limite de 20 intervalos e informa `httpAlertCoverage.status` e `httpAlertCoverage.filteredCount`. Os totais de elegibilidade, alertas registrados e ausentes continuam abrangendo toda a janela consultada.

O painel baixa o recorte consultado em `GET /api/ops/metrics/history/export?hours=…`. O JSON usa `schemaVersion: 1` e reúne cobertura, totais e amostras com as mesmas permissões e limites da consulta. As contagens refletem os dados persistidos no momento do download.

Use `throughDate=AAAA-MM-DD` para encerrar a janela no fim de um dia completo em UTC. A faixa contém as `hours` horas imediatamente anteriores a `endBefore`, seu término exclusivo à meia-noite UTC. O painel e o JSON usam o mesmo intervalo para os totais, as lacunas e a cobertura dos alertas. `partialInterval` fica nulo. As contagens se baseiam nas amostras ainda persistidas e nos alertas registrados no momento da consulta.

O parecer de rejeição de uma evidência de saldo de extrato entra na cobertura e na varredura como `BANK_BALANCE_EVIDENCE`. A data do parecer delimita o recorte. O painel, a API e o JSON expõem somente a referência interna da evidência no alerta. Saldos, referência do extrato e justificativa permanecem no dossiê bancário.

Cada ensaio interno reprovado de pré-entrada de NF-e entra na cobertura e na varredura como `NFE_INTERNAL_TEST`, pela data em que foi registrado. Uma aprovação posterior preserva o alerta histórico da reprovação. A referência operacional usa o UUID do ensaio. A referência informada pelo operador, a chave da NF-e e a prontidão congelada permanecem no dossiê fiscal.

Ensaios com resultado registrado `PASSED` e parecer independente `reject` entram como `NFE_INTERNAL_TEST_REVIEW` pela data do parecer. O alerta usa `NFE-INTERNAL-TEST-REVIEW:<UUID do ensaio>` e mantém a justificativa no dossiê fiscal. Quando o resultado registrado é `FAILED`, a reprovação já possui cobertura em `NFE_INTERNAL_TEST`.

Janelas de corte devolvidas na conferência independente entram como `ROLLOUT_CUTOVER_WINDOW` pela data do parecer. O detector registra um alerta de gravidade média por versão devolvida, com a referência interna `ROLLOUT-CUTOVER-WINDOW:<UUID da janela>`. O público, a comunicação e as justificativas ficam no módulo de implantação.

Na cobertura de integração, selecione uma contagem de alertas registrados ou aguardando registro para abrir as evidências da fonte e da situação escolhidas. O atalho preserva o período consultado, volta à primeira página e atualiza os filtros e o download do detalhamento.

O parecer de rejeição de uma minuta de ajuste de inventário entra na cobertura e na varredura como `INVENTORY_POSTING_EVIDENCE`, pela data da conferência independente. O alerta usa apenas o UUID do registro documental. A justificativa, as partidas propostas e os dados do ajuste permanecem no dossiê de estoque.

O parecer de rejeição de uma evidência de manifesto cadastral entra na cobertura e na varredura como `MASTER_IMPORT_MANIFEST`, pela data da revisão. A referência `MASTER-IMPORT-MANIFEST:<UUID>` identifica a evidência. O relatório de origem, a referência da extração e o motivo do parecer permanecem no módulo de migração.

O parecer de rejeição de uma comparação entre o legado e o ERP entra na cobertura e na varredura como `ROLLOUT_PARALLEL_REVIEW`, pela data da revisão. A referência `ROLLOUT-PARALLEL-REVIEW:<UUID>` identifica a observação na onda. O alerta usa o escopo da filial da onda. As referências dos sistemas, as métricas comparadas e o motivo do parecer permanecem na implantação.

A devolução de um ensaio de corte e retorno entra na cobertura e na varredura como `ROLLOUT_CUTOVER_REHEARSAL`, pela data do parecer. A referência `ROLLOUT-CUTOVER-REHEARSAL:<UUID>` identifica o ensaio no escopo da filial da onda. As referências de backup e de restauração ficam no dossiê da implantação.
