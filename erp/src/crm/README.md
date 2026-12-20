# CRM de oportunidades

A oportunidade registra cliente cadastrado, título, estimativa opcional e moeda. O agente comercial cria, qualifica e leva a oportunidade a proposta. A gerência marca resultado ganho ou perdido e pode vincular um pedido de venda. A pessoa que criou a oportunidade não pode encerrá-la ou vincular pedidos com outro perfil. Cada transição gravada acrescenta ator, motivo, estados e referência de venda na trilha.

O vínculo é opcional no ganho e pode ser acrescentado depois. Exige pedido disponível da mesma filial e identidade cadastral de cliente igual à da oportunidade. Pedidos com nome livre permanecem disponíveis nas próprias vendas. O vínculo do CRM depende de um identificador mestre preservado no pedido. Um pedido só pode ser vinculado a uma oportunidade.

O módulo não grava contactos pessoais, não emite propostas externas nem cria pedidos de venda. A oportunidade é um registro comercial interno. Um pedido ligado pode sofrer alterações no domínio de vendas, cujo estado deve ser consultado naquele domínio.

`createOpportunity` e `actOnOpportunity` devem receber um cliente PostgreSQL em transação. `getOpportunity` devolve a trilha. `listOpportunities` e `listEligibleSalesOrders` ficam limitadas às 100 ocorrências mais recentes no âmbito da filial. A migração `015-crm.sql` depende do cadastro mestre e das vendas.
