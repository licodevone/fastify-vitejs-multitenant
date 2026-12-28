# Registro de pedidos de privacidade

O registro interno usa um UUID aleatório do processo externo, tipo de pedido e datas declaradas. A equipe de atendimento, o encarregado que atesta a verificação, o responsável pela decisão e o responsável pelo encerramento usam perfis e identidades distintos. Cada etapa tem sua própria referência opaca de evidência. O registro leva ao processo controlado que guarda a evidência, sem copiar seu conteúdo.

O piloto guarda tipos operacionais de pedido, resultado da verificação e decisão. Uma verificação sem êxito só permite registrar indeferimento neste fluxo. A data-alvo é opcional, informada pela equipe e não representa prazo calculado pelo sistema. O encerramento posterior à data-alvo pode ser registrado para preservar o ocorrido.

Ao preencher referências opacas, use os identificadores de um processo externo e evite derivá-los de CPF, número de documento, e-mail ou outro identificador pessoal. A aplicação deve permitir somente os campos tipados, inclusive na camada de idempotência. A identificação real e os documentos ficam nos sistemas autorizados da organização.

O registro interno não executa divulgações, exclusões ou notificações. A decisão e suas consequências são tratadas fora deste módulo pelos responsáveis identificados. Nenhum estado é evidência isolada de cumprimento de prazo ou de obrigação legal.

`createPrivacyRequest` e `actOnPrivacyRequest` devem receber um cliente PostgreSQL vinculado a uma transação. `getPrivacyRequest` inclui a trilha e `listPrivacyRequests` apresenta os últimos 100 registros da filial. A migração `027-privacy-requests.sql` depende de empresas e filiais.

`GET /api/privacy/requests` aceita o filtro opcional `status` com `RECEIVED`, `VERIFIED`, `VERIFICATION_FAILED`, `DECIDED` ou `CLOSED`. O filtro opcional `requestType` aceita os tipos do cadastro, como `ACCESS` e `ERASURE`. Os filtros podem ser combinados e incidem antes do limite de 100 registros da filial.

`requestId` localiza o UUID interno da solicitação exibido no histórico. `targetFrom` e `targetTo` filtram as datas-alvo atribuídas pela equipe, com limites inclusivos e independentes em `AAAA-MM-DD`. Ao informar um limite, o recorte inclui apenas pedidos com data-alvo atribuída. Os mesmos filtros estão disponíveis na exportação.

`GET /api/privacy/requests/export` gera um JSON versionado com os mesmos filtros e permissões. O arquivo contém apenas o identificador interno, tipo, situação, datas e situação do prazo atribuído. O indicador `truncated` sinaliza quando o recorte excede 100 solicitações.

Com `summary=1`, a consulta e o download incluem `summary` com contagens em texto por situação da solicitação e da data-alvo interna. As contagens consideram todo o recorte filtrado da filial, inclusive registros fora da página.

Use `stageSummary=1` para consultar as solicitações abertas de todo o recorte por etapa, com contagem total, contagem com idade calculada, contagem em atraso e mínimo, máximo e média em dias completos. A idade segue a data local da filial e também aparece por solicitação. Etapas com data efetiva futura entram no total, e as estatísticas de dias usam somente idades calculadas. A lista e o JSON mantêm o resumo entre páginas enquanto o recorte se mantiver estável.

`closedFrom` e `closedTo` filtram pela data efetiva de encerramento e aceitam limites inclusivos em `AAAA-MM-DD`. Qualquer limite exclui solicitações em aberto. O painel e o JSON aplicam esse filtro ao resumo e às páginas.

Use `resolution=1` para consultar os dias corridos entre recebimento e encerramento, com mínimo, máximo, média em dias completos e contagens por tipo de solicitação. O resumo distingue encerramentos até a data-alvo atribuída, após essa data e sem data-alvo. `minResolutionDays` seleciona apenas as solicitações encerradas com pelo menos o número de dias informado e ativa o detalhamento. Os totais respeitam todos os filtros antes da paginação. Solicitações abertas têm tempo de encerramento nulo.

`receivedFrom` e `receivedTo` filtram a data registrada de recebimento em um intervalo inclusivo. O painel e o JSON combinam esse recorte com etapa, tipo, prazos e os demais filtros antes do resumo e da paginação.

O painel pagina por data de registro e UUID. A lista e a exportação aceitam `limit` de 1 a 100 e `cursor` com o UUID devolvido em `nextCursor`. Ao usar paginação, o total textual cobre todo o recorte antes do cursor. O JSON contém somente os metadados da página. Consultas existentes sem esses parâmetros conservam a ordenação por atualização.

`GET /api/privacy/requests/:id/export` baixa a trilha individual da filial em JSON. A exportação inclui as transições, as datas efetivas e os dias corridos entre etapas. Após o encerramento, inclui o tempo total e, quando houver data-alvo, a diferença em dias entre o encerramento e essa data. Valor negativo indica encerramento antecipado. O arquivo omite identidades de operadores e referências externas ou de evidência.

O filtro `targetStatus` aplica antes do limite a classificação operacional da data-alvo atribuída. Para pedidos abertos, `OVERDUE`, `DUE_TODAY` e `UPCOMING` usam a data local da filial no momento da consulta. Para encerrados, `CLOSED_ON_TARGET` inclui encerramento até a data-alvo inclusive e `CLOSED_AFTER_TARGET` indica encerramento posterior. `NO_TARGET` reúne pedidos sem data-alvo, inclusive encerrados.

`stageAge=1` acrescenta `stageAgeDays` à lista e ao JSON. O painel usa a data local da filial e conta os dias corridos desde a data efetiva do recebimento, da verificação ou da decisão, conforme a última etapa registrada. Solicitações encerradas ou com etapa efetiva futura têm `null`. `minStageDays` inclui a contagem e filtra, antes da paginação, os pedidos abertos com pelo menos o número de dias informado na etapa atual.
