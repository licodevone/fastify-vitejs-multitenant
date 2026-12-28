# Registro de riscos

O registro avalia probabilidade e impacto em escalas inteiras de 1 a 5. O produto dos dois valores define a pontuação de 1 a 25. A classificação orienta a priorização interna.

1. O responsável registra o risco na própria filial e designa um revisor da mesma filial. A validação usa os usuários disponíveis no diretório da aplicação.
2. O responsável descreve a mitigação e os controles planejados. Uma nova versão da mitigação exige nova revisão.
3. O revisor designado registra a aprovação ou solicita ajustes. O encerramento exige aprovação da versão atual. A reabertura invalida a aprovação em vigor e mantém o histórico da decisão.

Os perfis de governança e controle consultam os riscos da filial. As escritas têm verificação de versão e devem usar a transação do chamador junto com o histórico. O detalhe apresenta os 100 eventos mais recentes em ordem decrescente e informa se existem registros anteriores.

`GET /api/governance/risks/export` baixa a página do registro em JSON versionado. Aceita `status` e `cursor` como na listagem e inclui os filtros efetivos, até 100 riscos e o `nextCursor` da página seguinte. O painel baixa a página exibida com os filtros da última consulta, reaplicados aos dados vigentes com as mesmas permissões.

A consulta e o JSON também aceitam `riskId` (UUID completo) e `title` (trecho literal do título, sem distinção entre maiúsculas e minúsculas). Os filtros são combináveis e se aplicam antes do limite. `GET /api/governance/risks/:id/export` baixa o dossiê com o cadastro atual, o histórico de versões e o mesmo indicador de truncamento e escopo da consulta individual.

O painel e o JSON permitem selecionar uma faixa inclusiva de pontuação com `minScore` e `maxScore` (inteiros de 1 a 25). `review` aceita `PENDING` para mitigações aguardando parecer, `APPROVED` para parecer favorável e `CHANGES_REQUESTED` para ajustes solicitados. Os filtros se combinam com os existentes. Quando algum deles é informado, `total` indica, em texto decimal, a quantidade de riscos no recorte completo da filial antes do cursor.

Use `asOf=AAAA-MM-DD` para consultar e exportar a versão de cada risco registrada até o fim do dia em UTC. Os filtros de situação, parecer, pontuação, título e UUID se aplicam à versão histórica, com total do recorte antes da paginação. Riscos sem evento até a data ficam fora do recorte. A consulta histórica oferece um link identificado para o dossiê atual.

Use `ownerId` e `reviewerId` para filtrar pelos identificadores do responsável e do revisor registrados na versão consultada. Com `matrix=1`, a lista e o JSON incluem a contagem exata de riscos por combinação de probabilidade e impacto antes da paginação. Células ausentes no JSON representam zero riscos e aparecem com zero no painel.

## Verificação mensal de controles

O responsável designado registra o código do controle, a competência, o procedimento aplicado, a quantidade de elementos examinados, a quantidade aprovada e a referência da evidência. O resultado da amostra é eficaz quando todos os elementos passam. O revisor designado aprova a documentação do teste ou solicita ajustes mediante parecer, inclusive quando a amostra aponta falhas. O parecer confirma a análise interna da evidência apresentada.

Cada controle e competência pode ter uma revisão pendente por risco. Novas revisões preservam o procedimento, as quantidades e a evidência de cada revisão anterior. O registro da amostra e o parecer são imutáveis. A filial delimita a consulta, e a execução do teste segue o procedimento da operação responsável.
## Fila de testes registrados

`GET /api/governance/control-check-queue` reúne a última revisão registrada para cada risco, controle e competência da filial. Aceita `period` no formato `AAAA-MM` e `status` com `OPEN`, `PENDING`, `CHANGES_REQUESTED`, `APPROVED` ou `ALL`. `OPEN` é o padrão e mostra testes aguardando revisão ou com ajustes solicitados. O revisor designado pode decidir uma pendência pelo fluxo existente de revisão. Competências sem teste registrado ficam fora da fila, pois o cadastro atual não define periodicidade obrigatória de testes.

A fila aceita `outcome` com `EFFECTIVE` ou `INEFFECTIVE` e `controlCode` pelo código completo do controle, normalizado para maiúsculas. O atalho **Ver amostras com falhas** combina `status=ALL` com `outcome=INEFFECTIVE` para incluir revisões aprovadas com falhas na amostra. O resumo apresenta contagens decimais exatas de verificações conformes, com falhas, com falhas e revisão aprovada, e de itens da amostra com falha. Os totais em `summary` cobrem todo o recorte filtrado antes do limite e acompanham o download em JSON.

O histórico de testes por risco em `GET /api/governance/risks/:id/control-checks` permite combinar `period` com `status` (`PENDING`, `CHANGES_REQUESTED` ou `APPROVED`). A consulta filtra pela situação de cada revisão histórica antes do limite de 100 registros e preserva o acesso da filial.

O histórico e a fila oferecem o dossiê JSON da revisão escolhida em `GET /api/governance/risks/:id/control-checks/:checkId/export`. O arquivo identifica empresa e filial e reúne a amostra, a evidência, a autoria e o parecer da revisão escolhida e da imediatamente anterior para o mesmo controle e competência. A revisão anterior é nula no primeiro registro. A consulta reaplica o escopo da filial e a autorização dos perfis de governança e controle.

`GET /api/governance/control-check-queue/export` baixa a fila em JSON com `schemaVersion: 1`, a competência, a situação, as verificações e a indicação de truncamento. A exportação consulta os dados vigentes no momento do download e reaplica os filtros, a ordenação, o limite de 100 verificações e as permissões da fila. O painel usa os filtros da última consulta bem-sucedida.

`minFailedSamples` aceita um inteiro de 0 a 1000000 e seleciona revisões vigentes com pelo menos essa quantidade de itens da amostra com falha. O painel e o JSON aplicam o limite antes dos totais e da paginação e permitem combinar o filtro com a situação da revisão, inclusive para verificações aprovadas.

`evidenceReference` busca um trecho literal da referência da revisão mais recente, sem distinguir maiúsculas e minúsculas. `limit` aceita de 1 a 100 verificações. Quando a página tiver `nextCursor`, consulte a próxima com `cursor` e os mesmos filtros. A fila mantém a ordem por competência, prioridade de revisão, data de criação e UUID. O resumo continua abrangendo todo o recorte e o JSON inclui a página solicitada. A fila reflete revisões e decisões vigentes em cada consulta.

Use `asOf=AAAA-MM-DD` para consultar as revisões e os pareceres registrados até o fim do dia em UTC, junto com a versão do risco vigente no corte. Os filtros, o resumo e a paginação consideram esse recorte histórico. O painel envia o mesmo corte ao baixar o dossiê da revisão. O dossiê inclui a data consultada e mostra o parecer de cada revisão somente quando já registrado. Se a revisão escolhida for posterior ao corte, a consulta retorna 404. A revisão anterior só aparece quando estiver disponível naquele dia.
## Programação de testes

O responsável do risco propõe um teste por código de controle e competência, com referência de evidência e justificativa. O revisor designado decide em etapa separada. Um pedido rejeitado permanece no histórico e permite uma nova proposta. O vínculo entre uma programação aprovada e a revisão vigente do teste é calculado pela mesma empresa, filial, risco, controle e competência.

As situações de acompanhamento distinguem espera por teste, revisão, ajustes e teste revisado. Um teste revisado registra que a evidência recebeu parecer. O resultado de eficácia continua no registro do teste.

`GET /api/governance/control-test-schedules/export` baixa a programação da filial em JSON versionado. A consulta e a exportação combinam os filtros opcionais da última consulta por competência (`period`) e situação da programação (`status`: `PENDING`, `APPROVED` ou `REJECTED`). O arquivo inclui evidências, pareceres e situação do teste vigente, preserva a ordenação da consulta e indica truncamento acima de 100 programações no recorte.

Use `asOf=AAAA-MM-DD` para consultar ou baixar a programação registrada até o fim daquela data em UTC. O resultado recompõe o risco, o parecer da programação e o cumprimento pela revisão de teste disponível no corte. O filtro por situação e o total usam o recorte histórico antes da paginação. Para abrir o dossiê vigente ou propor e revisar programações, consulte a visão atual.

A programação também pode ser filtrada pelo UUID do risco (`riskId`), código completo do controle (`controlCode`) e situação do teste vigente (`fulfillment`: `NOT_ACTIVE`, `AWAITING_TEST`, `IN_REVIEW`, `REWORK` ou `TEST_REVIEWED`). Os filtros da consulta e do JSON se aplicam antes do limite.

Use `limit` de 1 a 100 e envie `nextCursor` como `cursor` para avançar por competência, data de registro e UUID em ordem decrescente. Com paginação, o painel e o JSON preservam o total do recorte antes do cursor. O painel exibe até 50 registros por página e baixa a página corrente.

A programação e a fila de atrasos oferecem o dossiê da ocorrência em `GET /api/governance/risks/:id/control-test-schedules/:scheduleId/export`. O JSON reúne a proposta, a evidência, o parecer da programação e a regra de origem quando a ocorrência foi gerada por recorrência. Para programações aprovadas, inclui a verificação vigente e sua revisão anterior, quando registradas. O arquivo usa a situação atual em uma única fotografia do banco e mantém as permissões de leitura da filial.

`GET /api/governance/control-test-schedules/overdue` consulta programações aprovadas com pendências na filial. O prazo é o último dia da competência, calculado com a data local da filial. A consulta considera a revisão mais recente do teste e aceita os filtros combináveis `period` (`AAAA-MM`), `status` (`AWAITING_TEST`, `IN_REVIEW` ou `REWORK`) e `riskId` (identificador completo do risco), além de `limit` de 1 a 100. O resultado informa `dueOn` e `daysOverdue` e ordena os atrasos mais antigos primeiro.

O painel oferece o download da fila em `GET /api/governance/control-test-schedules/overdue/export` com os filtros da última consulta. O JSON versionado inclui a data local, os filtros efetivos, a fila ordenada no momento do download e o indicador de truncamento. O download usa as mesmas permissões e o mesmo escopo da consulta.

Quando há mais programações, a resposta inclui `nextCursor`. Use esse valor no parâmetro `cursor`, preservando os filtros e o limite, para seguir a ordenação por competência e identificador. O painel permite avançar ou retornar à primeira página. Cada download usa o cursor da página exibida.

`minOverdueDays` seleciona programações com pelo menos o número de dias corridos de atraso informado, de 1 a 36500. Com `summary=1`, o painel e o JSON mostram a quantidade total do recorte, com contagem e maior atraso por situação do teste vigente. O mínimo e os demais filtros se aplicam antes do resumo e da paginação.

### Recorrência de testes

Uma recorrência usa uma programação-base aprovada do mesmo risco e controle. O responsável propõe um intervalo de 1, 3, 6 ou 12 meses e uma última competência dentro dos cinco anos posteriores à base. O revisor designado avalia a proposta. O cadastro preserva a autoria, a justificativa e a decisão. Intervalos de regras pendentes ou aprovadas para o mesmo controle e risco não podem se sobrepor.

`GET /api/governance/control-test-recurrences/export` baixa as regras da filial em JSON versionado. O arquivo contém `schemaVersion`, `recurrences` e `truncated`, com as mesmas permissões e o limite de 100 regras da consulta original. Inclui a competência-base, a cadência, a referência da evidência, a autoria e a decisão de revisão.

A consulta e a exportação aceitam `riskId` e `controlCode` exatos, combináveis com a situação. `limit` aceita de 1 a 100 regras e habilita `total`, a contagem exata antes do cursor, e `nextCursor`. Envie esse cursor com os mesmos filtros para continuar. O painel exibe até 50 recorrências por página e baixa a página consultada.

A consulta e a exportação aceitam `status=PENDING|APPROVED|REJECTED`. O filtro é aplicado antes do limite de 100 regras da filial. Quando uma situação é informada, o JSON da exportação inclui o campo `filters.status`.

O cadastro também aceita `intervalMonths` (1, 3, 6 ou 12) e `occurrencePeriod` (`AAAA-MM`). A competência selecionada deve estar alinhada à cadência, ser posterior à base e ficar até a última competência da regra, inclusive. Os filtros são combináveis e se aplicam antes da contagem, do cursor e do limite. Uma regra pode corresponder mesmo quando a programação já foi gerada. Para consultar apenas regras aprovadas, combine com `status=APPROVED` e use a prévia de geração para conferir as programações existentes.

O responsável gera explicitamente uma competência posterior à base e alinhada à cadência. A programação gerada fica pendente para revisão no fluxo existente e guarda o vínculo com a regra. Repetir a geração retorna o mesmo identificador e preserva a trilha da competência, inclusive se a programação tiver sido rejeitada depois. Uma programação manual pendente ou aprovada da mesma competência impede a geração de uma duplicata. A regra não inicia tarefas externas nem cria ocorrências em segundo plano.

O responsável também pode pré-visualizar até 12 competências e confirmar a geração em lote. A consulta mostra as ocorrências alinhadas à cadência como disponíveis, já geradas ou em conflito. A confirmação reavalia o intervalo, mantém as programações existentes e gera apenas as competências ainda disponíveis. As novas programações começam pendentes para revisão.
`GET /api/governance/control-test-recurrences/branch-batch?period=AAAA-MM` antecipa as ocorrências de uma competência para os riscos atribuídos ao responsável na filial. Considera apenas recorrências aprovadas e cuja cadência inclui o mês selecionado. `limit` aceita de 1 a 100, e `cursor` aceita o `nextCursor` da página anterior.

O resumo da prévia totaliza, em texto decimal, as ocorrências a gerar, existentes e em conflito em toda a competência, antes do cursor e do limite. O painel mostra esse resumo ao navegar e baixa a página com os filtros da consulta por `download=1`. A exportação reaplica as permissões e lê a situação vigente.

O `POST` no mesmo caminho recebe `period`, `limit` e `cursor` com chave de idempotência. Ele cria as programações da página selecionada para revisão, reutiliza os vínculos das recorrências já processadas e informa conflitos com outras programações. A geração não aprova testes nem agenda execução em segundo plano.
