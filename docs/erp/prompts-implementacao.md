# ERP de grande porte — roteiro e catálogo de prompts

## Por onde começar

Comece por **uma jornada de compra ao pagamento em duas filiais de uma mesma empresa piloto**, com uma segunda empresa disponível para verificar isolamento e escopo de acesso. Use um grupo empresarial brasileiro como perfil inicial. O setor, os estabelecimentos, seus regimes, as operações interestaduais e as integrações da empresa piloto determinam a cobertura fiscal inicial. O primeiro recorte é **compras de mercadorias para estoque**, com recebimentos parciais, divergências e estornos.

1. Execute **A01–A05** para definir a empresa piloto, aprovar os módulos, modelar o fluxo e verificar o repositório. Este workspace é do Ensino. A proposta é criar o ERP em um projeto próprio.
2. Defina o contrato de localização com **B07–B08** e levante os cenários brasileiros com **D01** em paralelo ao desenho da jornada. A versão inicial do contrato precisa suportar identificação fiscal, cálculo, documentos e escrituração, com capacidades habilitadas por operação.
3. Implemente a fundação necessária com **B01–B06** e o fluxo com **C01–C08**. Entregue fatias que possam ser executadas do início ao fim com dados sintéticos.
4. Integre os documentos de entrada e as regras aplicáveis com **D02–D05**, selecione os demais itens fiscais e bancários da matriz do piloto e homologue a operação. Use **H06–H09** para verificar prontidão e implantar.

Para concluir o primeiro piloto, a equipe deve conseguir seguir uma solicitação até o lançamento contábil e a conciliação. A demonstração deve incluir aprovação conforme a alçada, recebimento parcial, divergência bloqueada para revisão, reenvio sem duplicação, estorno rastreável e acesso restrito à empresa e filial autorizadas.

## Organização dos módulos

Comece com um **monólito modular**, com um banco relacional e extensões por país. Cada módulo é responsável pela escrita dos seus registros. Ele expõe operações, consultas e eventos com contratos versionados. Valide a mudança de estado e seus efeitos na mesma transação quando a operação precisar ser atômica. Em integrações externas, registre a intenção de envio, processe confirmações e reconcilie resultados ambíguos antes de reenviar. Isole fisicamente serviços quando volume, disponibilidade, segurança ou ciclos de entrega justificarem a mudança.

| Módulo | Registros sob sua responsabilidade | Liberação proposta |
| --- | --- | --- |
| Plataforma e cadastros | Grupo, entidades legais, estabelecimentos, depósitos, identidades, permissões, alçadas, parceiros e catálogo | Piloto |
| Compras | Requisições, pedidos, condições negociadas e saldos a receber por pedido | Piloto |
| Estoque | Recebimentos físicos, lotes, movimentos, saldos, reservas e trilha de custeio | Entrada no piloto, extensão nas próximas entregas |
| Fiscal | Documentos fiscais, cálculos, regras aplicadas, autorizações e escriturações por jurisdição | Entrada no piloto, emissão no ciclo de vendas |
| Financeiro | Contas a pagar e receber, parcelas, pagamentos, recebimentos, cobranças e conciliação | Contas a pagar no piloto, contas a receber depois |
| Contabilidade e controladoria | Razão, lançamentos, períodos, planos de contas, custos gerenciais e consolidação | Razão no piloto, consolidação na expansão |
| Vendas e distribuição | Propostas, pedidos comerciais e condições de venda. Estoque registra reserva e baixa, Fiscal autoriza o documento e Financeiro controla a cobrança | Segunda entrega |
| Planejamento e operações | Previsão, WMS, transporte, produção, qualidade, manutenção, projetos e operações internacionais | Entregas por setor |
| Pessoas, serviços e governança | RH e folha, serviços, CRM, riscos e conformidade | Expansão da suíte |

Um pedido pode gerar um recebimento, um documento fiscal de entrada, um título e um lançamento. Cada registro tem identidade e ciclo de vida próprios. A tela apresenta uma linha do tempo reunindo esses vínculos. O Financeiro pode bloquear o pagamento por divergência entre o pedido, o recebido e o documento do fornecedor. A resolução fica registrada com o responsável e a justificativa.

## Localização por país

O núcleo mantém a operação comercial e contábil. Cada localização implementa capacidades para **identificação fiscal, determinação tributária, documento eletrônico, relatórios e obrigações, folha, pagamentos e requisitos de dados**, conforme aplicável. Os conectores de cada autoridade, município, banco ou provedor usam esses contratos.

- Selecione regras por entidade legal, estabelecimentos envolvidos, jurisdições de origem e destino, regime, operação e data do fato gerador. Modele país, subdivisões e município como dados estruturados. Um único documento pode ter efeitos em mais de uma jurisdição.
- Registre código e versão da regra, fonte oficial, início e fim de vigência, dados de entrada, resultado, versão do leiaute e aprovação. Preserve o resultado original para auditoria. Modele correções e ajustes retroativos com vínculo à operação original.
- Modele transações em moeda de origem, moeda funcional e moeda de apresentação. Registre precisão, arredondamento, fonte e data do câmbio. Use datas legais locais para vigência e preserve o instante dos eventos.
- Controle a cobertura em uma matriz com país, jurisdição, regime, setor, operação, obrigação, período, ambiente, fonte e evidência de homologação. Se uma regra obrigatória estiver ausente ou ambígua, encaminhe o caso para revisão e bloqueie a etapa afetada. Mostre na interface quais operações foram homologadas.
- Separe vigência legal, data de adoção pela empresa e disponibilidade técnica por ambiente. Permita simular uma mudança antes da ativação. Verifique o contrato com duas localizações sintéticas distintas e use **G01–G03** para homologar um segundo país real.

## Como usar os prompts

Cole o **prompt-base** seguido do item da etapa escolhida. Onde houver alternativas, use os valores aprovados no A01. Os prompts de especificação produzem decisões e critérios. Os de implementação usam essas decisões e entregam o fluxo pelo ponto de entrada normal. Use o H10 para cobrir operações novas com o mesmo padrão.

### Prompt-base

> Trabalhe no ERP para grupos empresariais de grande porte, com Brasil como primeira localização e arquitetura extensível para outros países. Leia as instruções do projeto e as decisões aprovadas antes de atuar. Trate o escopo como empresa piloto, entidades legais, filiais, jurisdições, regimes, operações e integrações explicitamente cobertos. Confirme a stack no projeto e preserve os contratos existentes. Para cada requisito, indique papéis, escopo de autorização, módulo responsável, estados, invariantes, falhas, reversões, trilha de auditoria e critérios observáveis. Valide fontes regulatórias oficiais vigentes para a operação, data e jurisdição. Registre dúvidas para validação fiscal, contábil, trabalhista ou jurídica conforme o domínio. Use dados sintéticos e ambientes de homologação para exemplos e integrações. Nos itens de implementação, entregue o fluxo pelas interfaces normais, execute as verificações relevantes e registre evidência, dependências e lacunas. Nos itens de especificação, entregue os artefatos para decisão e implementação.

### A — Produto e arquitetura

**A01 — Recorte e empresa piloto.** Especifique a primeira entrega de compra ao pagamento para um grupo brasileiro de grande porte. Proponha o setor inicial e uma alternativa, entidades, filiais, UFs, operações, regimes, volume, integrações e papéis. Entregue hipóteses explícitas, dependências e matriz de inclusão por operação.

**A02 — Catálogo de capacidades.** Monte uma matriz de processos corporativos cobrindo compras, vendas, estoques, finanças, produção, ativos, projetos, serviços, RH e governança. Para cada linha, indique resultado esperado, módulo responsável, interfaces, pré-requisitos e etapa de entrega. Use o SAP S/4HANA como referência funcional e descreva os fluxos em linguagem própria.

**A03 — Processo e aceite do piloto.** Desenhe o fluxo de requisição a conciliação por papel. Modele recebimento parcial, divergência, nota duplicada, devolução, estorno, reenvio e falha externa. Entregue os estados, transições, alçadas e cenários de aceite com valores sintéticos conciliáveis.

**A04 — Projeto e arquitetura inicial.** Inspecione o workspace e as decisões aprovadas. Proponha um projeto próprio, avalie a stack e documente as decisões para módulos, banco, contratos, transações, interfaces, identidade e operação. Na criação do ERP, crie `docs/chats/` e arquive as mensagens disponíveis da conversa em Markdown, em ordem e com o texto original.

**A05 — Experiência e sistema visual.** Especifique uma mesa de trabalho por função com filas, busca, tabelas acessíveis e linha do tempo transacional. Prototipe as telas de compras, recebimento e financeiro com dados sintéticos. Defina navegação, tipografia e componentes com identidade própria e valide teclado, foco, estados vazios e mensagens de erro.

### B — Fundação corporativa

**B01 — Estrutura organizacional.** Implemente grupos, entidades legais, estabelecimentos, hierarquias, depósitos, centros de custo e calendários. Diferencie organização de acesso, pessoa jurídica e unidade operacional. Teste permissões e unicidade entre duas empresas e duas filiais.

**B02 — Identidade e segregação de funções.** Implemente autenticação corporativa, papéis e escopos por grupo, empresa, filial e operação. Defina conflitos entre solicitar, aprovar, registrar, pagar e estornar. Cubra concessão, revogação, delegação com prazo e auditoria.

**B03 — Dados mestres.** Implemente parceiros, endereços, registros fiscais tipados, catálogo, unidades, conversões e classificações. Controle duplicidade, mudanças cadastrais, aprovação de dados bancários e versões relevantes para documentos históricos.

**B04 — Fluxos e filas de trabalho.** Implemente alçadas por valor, moeda, empresa e categoria, com ordem definida, delegação, escalonamento, rejeição e reapresentação. Explicite os efeitos de alterar um documento aprovado e informe ao usuário quem pode agir.

**B05 — Contratos, auditoria e integrações.** Implemente identificadores de correlação, contratos de API e eventos, idempotência, reprocessamento, histórico de ações e trilha de eventos. Demonstre consistência em retentativas, entregas fora de ordem e falhas entre a persistência e o envio externo.

**B06 — Valores, câmbio e calendário.** Implemente valores decimais, moedas, arredondamento explícito, câmbio com fonte e data, calendários fiscais e períodos contábeis. Teste arredondamentos, fechamento, conversões e transações entre entidades.

**B07 — Contrato das localizações.** Defina e implemente interfaces para identificar contribuintes, determinar impostos, emitir documentos, gerar relatórios e conectar folha e pagamentos. Modele jurisdições múltiplas, capacidades opcionais e resolução de conflitos. Valide o núcleo com dois pacotes sintéticos.

**B08 — Ciclo de vida das regras.** Implemente vigência, fonte oficial, justificativa, versão, dupla revisão quando exigida pelo processo, simulação e ativação por jurisdição e entidade. Teste regras sobrepostas, lacunas, documentos históricos e correção retroativa.

### C — Primeiro fluxo integrado

**C01 — Requisição e pedido.** Implemente requisição, aprovação, emissão do pedido, alterações, cancelamento e saldo de entrega por item. Cubra concorrência, reaprovação e acesso por filial.

**C02 — Recebimento e estoque.** Implemente recebimento total e parcial, quantidade acima do pedido conforme política, rejeição, quarentena quando aplicável, devolução e estorno. Registre movimentos e mostre o saldo de cada item com origem rastreável.

**C03 — Documento de entrada e conferência.** Implemente a vinculação do documento do fornecedor ao pedido e aos recebimentos. Compare quantidade, preço, frete e tributos aplicáveis. Cubra uma nota envolvendo vários pedidos, múltiplas notas para um pedido, tolerância, duplicidade e divergência pendente.

**C04 — Contas a pagar.** Implemente títulos e parcelas, bloqueio por divergência, vencimentos, pagamentos parciais, descontos, juros e reversões aplicáveis. Relacione a origem de cada título e proteja contra mudança indevida da conta de destino.

**C05 — Razão e lançamentos.** Implemente partidas dobradas, regras de contabilização versionadas e lançamentos vinculados a estoque, obrigação e liquidação. Impeça lançamento desbalanceado ou em período fechado e modele ajuste ou estorno com histórico.

**C06 — Pagamento e conciliação.** Implemente proposta, aprovação, envio em homologação ou registro de liquidação, retorno e conciliação. Cubra confirmação tardia, falha ambígua, pagamento rejeitado, duplicidade e associação manual auditada.

**C07 — Linha do tempo e gestão de exceções.** Mostre solicitação, pedido, estoque, fiscal, pagamento e razão em uma visão vinculada. Exiba quem pode resolver cada pendência, motivo do bloqueio e histórico, respeitando a visibilidade de cada módulo.

**C08 — Aceite ponta a ponta.** Execute uma compra sintética com recebimentos de 80 e 20 unidades, divergência controlada, dois usuários com papéis distintos, tentativa de duplicação e estorno. Compare documentos, saldo físico, títulos, extrato e razão. Entregue dados de teste e evidências reproduzíveis.

### D — Brasil fiscal, trabalhista e bancário

**D01 — Matriz regulatória do piloto.** Mapeie CNPJ, estabelecimento, inscrições, NCM, CFOP, CST e CSOSN quando aplicáveis, origem, destino, regime, tipo de contribuinte e operação. Liste fontes oficiais, vigências, exemplos e exclusões. Valide os riscos com responsáveis fiscais e contábeis.

**D02 — Identificadores brasileiros.** Implemente CNPJ numérico e alfanumérico conforme documentação oficial, CPF e inscrições locais conforme escopo. Trate identificadores como texto, preserve zeros à esquerda e verifique máscaras, importações e integrações.

**D03 — Determinação tributária e reforma do consumo.** Modele os tributos e regimes aplicáveis às operações piloto, incluindo coexistência de regras no período de transição. Levante IBS, CBS, IS, tributos anteriores e retenções somente conforme a operação. Valide classificação, base, alíquota, crédito, arredondamento, data e explicação do cálculo com casos aprovados.

**D04 — NF-e de entrada e eventos.** Implemente ingestão de XML, validação de estrutura, vinculação e armazenamento controlado. Especifique consulta, distribuição e manifestação quando aplicáveis, com tratamento de cancelamento, duplicidade e divergência. Consulte os manuais e notas técnicas oficiais da versão utilizada.

**D05 — NF-e de saída.** Implemente integração homologável para emissão, autorização, rejeição, consulta, contingência, cancelamento, correção e inutilização conforme aplicabilidade. Vincule XML, protocolo e documento auxiliar à operação. Use proteção de credenciais e confirme o estado antes de reenviar operações com resposta ambígua.

**D06 — NFS-e.** Mapeie o padrão nacional e os provedores ou fluxos aplicáveis por município. Implemente emissão, consulta, substituição e cancelamento conforme o leiaute e município cobertos. Teste a versão do ambiente e a operação real homologada.

**D07 — Outros documentos eletrônicos.** Planeje NFC-e, CT-e e MDF-e por tipo de operação, UF, papel da empresa e cronograma. Implemente por documento, com esquemas, eventos, contingência, guarda e cenários de aceite próprios.

**D08 — Escrituração e apuração.** Planeje ECD, ECF, EFD ICMS/IPI e EFD-Contribuições por aplicabilidade e período. Modele a origem de cada registro, gere arquivos na versão correspondente e valide com ferramentas oficiais. Reconcilie livros, documentos fiscais e razão.

**D09 — Folha e obrigações trabalhistas.** Especifique folha, ponto, benefícios, férias e rescisão. Mapeie eSocial, EFD-Reinf, DCTFWeb e FGTS Digital por obrigação e competência. Modele retificações, reabertura, fechamento, recibos e proteção de dados pessoais.

**D10 — Bancos e cobrança.** Escolha instituições piloto e implemente os fluxos contratados de Pix, boleto, CNAB e conciliação. Separe cobrança, confirmação de recebimento e iniciação de pagamento conforme o provedor. Teste devoluções, retornos duplicados e discrepâncias.

**D11 — Privacidade e dados brasileiros.** Mapeie finalidades, acesso, retenção, compartilhamento e trilha de dados pessoais. Implemente controles aplicáveis e atendimento aos direitos dos titulares conforme processo aprovado. Valide a relação entre retenção legal, minimização e descarte.

### E — Vendas, finanças e fechamento

**E01 — Pedido à cobrança.** Implemente proposta, preço, desconto, crédito, pedido, disponibilidade, reserva, expedição, faturamento, cobrança e liquidação. Cubra entregas parciais e bloqueios.

**E02 — Devoluções comerciais.** Implemente autorização de retorno, inspeção, reintegração ao estoque, ajuste fiscal, crédito ou reembolso e reversão contábil. Teste devolução parcial e devolução após fechamento.

**E03 — Tesouraria e despesas.** Modele caixa, orçamento de liquidez, transferências, adiantamentos, reembolsos e despesas corporativas. Registre aprovação, liquidação, câmbio e conciliação.

**E04 — Fechamento e demonstrações.** Implemente fechamento por entidade e período, conciliação dos submódulos com o razão, ajustes, reabertura autorizada e relatórios. Defina os critérios de equivalência com os relatórios do piloto.

**E05 — Intercompany e consolidação.** Implemente contrapartes do mesmo grupo, reconciliação bilateral, operações em moedas distintas, ajustes, eliminações, conversão e relatórios consolidados com rastreio.

**E06 — Custos, orçamento e ativos fixos.** Implemente centros de custo, rateio, controle orçamentário, contabilização de ativos, depreciação e baixa. Versione políticas, mantenha trilha de cálculo e reconcilie com a contabilidade.

### F — Operações e suíte empresarial

**F01 — WMS e inventário.** Implemente endereçamento, transferências, lotes, números de série, validade, inventário cíclico, separação, embalagem e contagem com aprovação de ajustes.

**F02 — Transporte e comércio exterior.** Modele cargas, frete, transportadoras, entrega e ocorrências. Especifique importação, exportação, custos aduaneiros, documentos e integrações autorizadas por país e tipo de operação.

**F03 — Planejamento de suprimentos.** Implemente previsão, estoque de segurança, cálculo de necessidades, capacidade, prazos e planejamento de compras. Mostre como cada sugestão foi gerada.

**F04 — Manufatura.** Implemente estruturas de produtos, roteiros, ordens, consumo, apontamentos, perdas, coprodutos quando aplicáveis, custos e rastreabilidade entre insumos e produto final.

**F05 — Qualidade.** Implemente especificações, planos de inspeção, amostragem, não conformidades, ações corretivas e liberação de lotes com responsável e evidência.

**F06 — Manutenção e ativos operacionais.** Implemente cadastro técnico, ordens de manutenção, planos preventivos, peças, custos e histórico de indisponibilidade. Vincule ativos operacionais aos registros patrimoniais correspondentes.

**F07 — Projetos e serviços.** Implemente contratos, orçamento, marcos, horas, custos, faturamento, atendimento e níveis de serviço. Defina integração com financeiro e contabilidade.

**F08 — RH e talentos.** Implemente pessoas, posições, organograma, recrutamento, desempenho e benefícios conforme prioridades. Integre o resultado com os contratos de folha e as regras de privacidade aplicáveis.

**F09 — CRM e canais comerciais.** Implemente contatos, oportunidades, cotações, atendimento e integrações com comércio eletrônico e parceiros. Preserve identidade e rastreabilidade entre oportunidade, pedido e cobrança.

**F10 — Governança e analytics.** Implemente indicadores operacionais, trilhas de controle e gestão de riscos. Defina a origem, atualização, filtros e permissões de cada indicador. Reconcilie medidas financeiras com os registros oficiais do ERP.

### G — Novo país

**G01 — Descoberta local.** Para [país], [regiões] e [setor], levante identificadores, moeda, calendário, tributos, documentos, escrituração, folha, retenção e privacidade. Use legislação e manuais oficiais, documente vigências e defina os limites do piloto com especialista local.

**G02 — Implementar localização.** Implemente as capacidades aprovadas de [país] usando as interfaces do núcleo. Adicione tabelas e regras versionadas, conectores, traduções e casos oficiais aceitos. Demonstre compra, venda, devolução e ajuste de período conforme o escopo.

**G03 — Homologar operação internacional.** Execute regressão brasileira, testes da nova localização e cenários transfronteiriços. Verifique regras nas duas pontas da operação, moedas, datas locais, devoluções, consolidação e exigências de dados. Registre capacidade por entidade e autorize a ativação conforme o processo do projeto.

### H — Implantação e operação de grande porte

**H01 — Migração do legado.** Mapeie cadastros, documentos abertos, saldos, estoques, vínculos e históricos. Implemente importação reexecutável, validação, relatório de rejeições e reconciliação por empresa, filial e data de corte.

**H02 — Desempenho e capacidade.** Defina metas com volumes reais e teste concorrência, picos de faturamento, processamento em lote e fechamento. Meça tempos por fluxo e confirme a capacidade com picos e retomadas de fila.

**H03 — Segurança e acesso corporativo.** Revise o isolamento de dados, autenticação, autorização, segregação de funções, proteção de credenciais, trilha de auditoria e dependências. Execute verificações defensivas e registre correções e riscos pendentes.

**H04 — Disponibilidade e recuperação.** Defina metas de tempo e perda tolerável de dados, configure backups e restauração e ensaie interrupção de integrações. Comprove restauração e consistência de registros e filas ao retomar.

**H05 — Observabilidade e suporte.** Implemente métricas, logs com minimização de dados, rastreamento por documento e alertas por atraso, rejeição e divergência. Documente rotinas de diagnóstico, correção autorizada e reconciliação.

**H06 — Testes integrados e aceite.** Organize testes de unidade, contrato, concorrência, regressão, acessibilidade e jornadas críticas. Reúna cenários de dados, evidências de homologação e critérios assináveis para negócio, finanças e fiscal.

**H07 — Transição e operação paralela.** Prepare ambientes, treinamento por papel, janela de corte, importação final, primeira conciliação e plano de retorno compatível com documentos e pagamentos já transmitidos. Ensaie e acompanhe a operação paralela do piloto.

**H08 — Implantação por ondas.** Defina ordem por empresa, filial e capacidade. Especifique critérios de avanço e interrupção, suporte reforçado e acompanhamento de documentos rejeitados, conciliação, desempenho e pendências operacionais.

**H09 — Manutenção regulatória.** Estabeleça acompanhamento de atos, manuais e notas técnicas, avaliação de impacto, dono da regra, revisão, testes comparativos, homologação, ativação e comunicação aos usuários afetados.

**H10 — Modelo para novas capacidades.** Especifique e implemente [processo] para [entidade, jurisdição, regime e operação]. Identifique módulos responsáveis e dados de entrada, versões, saídas, permissões, estados, efeitos fiscais e contábeis, falhas, conciliação e testes. Atualize o catálogo e a matriz de cobertura com as evidências.

## Referências brasileiras para os prompts

- Reforma do consumo e documentos eletrônicos. Para cada operação, verifique a norma, a nota técnica e o ambiente em uso. [LC 227/2026, que altera a LC 214/2025](https://www.planalto.gov.br/ccivil_03/leis/lcp/lcp227.htm) · [Atos sobre documentos eletrônicos no Ministério da Fazenda](https://www.gov.br/fazenda/pt-br/assuntos/noticias/2026/dezembro/receita-federal-e-comite-gestor-do-ibs-consolidam-regras-sobre-documentos-fiscais-eletronicos/) · [Portal NF-e](https://www.nfe.fazenda.gov.br/portal/principal.aspx) · [Documentação atual da NFS-e](https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/documentacao-atual)
- Cadastros brasileiros. A Receita Federal já publicou a geração do primeiro CNPJ alfanumérico. Inclua os formatos existentes e o novo nos testes. [Documentação do CNPJ alfanumérico](https://www.gov.br/receitafederal/pt-br/acesso-a-informacao/acoes-e-programas/programas-e-atividades/cnpj-alfanumerico) · [Comunicado da Receita Federal](https://www.gov.br/receitafederal/pt-br/assuntos/noticias/2026/julho/receita-federal-gera-o-primeiro-cnpj-em-formato-alfanumerico)
- Escrituração e obrigações. Consulte os programas validadores e a documentação de cada obrigação aplicável. [Validadores do SPED](https://www.gov.br/receitafederal/pt-br/centrais-de-conteudo/download/sped/) · [Documentação do eSocial](https://www.gov.br/esocial/pt-br/documentacao-tecnica/) · [Integração da EFD-Reinf com a DCTFWeb](https://www.gov.br/receitafederal/pt-br/acesso-a-informacao/perguntas-frequentes/sped/efd-reinf/efdr/7-integracao-da-efd-reinf-com-a-dctfweb/7-4-como-e-feita)
- Pagamentos e dados pessoais. Identifique as operações oferecidas pelo prestador financeiro e o tratamento de dados de cada fluxo. [Pix Cobrança no Banco Central](https://www.bcb.gov.br/estabilidadefinanceira/pix-cobranca) · [LGPD no Planalto](https://planalto.gov.br/ccivil_03/_ato2015-2018/2018/lei/l13709compilado.htm)
