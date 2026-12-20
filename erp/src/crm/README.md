# CRM de oportunidades

A oportunidade registra cliente cadastrado, título, estimativa opcional e moeda. O agente comercial cria, qualifica e leva a oportunidade a proposta. A gerência marca resultado ganho ou perdido e pode vincular um pedido de venda. A pessoa que criou a oportunidade não pode encerrá-la ou vincular pedidos com outro perfil. Cada transição gravada acrescenta ator, motivo, estados e referência de venda na trilha.

O vínculo é opcional no ganho e pode ser acrescentado depois. Exige pedido disponível da mesma filial e identidade cadastral de cliente igual à da oportunidade. Pedidos com nome livre permanecem disponíveis nas próprias vendas. O vínculo do CRM depende de um identificador mestre preservado no pedido. Um pedido só pode ser vinculado a uma oportunidade.

A oportunidade é um registro comercial interno. Um pedido ligado pode sofrer alterações no domínio de vendas, cujo estado deve ser consultado naquele domínio.

`createOpportunity` e `actOnOpportunity` devem receber um cliente PostgreSQL em transação. `getOpportunity` devolve a trilha. `listOpportunities` e `listEligibleSalesOrders` ficam limitadas às 100 ocorrências mais recentes no âmbito da filial. A migração `015-crm.sql` depende do cadastro mestre e das vendas.
## Contatos comerciais

Os perfis de CRM consultam contatos da filial e podem filtrar a lista pelo cliente cadastrado. O agente registra nome profissional, função opcional e e-mail profissional opcional. Use dados sintéticos na demonstração, como endereços de exemplo. A vinculação exige um cliente ativo da empresa.

O agente revisa os dados da versão atual. A gerência pode desativar ou reativar o contato informando a versão e a justificativa. Reativar exige que o cliente continue ativo. Cada alteração preserva a autoria, a data, a justificativa e os nomes dos campos alterados no histórico, sem copiar os valores anteriores desses campos. O histórico de detalhe mostra até os últimos 100 eventos.

As funções de gravação devem ser executadas dentro de uma transação. O módulo guarda referências comerciais e não executa envios ou campanhas.

## Cotações comerciais

Uma oportunidade em andamento pode receber uma cotação na moeda registrada. O agente comercial cria um rascunho com produtos ativos, quantidades e preços expressos em unidades monetárias mínimas. O cálculo usa aritmética inteira e devolve valores como texto para preservar a precisão. Cada revisão grava uma cópia do cliente, das linhas e dos totais.

O agente submete a versão atual e a gerência aprova ou rejeita com justificativa. Um rascunho, uma aprovação ou uma rejeição pode originar outra revisão. A decisão fica vinculada à revisão original. As gravações ocorrem em uma transação, com versão esperada para impedir mudanças concorrentes.

O detalhe preserva as últimas 100 revisões e ações para consulta. A aprovação faz parte da negociação comercial. O pedido de venda e os documentos fiscais têm fluxos próprios.
