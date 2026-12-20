# Execução do catálogo ERP

Estado geral: em andamento

Catálogo com 61 itens em [prompts de implementação](../../docs/erp/prompts-implementacao.md). `Piloto` indica comportamento implementado e verificável em ambiente local com dados sintéticos. `Parcial` indica que parte do requisito está implementada. `Aberto` indica trabalho restante. Cada item só pode ser declarado concluído depois de verificados todos os critérios no ambiente exigido.

| Itens | Estado | Evidência e pendências |
| --- | --- | --- |
| A01–A04 | Parcial | Piloto corporativo sintético com matriz em SP, filial em MG e segunda empresa no PR. Projeto independente, decisões e catálogo presentes. Identificar empresa usuária, aplicar matriz de capacidades por setor e fechar escopo e volumes com o negócio. |
| A05 | Piloto | Mesa de compras com filas, filtros, detalhes e linha do tempo. Estender a validação de acessibilidade e a experiência aos demais módulos. |
| B01–B06 | Parcial | Unidades piloto, isolamento, alçada, valores exatos, cadastros e calendário contábil por empresa. Cotações cambiais versionadas por par, data e fonte, com revisão segregada e conversão rastreável. Faltam hierarquia completa, SSO, delegação, câmbio no razão e contratos de eventos externos. |
| B07–B08 | Parcial | Contrato de localização e catálogo persistente de versões sintéticas, com vigência, revisão segregada e cálculo explícito por versão. Faltam fonte normativa validada por operação, comparação de regras oficiais e ativação controlada em produção. |
| C01–C08 | Piloto | Compra ao pagamento testada por API com recebimentos de 80 e 20, nota bloqueada, liberação, pagamento, conciliação, estorno, reenvio concorrente e isolamento. Lançamentos chegam ao razão e recebimento que exige contabilização é bloqueado no período fechado. Faltam dados reais, autorizações bancárias, efeitos externos e plano de contas configurável. |
| D01–D02 | Parcial | [Matriz brasileira e fontes](localizacao.md), validação estrutural de CNPJ e vínculo do fornecedor cadastrado à compra. Faltam inscrições específicas, situação cadastral perante a autoridade e cobertura por operação. |
| D03–D04 | Parcial | Simuladores sintéticos e pré-entrada de XML NF-e de homologação vinculada à compra. Conferência contra itens e CNPJ mestre quando presente, deduplicação e auditoria por empresa. Faltam validação oficial, guarda fiscal de XML autorizado, credenciamento, cálculo e contabilização fiscal. |
| D05 | Parcial | Preparação de dados de saída vinculada à fatura comercial e ao cadastro mestre do cliente, com revisão independente em ambiente de teste. Faltam cálculo fiscal, XML oficial, integração com o autorizador, protocolo, contingência, eventos e homologação. [Portal NF-e](https://www.nfe.fazenda.gov.br/portal/principal.aspx) |
| D06 | Parcial | Preparação interna de dados de serviços por perfil municipal versionado, com cliente cadastrado e revisão independente. Faltam requisitos fiscais por operação, integração homologada, emissão, consulta, substituição e eventos. [Documentação técnica da NFS-e](https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica) |
| D07 | Aberto | Outros documentos eletrônicos, incluindo NFC-e, CT-e e MDF-e, conforme operação e UF. |
| D08 | Parcial | Pré-conferência interna da ECD com razão e reconciliação por filial e mês e exportação de evidência JSON. Faltam saldos de abertura, livro completo por entidade, leiaute oficial, validação no programa da Receita e demais escriturações aplicáveis. [Documentação técnica da ECD](https://www.gov.br/sped/pt-br/assuntos/escrituracoes-digitais/ecd/manuais-e-documentos-tecnicos/) |
| D09 | Aberto | Folha e obrigações trabalhistas. |
| D10 | Parcial | Importação de extrato normalizado e conciliação de débito com pagamento de compra na mesma filial, verificando a moeda e o valor. Faltam conectores bancários, CNAB, Pix, boleto, retornos e estornos confirmados pelo provedor. |
| D11 | Parcial | Registro interno de solicitações por referência opaca, com verificação, decisão, encerramento e datas explícitas. Faltam canal do titular, controles de execução, retenção e descarte aprovados e validação com operações reais. [Orientações da ANPD](https://www.gov.br/anpd/pt-br/assuntos/titular-de-dados/direito-dos-titulares) |
| E01–E02 | Parcial | API e mesa de vendas com estoque compartilhado, expedição, faturamento interno, recebimento, devolução, reembolso, cancelamento sem expedição e liberação de reservas. Faltam faturamento fiscal, custeio de saída, cobrança e conciliação bancária. |
| E03 | Parcial | Projeção pela carteira atual por filial, moeda e vencimento, com valores bloqueados discriminados. Faltam posições bancárias, transferências, adiantamentos, despesas e orçamento de liquidez. |
| E04 | Parcial | Razão, balancete, reconciliação e bloqueio do fechamento em caso de divergência. Plano de contas versionado por empresa e validação de contas nos lançamentos de compras e vendas. Faltam saldos de abertura, regras de contabilização configuráveis e demonstrações. |
| E05 | Parcial | Balancete de movimentos do grupo por empresa, conta e moeda, com concessão explícita de acesso e equivalência de contas. Faltam reconciliação bilateral, saldos de abertura, câmbio, ajustes e eliminações. |
| E06 | Parcial | Centros de custo e limites aprovados por filial, período e moeda, com reserva de saldo para compras vinculadas. Cadastro patrimonial com ativação, baixa e projeção mensal linear. Faltam conciliação com despesa realizada, rateios, custeio, política contábil e lançamento de depreciação e baixa. |
| F01 | Parcial | Posição principal por SKU e filial, com reservas, movimentos e contagem cíclica com aprovação segregada. Faltam custeio dos ajustes, endereços múltiplos, lotes, série, validade, separação e embalagem. |
| F02 | Parcial | Transporte por expedição de venda e filial, com transportadora cadastrada, despacho, ocorrências e entrega auditáveis. Faltam consolidação de cargas, frete, documentos fiscais de transporte e comércio exterior. |
| F03 | Parcial | Simulação de compras e fabricação por data, estrutura ativa e estoque disponível da filial. Faltam previsão, calendário operacional, capacidade, políticas persistentes e aprovação das sugestões. |
| F04 | Parcial | Estruturas versionadas, ativação segregada e ordens com revisão congelada. O piloto conclui a ordem em uma transação que consome insumos disponíveis e registra o produto fabricado. Faltam apontamentos parciais, roteiros, perdas, lotes, custeio e estorno. |
| F05 | Parcial | Inspeção de ordem concluída, registro de defeitos e tratamento corretivo com responsável e histórico. Faltam especificações versionadas, regras de amostragem e bloqueio ou liberação física de lotes. |
| F06 | Parcial | Ativos e ordens preventivas e corretivas por filial, com indisponibilidade controlada e histórico de execução. Faltam recorrência preventiva, peças, custos e vínculo patrimonial. |
| F07 | Parcial | Projetos por filial com orçamento, prazo, marcos e apontamentos revisados. Faltam alocação individual, contratos, custos, faturamento, atendimento e níveis de serviço. |
| F08 | Parcial | Equipes, posições com supervisão e cadastro profissional por filial, com histórico de atribuições, transferência e encerramento. Faltam recrutamento, desempenho, benefícios, folha e operação com dados reais sob política de privacidade aprovada. |
| F09 | Parcial | Oportunidades com histórico, segregação de etapas e vínculo com pedido da mesma filial e do mesmo cliente mestre. Faltam contatos, cotações, atendimento e canais de venda integrados. |
| F10 | Parcial | Indicadores atuais por filial com valores separados por moeda. Registro de riscos com avaliação, mitigação, parecer segregado, encerramento e reabertura. Faltam séries históricas, conciliação com fontes oficiais e verificação da eficácia dos controles corporativos. |
| G01 | Desenho | Portugal continental escolhido para piloto B2B de mercadorias. Escopo, requisitos, fontes oficiais e casos de aceite documentados. [Localização portuguesa](localizacao-portugal.md) |
| G02–G03 | Parcial | Cadastro de parceiro português e verificação estrutural de NIF, com preservação do país na compra. Faltam verificação cadastral oficial, regras e conectores portugueses, validação com emissor e teste transfronteiriço. |
| H01 | Parcial | Importação transacional de parceiros e produtos com prévia, diagnóstico por linha, detecção de duplicidade, auditoria e repetição segura. Faltam migração de saldos, documentos e vínculos do legado e reconciliação de corte. |
| H02 | Parcial | Ensaio sintético reproduzível com 100 criações e 100 consultas a compras sob concorrência 8. Faltam volume representativo, picos operacionais, testes prolongados e metas do piloto. [Medição](verificacao.md) |
| H03 | Parcial | Isolamento e autorização testados na demonstração. Faltam SSO, políticas corporativas, revisão de acesso e avaliação do ambiente real. |
| H04 | Parcial | Backup e restauração em PostgreSQL isolado, com conferência de compras, auditoria, idempotência, estoque e razão. Faltam metas verificadas com volume real e recuperação a ponto no tempo. [Ensaio de recuperação](recuperacao.md) |
| H05 | Parcial | Identificador de requisição, saúde do banco com HTTP 503 em caso de indisponibilidade e métricas por rota para perfil técnico. Faltam persistência de métricas, alertas e integração com a operação. |
| H06 | Parcial | Testes pela API com PostgreSQL e workflow de CI dedicado. Aceite de usuários, autoridades, bancos e evidência do piloto corporativo real pendentes. |
| H07–H08 | Parcial | Ondas por filial com evidências de treinamento, migração, conciliação e retorno, aprovação segregada e registro de início, pausa, retomada e conclusão. Faltam janela de corte real, operação paralela, comunicação, suporte e implantação em ambiente autorizado. |
| H09 | Parcial | Registro de mudança com fonte, vigência, impacto, evidências e etapas segregadas de preparação, simulação, revisão e registro de ativação. Faltam acompanhamento automatizado, homologação oficial e atualização efetiva das regras versionadas. |
| H10 | Modelo | Guia para novas capacidades incluído no catálogo. Cada uso exige critérios e evidência próprios. |

## Próximas frentes independentes

1. Produto e operação. Fechar matriz de papéis, política de conferência, casos de estorno e dados mestres, refinar critérios de estoque e desligamento de acesso.
2. Contabilidade. Implementar saldos de abertura e regras de contabilização configuráveis por entidade.
3. Vendas e estoque. Aprofundar devolução e custeio, contabilizar ajustes de inventário e integrar os documentos projetados à conciliação bancária.
4. Localização. Preparar casos oficiais de NF-e de entrada, credenciamento e guarda documental após verificação fiscal.
5. Operação técnica. Validar recuperação a ponto no tempo e acrescentar alertas para falhas das integrações. Planejar SSO corporativo e calibrar a capacidade com volumes do piloto.
