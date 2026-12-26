# Alertas operacionais

A operação técnica registra sintomas observados na filial com categoria, gravidade, referência única e evidência. As categorias cobrem banco de dados, HTTP, integração e processo. Use identificadores de verificações e registros internos como referências.

A controladoria da mesma filial registra ciência e encerra o alerta com evidência de resolução. O responsável pelas decisões deve ser diferente de quem abriu o alerta. A abertura, a ciência e o encerramento permanecem no histórico. O registro documenta a ocorrência e sua tratativa interna. Notificações automáticas e acionamento externo dependem de integração própria.

O resumo de `GET /api/ops/alerts` conta os alertas abertos ou reconhecidos por categoria, gravidade e idade desde a criação. As faixas são menos de 24 horas, de 24 a menos de 72 horas e a partir de 72 horas. Os filtros opcionais `status`, `category` (`DATABASE`, `HTTP`, `INTEGRATION`, `PROCESS`) e `severity` (`LOW`, `MEDIUM`, `HIGH`, `CRITICAL`) podem ser combinados. Os totais abrangem todo o recorte consultado na filial, incluindo alertas além da página de detalhes. Na consulta de alertas encerrados, o total de pendências é zero.

O painel oferece o download em `GET /api/ops/alerts/export` com os filtros da última consulta. O arquivo JSON versionado usa as mesmas permissões e o mesmo escopo da filial. Inclui a situação selecionada em `filters.status`, ou `null` para todas, a categoria e a gravidade quando selecionadas, o limite de 100 detalhes, a trilha dos alertas listados, os totais exatos do recorte integral e o indicador de truncamento. A exportação consulta os registros vigentes no momento do download.

O histórico de cada alerta oferece um dossiê JSON por `GET /api/ops/alerts/:id/export`. O arquivo inclui a situação vigente, as referências de evidência e o histórico de ciência e encerramento, com as mesmas permissões e o mesmo escopo da consulta. O identificador permite baixar um alerta mesmo quando ele está fora da página de detalhes mais recentes.

O detector HTTP observa respostas de operações autenticadas por filial em janelas fixas de cinco minutos por instância. A amostra inclui respostas 2xx, 3xx e 5xx e exclui as rotas de sessão e de operação técnica. Um alerta interno de gravidade alta exige ao menos dez respostas, cinco falhas 5xx e uma proporção de falhas de pelo menos 20%. A referência da janela é única por filial e impede registros duplicados ao reiniciar o processo ou operar mais de uma instância. A evidência guarda a janela e as contagens agregadas. Se a gravação falhar, a próxima tentativa só ocorre após 30 segundos em uma nova resposta elegível da mesma janela. A análise não acumula tráfego entre instâncias ou após reinício.

## Alertas de integração

A cada minuto, a operação técnica verifica evidências persistidas por até sete dias. A revisão exigida na conferência de uma pré-entrada de NF-e de homologação, a rejeição independente de um lote de importação cadastral e uma conferência do estoque inicial com divergências nos movimentos de abertura geram alertas internos de gravidade média. Entregas parciais sem divergência, lotes cadastrais aprovados e conferências com todos os movimentos correspondentes ficam fora do detector. O alerta registra apenas o identificador interno da origem e um resumo fixo. Chaves fiscais, dados de participantes, motivos de rejeição e detalhes dos movimentos de estoque permanecem nas respectivas origens.

A varredura prioriza ocorrências mais antigas entre as ainda sem alerta e registra até 250 por rodada. A referência única por empresa e filial mantém um alerta por evidência entre instâncias, após reinício e após o encerramento do alerta. Indisponibilidades inferiores à janela de sete dias permitem reprocessamento na próxima varredura. A capacidade depende do volume acumulado. A telemetria de conectores externos depende de suas integrações.

A operação técnica e a controladoria podem consultar a cobertura dos detectores da filial em `GET /api/ops/alerts/integration-coverage`. Os limites `from` e `to` mostram a janela de sete dias usada na consulta. O relatório informa por fonte as contagens exatas de evidências elegíveis, alertas já registrados e evidências que ainda aguardam registro. A contagem inclui alertas reconhecidos e encerrados e omite os identificadores individuais e os detalhes de origem.

A operação técnica pode acionar `POST /api/ops/alerts/integration-coverage/scan` para varrer imediatamente as evidências da filial autenticada. A solicitação usa a mesma janela, prioridade e deduplicação da varredura automática. O retorno agrega a quantidade de alertas efetivamente criados em `created` e o limite por execução em `batchLimit`.

## Histórico de métricas

O histórico operacional registra contagens de respostas HTTP autenticadas por empresa, filial e janela UTC de cinco minutos. As respostas 4xx e 5xx têm contadores próprios. Rotas de sessão e operação ficam fora da coleta. Os registros guardam somente os limites da janela, a chave de agrupamento, os contadores e um identificador técnico da instância. A consulta é restrita ao perfil técnico ou à controladoria da filial.

Cada instância consolida as contagens em memória e grava os valores cumulativos a cada 15 segundos, além de tentar uma última gravação no desligamento normal. Uma tentativa repetida atualiza o mesmo contador, e a consulta combina as amostras registradas por todas as instâncias. Eventos ainda em memória podem ser perdidos em desligamentos abruptos ou indisponibilidades prolongadas. A consulta cobre até 168 horas e omite janelas sem amostras. A limpeza periódica remove lotes de registros com mais de sete dias.
