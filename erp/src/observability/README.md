# Alertas operacionais

A operação técnica registra sintomas observados na filial com categoria, gravidade, referência única e evidência. As categorias cobrem banco de dados, HTTP, integração e processo. Use identificadores de verificações e registros internos como referências.

A controladoria da mesma filial registra ciência e encerra o alerta com evidência de resolução. O responsável pelas decisões deve ser diferente de quem abriu o alerta. A abertura, a ciência e o encerramento permanecem no histórico. O registro documenta a ocorrência e sua tratativa interna. Notificações automáticas e acionamento externo dependem de integração própria.

O resumo de `GET /api/ops/alerts` conta os alertas abertos ou reconhecidos por categoria, gravidade e idade desde a criação. As faixas são menos de 24 horas, de 24 a menos de 72 horas e a partir de 72 horas. Os filtros opcionais `status`, `category` (`DATABASE`, `HTTP`, `INTEGRATION`, `PROCESS`) e `severity` (`LOW`, `MEDIUM`, `HIGH`, `CRITICAL`) podem ser combinados. Os totais abrangem todo o recorte consultado na filial, incluindo alertas além da página de detalhes. Na consulta de alertas encerrados, o total de pendências é zero.

O painel oferece o download em `GET /api/ops/alerts/export` com os filtros da última consulta. O arquivo JSON versionado usa as mesmas permissões e o mesmo escopo da filial. Inclui a situação selecionada em `filters.status`, ou `null` para todas, a categoria e a gravidade quando selecionadas, o limite de 100 detalhes, a trilha dos alertas listados, os totais exatos do recorte integral e o indicador de truncamento. A exportação consulta os registros vigentes no momento do download.

O filtro `reference` busca um trecho literal da referência sem distinção de maiúsculas. O filtro `ageBand` aceita `UNDER_24H`, `FROM_24H_TO_72H` ou `AT_LEAST_72H`. A fila e o resumo aplicam os filtros antes do limite. A classificação usa a hora de cada consulta, inclusive no download.

Quando há mais alertas, a fila retorna `nextCursor`, o UUID do último alerta da página. Use esse valor em `cursor` com os mesmos filtros e `limit` (de 1 a 100, padrão 100). A posição usa o instante de registro e o UUID no banco, inclusive em caso de empate. O painel exporta a página exibida e o resumo continua abrangendo todo o recorte.

O histórico de cada alerta oferece um dossiê JSON por `GET /api/ops/alerts/:id/export`. O arquivo inclui a situação vigente, as referências de evidência e o histórico de ciência e encerramento, com as mesmas permissões e o mesmo escopo da consulta. O identificador permite baixar um alerta mesmo quando ele está fora da página de detalhes mais recentes.

O detector HTTP observa respostas de operações autenticadas por filial em janelas fixas de cinco minutos por instância. A amostra inclui respostas 2xx, 3xx e 5xx e exclui as rotas de sessão e de operação técnica. Um alerta interno de gravidade alta exige ao menos dez respostas, cinco falhas 5xx e uma proporção de falhas de pelo menos 20%. A referência da janela é única por filial e impede registros duplicados ao reiniciar o processo ou operar mais de uma instância. A evidência guarda a janela e as contagens agregadas. Se a gravação falhar, a próxima tentativa só ocorre após 30 segundos em uma nova resposta elegível da mesma janela. A análise não acumula tráfego entre instâncias ou após reinício.

## Alertas de integração

A cada minuto, a operação técnica verifica evidências persistidas por até sete dias. A revisão exigida na conferência de uma pré-entrada de NF-e de homologação, a rejeição independente de um lote de importação cadastral e uma conferência do estoque inicial com divergências nos movimentos de abertura geram alertas internos de gravidade média. Entregas parciais sem divergência, lotes cadastrais aprovados e conferências com todos os movimentos correspondentes ficam fora do detector. O alerta registra apenas o identificador interno da origem e um resumo fixo. Chaves fiscais, dados de participantes, motivos de rejeição e detalhes dos movimentos de estoque permanecem nas respectivas origens.

A varredura prioriza ocorrências mais antigas entre as ainda sem alerta e registra até 250 por rodada. A referência única por empresa e filial mantém um alerta por evidência entre instâncias, após reinício e após o encerramento do alerta. Indisponibilidades inferiores à janela de sete dias permitem reprocessamento na próxima varredura. A capacidade depende do volume acumulado. A telemetria de conectores externos depende de suas integrações.

A operação técnica e a controladoria podem consultar a cobertura dos detectores da filial em `GET /api/ops/alerts/integration-coverage`. A janela padrão é de sete dias. Os filtros opcionais `from` e `to` devem ser informados juntos no formato `AAAA-MM-DD` para consultar até 31 dias, incluindo as duas datas no fuso da filial. Nesse caso, `calendar` registra as datas e o fuso aplicados, e o limite superior em UTC é a meia-noite posterior à data final. A rota `/export` aceita o mesmo recorte. O relatório informa por fonte as contagens exatas de evidências elegíveis, alertas já registrados e evidências que ainda aguardam registro. A contagem inclui alertas reconhecidos e encerrados e omite os identificadores individuais e os detalhes de origem.

A operação técnica pode acionar `POST /api/ops/alerts/integration-coverage/scan` para varrer imediatamente as evidências da filial autenticada. A solicitação usa a mesma janela, prioridade e deduplicação da varredura automática. O retorno agrega a quantidade de alertas efetivamente criados em `created` e o limite por execução em `batchLimit`.

Ao selecionar `detailSource` (`NFE_PREVIEW`, `MASTER_IMPORT` ou `OPENING_STOCK_RECONCILIATION`) ou `detailStatus` (`PENDING` ou `MATERIALIZED`), a consulta e o JSON incluem até 100 referências internas, datas das evidências e o identificador do alerta registrado, quando disponível. O painel oferece acesso ao dossiê do alerta. Os totais por fonte seguem incluindo todas as evidências do período da filial.

O filtro `detailReference` busca a referência interna completa exibida na tabela, com prefixo da origem e UUID, antes do limite de 100 registros. Pode ser usado sozinho ou com fonte e situação e integra os mesmos filtros na exportação JSON. A busca aceita diferenças entre maiúsculas e minúsculas e preserva os totais da filial no período selecionado.

O detalhamento aceita `limit` de 1 a 100. Quando houver mais evidências, envie `detail.nextCursor` como `detailCursor` na próxima consulta e mantenha o período e os filtros. O painel oferece navegação para o início e para a próxima página. A exportação JSON inclui a página selecionada e os totais de todo o período da filial.

## Histórico de métricas

O histórico operacional registra contagens de respostas HTTP autenticadas por empresa, filial e janela UTC de cinco minutos. As respostas 4xx e 5xx têm contadores próprios. Rotas de sessão e operação ficam fora da coleta. Os registros guardam somente os limites da janela, a chave de agrupamento, os contadores e um identificador técnico da instância. A consulta é restrita ao perfil técnico ou à controladoria da filial.

Cada instância consolida as contagens em memória e grava os valores cumulativos a cada 15 segundos, além de tentar uma última gravação no desligamento normal. Uma tentativa repetida atualiza o mesmo contador, e a consulta combina as amostras registradas por todas as instâncias. Eventos ainda em memória podem ser perdidos em desligamentos abruptos ou indisponibilidades prolongadas. `ERP_METRICS_RETENTION_DAYS` define a retenção e o limite da consulta entre um e 30 dias, com padrão de sete dias. O relatório conta intervalos sem amostras e identifica separadamente a janela parcial em andamento. A limpeza periódica remove em lotes os registros anteriores à janela de retenção.

`GET /api/ops/metrics/history` inclui em `completeTotals` as contagens exatas de respostas e erros gravados em intervalos completos, além do número de intervalos completos com erro 5xx. Os contadores de respostas e erros são textos decimais. A janela em curso aparece separadamente na cobertura e na lista de amostras.

O campo `failureStreaks` reúne intervalos completos consecutivos com pelo menos uma resposta 5xx. Uma janela sem amostra ou com zero erros 5xx interrompe a sequência. A janela parcial fica fora da apuração. O painel e o JSON mostram o total do recorte e até 20 sequências recentes, com início inclusivo, término exclusivo, quantidade de intervalos e contagens exatas de respostas e erros.

O campo `coverageGaps` reúne períodos de intervalos completos consecutivos sem amostras persistidas. Inclui `count`, até os 20 períodos mais recentes em `recent`, `truncated` e o maior período em `longest` (nulo se a cobertura for completa), com preferência pelo mais recente em caso de empate. Cada período tem início inclusivo, término exclusivo e quantidade de intervalos. A janela parcial tem cobertura própria. A presença de amostra depende do tráfego observado e da persistência das contagens da filial.

O campo `trafficPeaks` indica o intervalo completo com mais respostas (`busiest`) e o de maior proporção de respostas 5xx (`highestServerErrorRate`). Empates favorecem o intervalo mais recente. Cada resultado é nulo quando não há amostra correspondente no período. O painel e a exportação mostram os contadores exatos do intervalo selecionado.

O painel baixa o recorte consultado em `GET /api/ops/metrics/history/export?hours=…`. O JSON usa `schemaVersion: 1` e reúne cobertura, totais e amostras com as mesmas permissões e limites da consulta. As contagens refletem os dados persistidos no momento do download.
