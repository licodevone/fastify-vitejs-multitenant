# Execução do catálogo ERP

Estado geral: em andamento

Catálogo com 61 itens em [prompts de implementação](../../docs/erp/prompts-implementacao.md). `Piloto` indica comportamento implementado e verificável em ambiente local com dados sintéticos. `Parcial` indica que parte do requisito está implementada. `Aberto` indica trabalho restante. Cada item só pode ser declarado concluído depois de verificados todos os critérios no ambiente exigido.

| Itens | Estado | Evidência e pendências |
| --- | --- | --- |
| A01–A04 | Parcial | Piloto corporativo sintético com matriz em SP, filial em MG e segunda empresa no PR. Projeto independente, decisões e catálogo presentes. Identificar empresa usuária, aplicar matriz de capacidades por setor e fechar escopo e volumes com o negócio. |
| A05 | Piloto | Mesa de compras com filas, filtros, detalhes e linha do tempo. Estender a validação de acessibilidade e a experiência aos demais módulos. |
| B01–B06 | Parcial | Unidades piloto, isolamento por empresa/filial, alçada, decisão e reapresentação, valores em centavos, auditoria e idempotência em PostgreSQL. Faltam cadastro editável e hierarquia empresarial completa, SSO, revisão de visibilidade, delegação, câmbio, calendário contábil e contratos de eventos externos. |
| B07–B08 | Parcial | Contrato de localização, vigência, adoção, histórico, simulação e duas localizações sintéticas. Faltam catálogo persistente de regras, fluxo de aprovação e ativação controlada em produção. |
| C01–C08 | Piloto | Compra ao pagamento testada por API com recebimentos de 80 e 20, nota bloqueada, liberação autorizada, pagamento, conciliação, estorno, reenvio concorrente e isolamento. Faltam dados reais, identificador regulamentar vinculado, autorizações bancárias, efeitos externos, planos de contas e validação de fechamento. |
| D01–D02 | Parcial | [Matriz brasileira e fontes](localizacao.md), validador de CNPJ e endpoint de validação. Faltam cadastro fiscal integrado, CPF/IE específicos e validação da situação cadastral. |
| D03–D04 | Parcial | Simuladores sintéticos exercitam o contrato. Prévia estrutural de XML NF-e sem efeitos em estoque, financeiro ou escrituração. Faltam validação fiscal e documental, seleção das operações, cálculo oficial, credenciamento e integração do recebimento. |
| D05–D11 | Aberto | Emissão e demais documentos, escrituração, obrigações de folha, integrações bancárias e controles de privacidade aplicáveis à empresa piloto. |
| E01–E02 | Parcial | API e mesa de trabalho de vendas com estoque compartilhado, expedição, faturamento por referência interna, recebimento, devolução e reembolso. A API também cancela pedidos sem expedição e libera reservas. Faltam interface para essas duas últimas ações, faturamento fiscal, custeio de saída, cobrança e conciliação bancária. |
| E03–E06 | Aberto | Tesouraria, despesas, fechamento, consolidação, custos, orçamento e ativos. |
| F01 | Parcial | Posição principal por SKU e por filial com reservas e movimentos. Faltam endereços múltiplos, lotes, série, validade, inventário, separação e embalagem. |
| F02–F10 | Aberto | Transporte e comércio exterior, planejamento, produção, qualidade, manutenção, projetos, RH, CRM, riscos e dados analíticos. |
| G01–G03 | Parcial | Modelo para mapear nova jurisdição e contrato testado com duas localizações sintéticas. Seleção de um país real, regras, conectores, privacidade e homologação transfronteiriça pendentes. |
| H01–H05 | Aberto | Migração de legado, testes de capacidade com carga realista, segurança para produção, recuperação e observabilidade. A demonstração conta com teste de isolamento e uma verificação de disponibilidade do banco. |
| H06 | Parcial | Testes de módulos e integração em PostgreSQL. Aceite de usuários, autoridades, bancos e explicitação de evidência do piloto corporativo real pendentes. |
| H07–H10 | Aberto | Transição e operação paralela, implantação por ondas e manutenção regulatória. Guia para nova capacidade já consta no catálogo. |

## Próximas frentes independentes

1. Produto e operação. Fechar matriz de papéis, política de conferência, casos de estorno e dados mestres, refinar critérios de estoque e desligamento de acesso.
2. Contabilidade. Implementar plano de contas por entidade, períodos, fechamento e projeção de razão integrada aos domínios.
3. Vendas e estoque. Expor cancelamento e liberação de reserva na mesa de trabalho e aprofundar cenários de devolução e custeio.
4. Localização. Integrar um cadastro fiscal verificável à NF-e de entrada e isolar o armazenamento documental. Preparar casos oficiais aplicáveis e determinar os pré-requisitos de homologação.
5. Operação técnica. Automatizar integração no CI e executar ensaios de concorrência, recuperação local e migração inicial. Planejar SSO corporativo com um provedor de identidade real.
