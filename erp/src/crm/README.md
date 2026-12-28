# CRM de oportunidades

A oportunidade registra cliente cadastrado, título, estimativa opcional e moeda. O agente comercial cria, qualifica e leva a oportunidade a proposta. A gerência marca resultado ganho ou perdido e pode vincular um pedido de venda. A pessoa que criou a oportunidade não pode encerrá-la ou vincular pedidos com outro perfil. Cada transição gravada acrescenta ator, motivo, estados e referência de venda na trilha.

O vínculo é opcional no ganho e pode ser acrescentado depois. Exige pedido disponível da mesma filial e identidade cadastral de cliente igual à da oportunidade. Pedidos com nome livre permanecem disponíveis nas próprias vendas. O vínculo do CRM depende de um identificador mestre preservado no pedido. Um pedido só pode ser vinculado a uma oportunidade.

A oportunidade é um registro comercial interno. Um pedido ligado pode sofrer alterações no domínio de vendas, cujo estado deve ser consultado naquele domínio.

`createOpportunity` e `actOnOpportunity` devem receber um cliente PostgreSQL em transação. `getOpportunity` devolve a trilha. `listOpportunities` e `listEligibleSalesOrders` ficam limitadas às 100 ocorrências mais recentes no âmbito da filial. A migração `015-crm.sql` depende do cadastro mestre e das vendas.

O pipeline permite filtrar as oportunidades por situação antes de aplicar o limite. Envie `status` em `GET /api/crm/opportunities` com um dos valores `OPEN`, `QUALIFIED`, `PROPOSAL`, `WON` ou `LOST`. Omita o filtro para consultar todas as situações. Valores inválidos retornam HTTP 400 com o código `INVALID_CRM_OPPORTUNITY_STATUS`.

`GET /api/crm/opportunities` também aceita `currency` e o UUID do cliente em `partnerId`. O resumo inclui todas as oportunidades do recorte por etapa e moeda, com contagens de registros, estimativas ausentes e vendas vinculadas, além da soma exata das estimativas em unidades monetárias mínimas. Valores e contagens usam textos decimais. A tabela detalha as 100 oportunidades mais recentes.

`GET /api/crm/opportunities/export` baixa o recorte e o resumo em JSON versionado. A exportação aplica os mesmos filtros, as permissões do CRM e o escopo de empresa e filial da listagem. O arquivo inclui os filtros efetivos e indica em `truncated` quando há mais de 100 oportunidades no recorte.

Envie `limit` de 1 a 100 para navegar por páginas. Quando houver mais linhas, use `nextCursor` como `cursor` com os mesmos filtros. A ordem usa a última atualização e o UUID em ordem decrescente. Alterações durante a navegação podem mover oportunidades entre páginas. O painel e a exportação mantêm o resumo de todo o recorte em cada página.

Use `minStageDays` de 0 a 3650 para localizar oportunidades em aberto, qualificadas ou em proposta há pelo menos esse número de dias completos. A idade começa na última entrada na etapa atual. Para uma oportunidade aberta sem evento, usa a data de criação. O painel e o JSON mostram os dias por oportunidade e a maior idade por etapa e moeda, calculada antes do cursor.

## Contatos comerciais

Os perfis de CRM consultam contatos da filial e podem filtrar a lista pelo cliente cadastrado. O agente registra nome profissional, função opcional e e-mail profissional opcional. Use dados sintéticos na demonstração, como endereços de exemplo. A vinculação exige um cliente ativo da empresa.

`GET /api/crm/contacts` aceita `status=ALL` (padrão), `ACTIVE` ou `INACTIVE`, o UUID do cliente em `partnerId` e um trecho literal do nome profissional em `name`, com até 120 caracteres e sem distinção de maiúsculas. Os filtros são combináveis e aplicados antes da paginação. O limite padrão é 50. Envie `limit` de 1 a 100 para definir o tamanho da página e receber em `total` a contagem do recorte completo como texto decimal. Para avançar, reenvie os mesmos parâmetros com o `nextCursor` em `cursor`. O painel disponibiliza os três filtros.

`GET /api/crm/contacts/export` baixa os metadados da página em JSON versionado com as mesmas permissões, filtros, paginação e contagem da consulta. O arquivo inclui `filters`, `nextCursor` e registros com os identificadores do contato e do cliente, situação ativa, versão e datas de cadastro e atualização. Quando aplicável, `filters.nameSearchApplied` sinaliza o uso da busca por nome. O termo digitado e os dados profissionais do contato ficam fora do arquivo.

O agente revisa os dados da versão atual. A gerência pode desativar ou reativar o contato informando a versão e a justificativa. Reativar exige que o cliente continue ativo. Cada alteração preserva a autoria, a data, a justificativa e os nomes dos campos alterados no histórico, sem copiar os valores anteriores desses campos. O histórico de detalhe mostra até os últimos 100 eventos.

As funções de gravação devem ser executadas dentro de uma transação. O módulo guarda referências comerciais e não executa envios ou campanhas.

## Cotações comerciais

`GET /api/crm/quotations` aceita `status=DRAFT|SUBMITTED|APPROVED|REJECTED`. O filtro pode ser combinado com `opportunityId` e é aplicado antes do limite de 100 registros, no escopo da filial. Sem `status`, a consulta inclui todas as situações.

`GET /api/crm/quotations/export` baixa o cadastro em JSON com os mesmos filtros e permissões da consulta. O arquivo inclui a versão do esquema, os filtros aplicados e o indicador de truncamento. O painel usa o filtro da última consulta concluída para gerar o link.

Uma oportunidade em andamento pode receber uma cotação na moeda registrada. O agente comercial cria um rascunho com produtos ativos, quantidades e preços expressos em unidades monetárias mínimas. O cálculo usa aritmética inteira e devolve valores como texto para preservar a precisão. Cada revisão grava uma cópia do cliente, das linhas e dos totais.

O agente submete a versão atual e a gerência aprova ou rejeita com justificativa. Um rascunho, uma aprovação ou uma rejeição pode originar outra revisão. A decisão fica vinculada à revisão original. As gravações ocorrem em uma transação, com versão esperada para impedir mudanças concorrentes.

O detalhe preserva as últimas 100 revisões e ações para consulta. O perfil de vendas pode converter uma cotação aprovada em um pedido em rascunho na mesma filial, usando versão e justificativa explícitas. Um vínculo imutável registra cotação, revisão, decisão de aprovação, pedido e autoria. O fluxo normal de vendas mantém a responsabilidade do vendedor e a confirmação comercial.

O painel baixa o dossiê de cada revisão por `GET /api/crm/quotations/:id/revisions/:revision/export`. O JSON versionado reúne o cliente e os preços gravados, a autoria, o histórico da revisão escolhida e o vínculo comercial quando a venda foi criada a partir daquela revisão. O identificador da revisão permite consultar registros anteriores às 100 revisões mostradas no detalhe. O download mantém as permissões e o escopo da consulta da cotação.

A conversão verifica cliente e produtos ativos e copia preços positivos e quantidades da revisão aprovada na moeda original. Cotações cujo total excede a precisão suportada pelo pedido exigem uma revisão comercial. Apenas uma conversão por cotação é permitida, e sua execução preserva o estoque e o razão.

`GET /api/crm/quotations/sale-readiness` mostra ao vendedor da filial quais cotações aprovadas estão prontas, bloqueadas ou convertidas. O filtro `status=READY|BLOCKED|CONVERTED` é aplicado antes do limite de 100 registros e os totais abrangem toda a filial. A consulta identifica oportunidade perdida ou vinculada a pedido, cliente ou produtos indisponíveis e valores incompatíveis com o pedido. Uma cotação convertida exibe a revisão efetivamente usada e o vínculo registrado. `download=1` retorna o mesmo relatório em JSON. A conversão revalida os requisitos no momento de criar o pedido.

A fila também aceita `partnerId` e `opportunityId` como UUIDs. O resumo totaliza todas as situações para o cliente e a oportunidade selecionados. Com `limit` de 1 a 100 ou `cursor`, `filteredCount` conta as cotações na situação selecionada antes da paginação. Use `nextCursor` com os mesmos filtros para obter a próxima página. O JSON preserva o recorte da página.

## Atendimento comercial

O agente pode abrir um atendimento para um cliente ativo e vincular opcionalmente um pedido da mesma filial e cliente. O protocolo guarda a identificação do cliente na abertura. A consulta de pedidos elegíveis exclui pedidos cancelados e clientes inativos.

O agente inicia o atendimento e registra a resolução. A gerência encerra após conferir a resolução e pode reabrir o chamado para novo tratamento. O encerramento exige uma identidade diferente de quem abriu ou resolveu o protocolo. Cada mudança recebe a versão esperada e registra autor, estado, data e justificativa no histórico. Chamados abertos permanecem disponíveis para resolução após a desativação do cliente. O módulo registra o atendimento interno e preserva o estado do pedido comercial.

`GET /api/crm/service-tickets/export` baixa a lista interna em JSON versionado. A consulta e o download aceitam filtros combináveis por situação (`status`), cliente (`partnerId`), UUID exato do chamado (`ticketId`), UUID exato do pedido de venda (`salesOrderId`) e trecho literal do assunto (`subject`, sem distinção de maiúsculas). Os filtros incidem antes do limite de 100 chamados. O arquivo inclui os filtros da última consulta concluída no painel, os mesmos campos da lista e a indicação de truncamento. O download usa as permissões, o escopo de empresa e filial e a ordenação da consulta.

O painel usa `limit` de 1 a 100 e ordena por data de abertura e UUID, em ordem decrescente. Envie o UUID retornado em `nextCursor` como `cursor` junto aos mesmos filtros para avançar. O `total` em texto conta todo o recorte antes da paginação. A posição do cursor continua válida se a situação do chamado mudar.

`GET /api/crm/service-tickets/:id/history/export` baixa o histórico interno em JSON versionado com identificação do chamado, situação, eventos e indicador de truncamento. A consulta exporta até os 100 eventos mais recentes em ordem decrescente de versão e exige as mesmas permissões e o mesmo escopo de empresa e filial do detalhe. O arquivo inclui as justificativas dos eventos e limita os campos do chamado ao identificador e à situação.

`GET /api/crm/service-tickets/:id/dossier/export` baixa o dossiê interno em JSON versionado para agentes e gerentes da filial. O arquivo reúne a versão e a situação do chamado, as referências ao cliente e ao pedido, a meta de prazo fixada na abertura, o histórico de decisões, os escalonamentos com referência de evidência e a ciência da gerência. A consulta usa a mesma visão do banco para todos os registros e limita o histórico e os escalonamentos aos 100 registros mais recentes de cada tipo, com indicadores de truncamento separados. O botão fica em **Descrição e histórico** no painel de atendimento.

### Nível de serviço

A gerência publica uma meta de resolução por filial, em minutos corridos, com justificativa e versão esperada. A próxima abertura guarda a revisão vigente e calcula seu prazo a partir do horário registrado no banco. Fins de semana e feriados contam como tempo corrido. O cálculo usa instantes absolutos, e o fuso usado para mostrar a data pode ser escolhido pela interface.

O chamado indica prazo em curso, atraso, meta cumprida ou meta descumprida. A resolução interrompe a medição, e a reabertura volta a usar o prazo original. A revisão da política vale para aberturas futuras. Chamados anteriores à primeira política permanecem sem meta.

`GET /api/crm/service-levels` e `GET /api/crm/service-levels/export` aceitam `status=CURRENT` para a revisão mais recente da filial ou `status=HISTORICAL` para as anteriores. O filtro é aplicado antes do limite de 100 revisões. O JSON versionado inclui `filters.status` quando selecionado, mantém versão, prazo, autoria, data e justificativa e sinaliza quando há revisões adicionais.

A fila interna para agente e gerência usa o instante da consulta no banco para separar chamados vencidos, próximos do prazo, dentro da meta e sem meta. O horizonte de vencimento próximo é configurável entre 1 minuto e 7 dias, com padrão de 24 horas. A fila inclui chamados resolvidos ou encerrados cuja resolução registrada excedeu o prazo original. Um chamado reaberto volta à fila de atendimento pelo prazo original.

A consulta prioriza os chamados vencidos pelo prazo mais antigo, seguidos pelos próximos do prazo, dentro da meta, sem meta e resolvidos fora do prazo. Os totais representam toda a filial, inclusive quando a tabela foi filtrada e limitada às primeiras 100 linhas.

`GET /api/crm/service-tickets/sla-queue` exibe até 100 chamados por página para agentes e gerentes da filial. Quando houver mais chamados, envie `nextCursor` como `cursor` com a mesma faixa (`bucket`) e o mesmo horizonte (`soonMinutes`). O cursor preserva o instante de classificação e a ordem por faixa, prazo ou resolução, abertura e UUID. Chamados abertos após aquele instante entram na próxima consulta iniciada da primeira página. A fila usa a situação atual do chamado, portanto resoluções e reaberturas durante a navegação podem mudar sua posição.

`GET /api/crm/service-tickets/sla-queue/export` baixa o JSON versionado da página com os mesmos filtros e cursor, quando presente. Totais das faixas e linhas da página são calculados juntos no momento do download.

Use `partnerId` para consultar um cliente pelo UUID completo. O painel e a exportação aplicam o filtro antes dos totais por faixa e da paginação. A resposta inclui o UUID normalizado quando informado. Envie o mesmo UUID ao continuar com `nextCursor`.

### Ciclos de resolução

`GET /api/crm/service-tickets/:id/sla-cycles` consulta a abertura inicial e os ciclos iniciados por reaberturas. O painel mostra o prazo original e a resolução e encerramento disponíveis por ciclo. A reabertura mantém a política e o prazo originais. O horário da resolução atual vem do estado do chamado quando está disponível. Os ciclos anteriores usam o horário do evento registrado. O resultado distingue ausência de meta, prazo em andamento, atraso, resolução no prazo ou fora dele e horário indisponível. O JSON versionado preserva a fonte do horário e limita o detalhe aos 100 ciclos mais recentes, com total e indicação de truncamento. Use `?download=1` para baixar o JSON. Agentes e gerentes consultam apenas seus chamados da filial.

### Escalonamento interno

O agente pode registrar um escalonamento com evidência e justificativa quando um chamado em aberto ou em atendimento ultrapassa seu prazo original. O registro guarda o prazo, a versão do chamado e o ciclo de atendimento. Cada ciclo comporta um escalonamento. Uma reabertura permite novo registro quando o prazo original já venceu.

A gerência registra ciência com parecer, inclusive após o encerramento do chamado, por identidade distinta de quem escalonou. O histórico imutável do escalonamento fica separado do histórico de mudanças de estado do chamado. O registro é consultado internamente pela filial.

`GET /api/crm/service-tickets/escalation-queue` lista até 100 escalonamentos da filial para agentes e gerentes. A consulta inicia com ciência pendente, ordenada pelo prazo original, e aceita `status=PENDING|ACKNOWLEDGED|ALL`. `ownership=MINE` filtra pela autoria do escalonamento ou da ciência da identidade autenticada. `ownership=BRANCH` é o padrão. O chamado encerrado permanece na fila enquanto o escalonamento aguarda ciência. A gerência pode registrar ciência pela mesma ação do histórico individual. A fila inclui a referência de evidência e sinaliza resultados truncados.

`GET /api/crm/service-tickets/escalation-queue/summary` usa os mesmos perfis e filtros da fila, com `status=ALL` por padrão. Agrupa por quem registrou o escalonamento e retorna contagens exatas como texto em `owners` e `totals`, incluindo pendências em chamados encerrados. As contagens incluem todos os escalonamentos do recorte, mesmo quando a lista exibe apenas os primeiros 100.

A fila, o resumo e a exportação aceitam `ticketId` com o UUID exato do chamado e `evidenceReference` com um trecho literal da referência interna, sem distinção de maiúsculas. Os filtros são combináveis com ciência e responsabilidade, atuam antes do limite e aparecem no objeto `filters` quando utilizados.

`GET /api/crm/service-tickets/escalation-queue/export` baixa a fila em JSON versionado, com as mesmas permissões, filtros e limites da consulta. A lista e o resumo usam o mesmo recorte e a mesma visão do banco. O arquivo inclui a situação de ciência, a responsabilidade e a indicação de truncamento. O painel usa os filtros da última consulta exibida e obtém os dados vigentes no momento do download.

Lista, resumo e JSON aceitam `cycleStatus=CURRENT|PREVIOUS`. Um escalonamento passa a pertencer a um ciclo anterior quando o chamado é reaberto, mesmo que o ciclo anterior ainda aguarde ciência. O painel identifica o ciclo em cada linha.

Use `timing=1` para incluir `waitingMinutes`, em minutos corridos completos desde o escalonamento até a ciência ou até a consulta. O filtro `minPendingMinutes` aceita de 0 a 525600 minutos e seleciona apenas escalonamentos ainda pendentes que atingiram a espera informada, inclusive em chamados encerrados ou ciclos anteriores. O filtro é aplicado antes do limite da lista e dos totais por autor e também inclui o tempo de espera na exportação.

### Portal de acompanhamento

O portal usa a identidade sintética dedicada de cada filial. A gerência comercial vincula a identidade a um cliente ativo do cadastro da empresa e pode remover o vínculo. A versão esperada e a justificativa são registradas em uma trilha de alterações imutável. O portal resolve a concessão no servidor a cada consulta, inclusive em sessões já abertas.

A consulta mostra até 100 chamados e 100 pedidos confirmados ou expedidos, com filtro de cliente e filial. Os chamados mostram assunto, situação e prazo disponível. Use assuntos apropriados para leitura pelo cliente. Descrições, comentários de atendimento, autoria interna e rascunhos de pedidos ficam fora da consulta. O piloto usa a autenticação de demonstração e depende de gestão de identidade externa para uma implantação real.

Pedidos e chamados têm paginação independente no painel. Em `GET /api/customer-portal`, use `nextOrdersCursor` como `ordersCursor` e `nextTicketsCursor` como `ticketsCursor` para avançar na lista correspondente. O parâmetro opcional `limit` define de 1 a 100 registros por lista. A ordenação é por atualização e UUID decrescentes. A API valida os cursores no vínculo vigente da filial e no mesmo tipo de registro. A atualização de um registro pode mudar sua posição na lista.

O detalhe de expedição em `GET /api/customer-portal/orders/:id` revalida a concessão a cada consulta e mostra a data da última expedição registrada e as quantidades pedidas, expedidas e a expedir por SKU. As quantidades são textos inteiros. O detalhe usa o mesmo escopo da lista e omite lotes, posições, reservas e dados contábeis. A expedição representa a saída registrada no ERP.
