# ERP corporativo

Aplicação modular em Node.js, Fastify e PostgreSQL com dados sintéticos para testar compras, estoque, financeiro e o núcleo de vendas. O catálogo contém o roteiro completo de produto. [Catálogo de implementação](../docs/erp/prompts-implementacao.md) · [Estado e pendências](docs/status.md) · [Localização fiscal](docs/localizacao.md)

## Executar localmente

Use Node.js 24, npm e Docker Desktop. Os comandos abaixo partem da pasta `erp` e criam um banco local exclusivo com porta `5442`.

```powershell
npm ci
Copy-Item .env.example .env
npm run db:up
npm run dev
```

Acesse `http://127.0.0.1:4960`. A primeira sessão usa o perfil de solicitante da matriz. Use o seletor de perfil para executar etapas como aprovador, estoque, contas a pagar, tesouraria e controle. Troque de filial ou empresa para verificar o isolamento. Os perfis são sintéticos e a aplicação exige modo de demonstração e acesso local.

1. Crie uma compra, informe os itens e envie para aprovação.
2. Troque para o aprovador e aprove. Como estoquista, registre um recebimento parcial.
3. Como contas a pagar, registre uma nota que inclua os itens restantes. Observe a divergência.
4. Termine o recebimento. Use o perfil de controle para revisar a nota e autorizar o prosseguimento.
5. Registre uma liquidação com o perfil de tesouraria e concilie com o perfil de controle. Use referências sintéticas.

O modo local usa contas contábeis de demonstração. A prévia de NF-e não autoriza documentos, e os pagamentos e cobranças são registros internos sem envio a instituições financeiras.

## APIs disponíveis

- `/api/purchases` e `/api/purchases/:id/actions/:action` para compras, recebimentos, conferência, liquidação e estorno.
- `/api/stock` para posições de estoque da filial atual.
- `/api/stock/movements?sku=SKU&from=AAAA-MM-DD&to=AAAA-MM-DD` lista movimentos por SKU e filial, com datas locais, deltas e saldos após cada lançamento. A consulta aceita `cursor` para buscar movimentos anteriores.
- O histórico de um SKU também resume os deltas físicos, reservados e disponíveis por origem no recorte inteiro, independentemente da página.
- `/api/stock/production-lots` consulta e ajusta o controle operacional de lotes de fabricação após contagem física. Lotes identificados ficam protegidos de reservas e baixas genéricas. Vendas podem reservar um lote por SKU em cada reserva. A devolução com conferência física registra a referência da evidência e recompõe o lote original, respeitando as quantidades expedida e faturada.
- `/api/stock/production-lots/expiry` registra uma única data de validade por lote contado com trilha de autoria e motivo. Depois dessa data no fuso da filial, novas reservas e expedições são bloqueadas. A baixa identificada permanece disponível com justificativa.
- `/api/stock/production-lots/queue` lista lotes por SKU e situação da contagem. Um lote sem contagem conserva saldo desconhecido, inclusive quando outros lotes do SKU já foram conferidos.
- `/api/stock/transfers` controla a movimentação de estoque disponível entre filiais da mesma empresa. O despacho baixa a origem e o recebimento por outra pessoa credita o destino. Cada parcela recebida registra comprovante e itens; o saldo da transferência fica em trânsito até a conferência integral.
- `/api/stock/transferred-lots` consulta a custódia protegida no destino para lotes transferidos. O saldo preserva a origem, a identificação e a validade, e fica separado da disponibilidade de venda.
- `/api/stock/transferred-lots/trace` consulta por SKU e código do lote os despachos, recebimentos, liberações e baixas da filial de destino, inclusive com saldo protegido zerado.
- `/api/stock/transferred-lots/reconciliation` compara o saldo protegido de lotes transferidos com os comprovantes e a posição física da filial. A consulta sinaliza divergências para tratamento operacional.
- `/api/stock/transferred-lots/releases` permite liberar para saldo genérico quantidades conferidas de lotes sem validade registrada e sem bloqueio de qualidade. A revisão independente preserva a evidência e os recebimentos de origem.
- `/api/stock/transferred-lots/issues` registra a solicitação de baixa física identificada no destino. A revisão independente revalida o saldo, a qualidade e a validade e baixa estoque e custódia na mesma transação.
- `/api/stock/transferred-lots/issue-reversals` registra o retorno físico do lote após uma baixa. O estorno integral aprovado recompõe o estoque protegido nas origens da baixa e mantém a evidência separada.
- `/api/stock/serials` registra a evidência de identificação física por SKU e série. O encerramento por outro responsável preserva a trilha de auditoria, e o saldo operacional continua agregado por SKU.
- `/api/stock/serials/:id/issues` solicita saída de uma unidade fisicamente identificada. A revisão independente baixa apenas saldo genérico disponível e encerra a série na mesma transação.
- `/api/stock/serials/:id/returns` vincula o retorno físico à saída previamente aprovada. A revisão independente credita uma única unidade de estoque genérico e preserva o histórico da série encerrada.
- `/api/stock/locations` cadastra endereços por filial e preserva as revisões da atribuição de endereço padrão do SKU. Os saldos operacionais são calculados por filial e SKU.
- `/api/stock/locations/coverage` identifica posições com e sem endereço padrão vigente, com quantidades da posição por SKU e filial.
- `/api/sales/:saleId/shipments/:shipmentId/packages` registra volumes já expedidos, com limite pelo saldo da expedição por SKU e lote. A referência, os itens e a autoria do registro ficam no histórico.
- `/api/sales/:saleId/dispatch-packing` registra a conferência opcional dos itens reservados antes do despacho. Uma expedição com conferência exige correspondência integral entre a seleção conferida e a despachada.
- `/api/quality/production-lots` registra bloqueios de saída de lotes contados e suas liberações independentes. A liberação de lote vinculado a uma inspeção reprovada exige tratamento resolvido.
- `/api/stock/opening-batches` para conferir, registrar e aprovar saldos iniciais quantitativos por SKU. A aplicação exige uma posição sem movimentos e registra toda a carga em uma transação.
- `/api/inventory/counts` para abrir e listar contagens cíclicas, registrar quantidade física e aprovar ou rejeitar a contagem. O piloto ajusta a quantidade da posição principal; a valoração está pendente.
- `/api/stock/inventory-adjustments` confere o ajuste esperado com os movimentos da contagem aprovada e sinaliza as diferenças sem base de custo.
- Na conferência de ajustes, o filtro `status` distingue confirmações, diferenças, movimentos ausentes e contagens sem diferença. O resumo totaliza todos os registros do recorte antes do limite.
- `/api/sales` e `/api/sales/:id/actions/:action` para vendas, reserva, expedição, faturamento interno, devolução e reembolso. A API também oferece liberação de reserva e cancelamento antes da expedição. Use `positionId` igual a `principal` para movimentar estoque.
- `/api/sales/returns-review` reúne devoluções, itens por SKU e lote, créditos e situação da conciliação dos reembolsos por moeda.
- A conferência de devoluções separa crédito residual, valor elegível para reembolso conforme a fatura e situação da conciliação. A elegibilidade de devoluções da mesma fatura compartilha o limite disponível nela. O resumo por pedido inclui todas as devoluções do pedido no recorte.
- `/api/localization`, `/api/localization/cnpj/validate` e `/api/localization/simulations` para consultar capacidades ou testar dados sintéticos.
- `/api/fiscal/nfe/preview` para inspecionar XML de NF-e em sessão de contas a pagar ou de controle.
- `/api/fiscal/nfe/incoming` para guardar somente os dados estruturados da pré-entrada de homologação e compará-los ao pedido. A conferência não altera o pedido nem suas posições de estoque ou financeiro.
- `/api/accounting/ledger?period=AAAA-MM` e `/api/accounting/periods` para razão e balancete por filial e períodos por empresa. O perfil de gerência contábil pode fechar e reabrir períodos; operações com lançamento no período fechado são recusadas na transação original.
- `/api/accounting/reconciliation?period=AAAA-MM` confere os lançamentos de compras e vendas contra o razão da filial. O fechamento verifica a consistência em todas as filiais da empresa antes de gravar.
- `/api/accounting/reconciliation/export?period=AAAA-MM` exporta o diagnóstico em JSON versionado com a mesma competência, filial e limite de divergências.
- `/api/accounting/accounts` para consultar ou versionar o plano de contas por empresa. A gerência contábil registra cada revisão com justificativa. As contas automáticas do piloto permanecem disponíveis para lançamento.
- `/api/accounting/opening-balances` registra lotes equilibrados por filial e moeda. A aprovação da gerência contábil gera um lançamento de abertura no primeiro dia da competência local.
- `/api/accounting/trial-balance?period=AAAA-MM` apresenta saldo anterior, ajuste de abertura da competência, movimento e saldo final, em valores exatos por conta e moeda da filial. O encerramento das contas de resultado depende de lançamentos registrados no razão.
- `/api/accounting/trial-balance/comparison` compara saldos finais acumulados por conta e moeda entre as competências `from` e `to` da filial.
- `/api/accounting/trial-balance/by-type` agrupa os saldos por moeda e tipo atual no plano de contas e identifica contas históricas sem cadastro.
- `/api/accounting/result-closing-preview` apresenta os saldos acumulados de receitas e despesas e as partidas propostas por moeda. `equityAccount` é opcional e aponta uma conta ativa e lançável do patrimônio líquido para a contrapartida simulada.
- `/api/accounting/result-closing-proposals` preserva as partidas propostas e a decisão de revisão. A controladoria propõe, a gestão contábil revisa e o ERP reconfirma os saldos e a competência aberta ao aprovar.
- `/api/accounting/result-closing-proposals/:id/post` permite à gestão contábil efetivar uma proposta aprovada após nova conferência. A efetivação registra partidas no razão e conserva o estado da competência.
- `/api/accounting/result-closing-proposals/:id/reverse` registra o estorno integral uma vez na mesma competência aberta, com vínculo às partidas originais e trilha de autoria.
- Uma nova efetivação na mesma filial e competência exige que a anterior esteja estornada e que uma nova proposta seja revisada e aprovada. O vínculo com a efetivação anterior fica registrado.
- `/api/accounting/result-closing-proposals/:id/later-movements` confere lançamentos inseridos depois da efetivação na mesma competência e filial, inclusive os que têm data contábil anterior à efetivação.
- `/api/manufacturing/boms` para criar, ativar e retirar revisões de estruturas. O planejador cria o rascunho e a gerência de produção decide a ativação.
- `/api/manufacturing/routings` registra roteiros versionados por produto, com etapas ordenadas e duração estimada. Após aprovação, novas ordens preservam o roteiro vigente na criação.
- `/api/production/orders` para abrir uma ordem com estrutura congelada, liberar e registrar a conclusão. A conclusão atualiza consumo e produto acabado na posição principal, sem custeio integrado.
- A ação `report` recebe `quantity`, `reference` e `reason` para apontar produção parcial. A ação `complete` registra as unidades restantes. Após o primeiro apontamento, a ordem precisa ser concluída pelo fluxo de produção.
- As ações `report` e `complete` aceitam `lotCode` e a lista opcional `inputLots` com SKU, código do lote e quantidade. Os insumos identificados exigem saldo conferido e disponível na filial. `/api/production/lots` mostra as origens dos insumos e as fabricações que usaram o lote.
- `/api/production/lots/export` exporta a rastreabilidade em JSON com o saldo quando o perfil também tem permissão para consultar o estoque por lote.
- `/api/stock/production-lots/reversal-evidence` mostra saldo, reservas, consumo e impedimentos observados para conferência de um possível estorno da produção.
- `/api/production/orders/:id/actions/reverse-output` estorna um apontamento integral de lote conferido, sem uso posterior ou insumo identificado, e repõe os insumos dos movimentos originais.
- O dossiê e a fila de lotes mostram a evidência do estorno quando houver. A fila aceita `reversalStatus=REVERSED` ou `NOT_REVERSED`.
- A ação `loss` registra unidades perdidas com quantidade, referência e justificativa. A perda consome insumos proporcionais e reduz o saldo da ordem. A inspeção de ordem concluída usa a quantidade efetivamente fabricada.
- A ação `reverse-loss` exige o identificador do apontamento e justificativa da gerência de produção. O estorno devolve os insumos da perda e, se a ordem estiver concluída e ainda não tiver inspeção, reabre o saldo.
- `/api/production/orders/:id/route-execution` registra minutos reais nas etapas do roteiro congelado durante a execução da ordem. A consulta apresenta totais por etapa e histórico paginado.
- `/api/production/route-execution/worklist` lista etapas de ordens liberadas e permite filtrar as que já têm apontamento de tempo.
- `/api/production/orders/:id/route-execution/steps/:sequence/actions/:action` registra o início ou encerramento da etapa, com autoria e justificativa. O início exige o encerramento da etapa anterior do roteiro congelado.
- Após o primeiro evento de uma etapa, a ordem exige o encerramento de todo o roteiro antes de concluir a produção ou registrar um apontamento que esgote o saldo da ordem.
- `/api/quality/inspections` para inspecionar ordens concluídas e acompanhar tratamentos corretivos. A medição e a resolução ficam registradas, e o fluxo não move ou bloqueia estoque.
- `/api/quality/specifications` registra revisões de critérios por SKU e filial. O inspetor propõe amostra mínima e limite de unidades defeituosas, a gerência ativa a revisão e a inspeção preserva os critérios aplicados.
- `/api/maintenance/assets` e `/api/maintenance/orders` para ativos operacionais e ordens de serviço por filial. O piloto registra indisponibilidade, abertura, início, conclusão e cancelamento com histórico.
- `/api/maintenance/plans` cria planos preventivos com primeiro vencimento e intervalo em dias. O planejador pode gerar uma ordem da próxima ocorrência vencida, pausar ou retomar, com controle de versão e histórico no detalhe do plano.
- `/api/maintenance/plans/deadlines` agrega ocorrências preventivas vencidas e próximas do prazo com ordens abertas, usando o fuso cadastrado de cada plano.
- `/api/maintenance/plans/coverage` resume ativos com plano preventivo ativo, apenas planos pausados ou nenhum plano e mostra o próximo prazo ativo.
- `/api/maintenance/orders/worklist` prioriza indisponibilidades ativas, ordens em andamento e solicitações. A consulta aceita filtros de tipo e prioridade e paginação por cursor.
- `/api/planning/demand-forecast/backtest` compara previsões históricas com expedições observadas por SKU e filial. Cada estimativa usa competências anteriores ao mês avaliado.
- `/api/planning/demand-forecast/backtest/export` baixa a avaliação em JSON versionado com os mesmos filtros da consulta.
- `/api/maintenance/orders/:id/parts` lista ou reserva peças. O técnico pode consumir uma reserva durante a execução. A conclusão ou o cancelamento libera as reservas remanescentes na mesma transação da ordem.
- `/api/maintenance/orders/:id/part-cost-evidence` confere consumos e estornos aprovados com os movimentos físicos. A consulta mostra o consumo líquido por SKU e identifica itens sem base de custo.
- `/api/maintenance/orders/:id/part-cost-basis` registra a base de custo interna documentada de uma ordem concluída, com revisão independente. A consulta sinaliza a base desatualizada quando o consumo líquido muda.
- `/api/maintenance/orders/:id/part-posting-preview` mostra partidas indicativas de bases vigentes, com a competência da conclusão no fuso contábil da empresa e a situação do período. A prévia é somente leitura.
- `/api/maintenance/orders/:id/part-posting-drafts` guarda uma preparação de partidas com revisão independente. A preparação preserva a evidência usada e indica se o retrato ficou desatualizado. A seleção de uma proposta aprovada com `draftId` informa os impedimentos para lançamento, incluindo a falta de vínculo à valoração de estoque.
- `/api/maintenance/part-account-mappings` registra o mapeamento revisado de despesa e estoque por filial e moeda. A prévia usa as contas aprovadas que continuam postáveis no plano vigente.
- `/api/maintenance/asset-links` registra solicitações de vínculo ou desvínculo entre ativos de manutenção e bens patrimoniais da filial. A gerência patrimonial decide em etapa separada. O vínculo preserva a referência mesmo após a baixa do bem, e a depreciação segue no módulo patrimonial.
- `/api/projects` para orçamento, prazo, marcos e apontamentos de tempo com revisão por outro perfil. Horas e orçamento têm unidades próprias e não geram faturamento.
- `/api/projects/milestone-deadlines` apresenta os prazos pela data local da filial, a situação do aceite formal e a evidência das medições.
- O resumo por projeto distingue marcos sem solicitação de aceite, aguardando revisão e aceitos. Os totais de prazo abrangem os marcos ainda pendentes no recorte filtrado.
- `/api/projects/:id/milestones/:milestoneId/acceptances` registra evidência de aceite, com vínculo opcional a uma medição aprovada no mesmo marco. A decisão cabe à controladoria em revisão independente.
- `/api/crm/opportunities` para registrar e evoluir oportunidades até perda ou ganho e vincular pedidos da mesma filial. Para o vínculo ficar disponível, crie a venda selecionando o cliente cadastrado, que grava `customerPartner.id` no pedido.
- `/api/crm/contacts` registra contatos profissionais vinculados ao cliente, com revisão concorrente protegida por versão e ações de desativar ou reativar pela gerência comercial.
- `/api/crm/quotations` versiona as cotações de uma oportunidade, preserva itens e preços e registra a decisão comercial em etapa independente.
- `/api/crm/quotations/eligible-for-sale` lista cotações disponíveis ao vendedor. O POST em `/api/crm/quotations/:id/sales-orders` cria um único rascunho com a versão aprovada. A confirmação segue o fluxo de vendas.
- `/api/crm/service-tickets` registra atendimentos por cliente, opcionalmente ligados a vendas da filial. O agente conduz o atendimento e a gerência decide o encerramento, com histórico.
- `/api/crm/service-levels` versiona o prazo de resolução em minutos corridos. A meta fica registrada no chamado ao abrir e seu prazo original é mantido em caso de reabertura.
- `/api/crm/customer-portal/grant` permite à gerência comercial vincular ou revogar o perfil sintético da filial. `/api/customer-portal` mostra pedidos e chamados do vínculo vigente em modo local de demonstração.
- `/api/analytics/operations` para indicadores por filial sobre documentos e operações atuais. Os valores comerciais são separados por moeda e não substituem o razão contábil.
- `/api/hr/registry`, `/api/hr/teams`, `/api/hr/positions` e `/api/hr/collaborators` para organização e atribuições profissionais por filial, com leitura separada da gestão e histórico de transferências. O piloto não coleta documentos pessoais nem remuneração.
- `/api/hr/staffing-summary` apresenta posições cadastradas com e sem atribuições vigentes e a contagem de colaboradores atribuídos, por equipe e filial.
- `/api/payroll/categories`, `/api/payroll/assignments`, `/api/payroll/inputs` e `/api/payroll/preview?period=AAAA-MM` para preparar e revisar quantidades mensais conforme a atribuição no RH. Consulte os [limites do piloto de folha](src/payroll/README.md).
- `/api/transport/records` para despacho, ocorrências e entrega vinculados a uma expedição de vendas. A transportadora é um fornecedor ativo do cadastro mestre. O fluxo não emite documentos fiscais nem movimenta estoque ou pagamentos.
- `/api/transport/carrier-performance` compara despachos, entregas e tempos em trânsito por transportadora. Os indicadores de prazo usam a data de entrega informada no registro de transporte.
- `/api/transport/load-deadlines` classifica cargas com entregas pendentes pelo prazo mais próximo entre os embarques em aberto, usando a data local da filial.
- `/api/transport/loads` permite montar cargas internas com 2 a 30 transportes prontos da mesma filial e transportadora. A liberação da carga registra a conferência e cada transporte conserva seu fluxo de despacho.
- `/api/transport/loads/:id/freight-estimates` calcula e versiona estimativas internas de frete a partir dos componentes informados. A revisão preserva a composição e as expedições da carga.
- `/api/transport/loads/:id/freight-contracts` solicita a contratação interna a partir da última estimativa aprovada. Outro perfil decide a confirmação, e a carga depende do encerramento da contratação ativa para ser cancelada.
- `/api/fiscal/transport/sources` e `/api/fiscal/transport/previews` para preparar e revisar versões internas de CT-e e MDF-e com o registro de transporte e a expedição vinculada. Consulte os [limites da pré-conferência](src/transport-fiscal/README.md).
- `/api/fiscal/transport/loads/:id/packet` reúne as versões mais recentes e as pendências das expedições reais da carga. A tela de conferência permite baixar esse dossiê em JSON para revisão interna.
- `/api/governance/risks` para avaliar, mitigar, revisar, encerrar e reabrir riscos da filial. O histórico audita as decisões internas, e a eficácia dos controles exige verificação própria.
- `/api/accounting/corrections` registra o estorno integral de um lançamento de abertura em competência aberta. A aprovação independente gera partidas inversas, preserva o lançamento original e permite a reconciliação com o documento de retificação.
- `/api/accounting/opening-balances/corrected-sources` lista estornos de abertura aprovados elegíveis a um novo lote corrigido. O lote vinculado preserva rastreio da abertura original e do estorno, e exige a revisão do responsável contábil.
- `/api/treasury/liquidity-plans` registra as premissas do plano por filial e moeda e exige revisão independente. A projeção deriva saldos diários, insuficiências e valores fora do horizonte a partir dos documentos atuais em aberto.
- `/api/treasury/liquidity-plans/:id/scenario` compara um plano aprovado a um saldo inicial e um limite mínimo alternativos sobre a mesma carteira, sem gravar o cenário.
- `/api/budget/allocations/:id/usage` confere o uso do orçamento aprovado por revisão de compra e separa compromissos, faturas e pagamentos. Vínculos divergentes ficam identificados no relatório.
- `/api/assets/:id/depreciation` solicita a contabilização da depreciação mensal projetada e registra a revisão independente. A aprovação em competência aberta gera partidas equilibradas e reconciliáveis no razão.
- `/api/assets/:id/acquisition` contabiliza a aquisição de ativo em uso por aporte de capital documentado. O fluxo usa o valor cadastrado, exige revisão independente e registra débito em ativo e crédito no patrimônio líquido.
- `/api/assets/:id/disposal` contabiliza baixa sem receita de ativo capitalizado. As partidas usam o custo original, a depreciação contabilizada e a perda residual, com revisão independente em competência aberta.
- `/api/governance/risks/:id/control-checks` registra testes mensais de eficácia vinculados ao risco, com método, amostra, evidência e decisão independente por revisão.
- `/api/governance/control-check-queue` reúne as revisões vigentes dos testes registrados por risco, controle e competência. A consulta prioriza revisões pendentes e ajustes solicitados.
- `/api/governance/control-test-schedules` acompanha a programação aprovada por risco, controle e competência. A situação da execução usa o teste mais recente do mesmo escopo.
- `/api/governance/control-test-schedules/overdue` mostra programações aprovadas de competências encerradas com teste ausente, em revisão ou em retrabalho. O prazo é o último dia da competência no fuso da filial.
- `/api/governance/control-test-recurrences` registra regras de recorrência a partir de programações aprovadas. A geração explícita de uma competência elegível é idempotente e cria uma programação para revisão.
- `/api/governance/risks/:id/control-test-recurrences/:recurrenceId/batch` mostra a prévia das competências elegíveis e gera em lote as programações disponíveis para revisão.
- `/api/governance/control-test-recurrences/branch-batch` permite ao responsável pelos riscos consultar e gerar uma página de recorrências aprovadas para uma competência explícita da filial.
- `/api/consolidation/groups` e `/api/consolidation/groups/:id/trial-balance?period=AAAA-MM` para o balancete de movimentos do grupo sob concessão explícita, com detalhe por empresa, contas mapeadas e moedas separadas. Conversão e eliminações estão pendentes.
- `/api/consolidation/groups/:id/trial-balance/export?period=AAAA-MM` baixa o balancete do grupo e da competência em `balancete-consolidado.json`, com `schemaVersion: 1`, valores exatos em unidades monetárias mínimas como texto, totais por moeda e detalhe por empresa. Aplica a mesma concessão explícita da consulta.
- `/api/consolidation/groups/:id/elimination-preview` lista linhas mapeadas de compras e vendas. O POST calcula contrapartidas a partir de duas linhas em empresas distintas, com valores opostos e moeda idêntica. A seleção do operador identifica o par para conferência interna.
- `/api/consolidation/groups/:id/reconciliations` guarda o par de lançamentos e uma referência de evidência por empresa. O revisor independente aprova ou rejeita o registro. A aprovação revalida a prévia e mantém as linhas reservadas. A rejeição permite reutilizá-las. O processo serve ao controle interno e mantém os livros contábeis intactos.
- `/api/budget/registry`, `/api/budget/centers` e `/api/budget/allocations` para centros de custo e aprovação de limites. Uma compra opcionalmente vinculada a um centro e período reserva saldo no envio e confirma o compromisso na aprovação. A revisão ou o cancelamento libera a versão anterior conforme o estado da compra.
- `/api/assets` e `/api/assets/:id/schedule` para registrar ativos, ativação, baixa e projeção de depreciação linear mensal com valor residual. Consulte a projeção separadamente do razão contábil.
- `/api/bank/statements` aceita extrato normalizado em JSON. A conciliação pela ação `reconcile` da compra pode informar `statementEntryId` e `paymentId` para verificar o valor, a moeda, a direção e a filial em uma única transação. Os dados importados são declarações do operador.
- A ação `reconcile` da venda vincula um crédito importado ao recebimento com `receiptId`, `statementEntryId` e `reason`. O crédito precisa corresponder à filial, moeda e valor do recebimento.
- A ação `unreconcile` da venda exige os mesmos campos e a `version` do vínculo. A decisão fica no histórico do recebimento e libera o crédito para outra conciliação. Os lançamentos do recebimento são preservados.
- As ações bancárias da venda também aceitam `refundId` para conciliar ou desconciliar o reembolso com um débito da mesma filial, moeda e valor. A operação preserva os lançamentos do reembolso e registra o histórico do vínculo.
- A ação `unreconcile` da compra recebe `paymentId`, `statementEntryId`, `version` e `reason` para desfazer a conciliação de um pagamento com extrato importado. O débito volta à fila para nova conferência, com evidência preservada no histórico.
- `/api/bank/reconciliation-worklist?asOf=AAAA-MM-DD` mostra itens ainda sem conciliação, idade e somas separadas por origem, direção e moeda. Aceita filtros opcionais `currency`, `direction` e `limit`. A data de referência recorta os registros atuais e serve para calcular sua idade.
- O campo `agingBuckets` totaliza as pendências do mesmo recorte nas faixas de 0 a 7, 8 a 30, 31 a 60 e 61 dias ou mais, além do limite da lista.
- `/api/fx/quotes` registra cotações declaradas por par, data e fonte, com revisão segregada. `/api/fx/conversions` simula conversão com escala explícita e informa a versão da taxa usada. Use `quoteId` para reproduzir uma versão aprovada específica.
- `/api/regulatory/changes` registra mudanças, fontes e evidências de preparação, simulação, revisão e ativação. O registro documenta o processo e não altera o motor de regras.
- `/api/tax-rules` registra e revisa versões sintéticas por jurisdição, operação e vigência. `/api/tax-rules/:id/simulate` calcula o cenário em unidades mínimas pelo identificador de uma versão aprovada e retorna a origem, a taxa e o resultado.
- `/api/fiscal/outbound/drafts` prepara a fotografia dos dados da fatura comercial e do cliente para conferência fiscal segregada. O piloto não emite XML oficial, não autoriza NF-e e não transmite dados à SEFAZ.
- `/api/privacy/requests` registra solicitações por UUID opaco, com recebimento, verificação, decisão e encerramento por perfis distintos. O fluxo não armazena documentos de identidade, não divulga dados e não executa eliminações.
- `/api/sped/ecd/preflight?period=AAAA-MM` reúne movimentos e saldos iniciais e finais por conta e moeda da filial. Use `download=1` para obter o pacote JSON de conferência interna.
- A conferência interna inclui a continuidade entre o saldo final da competência anterior e o saldo anterior da competência selecionada, por conta e moeda.
- `/api/fiscal/services` lista perfis de teste por município e documentos de serviço em preparação. Perfis versionados e revisão segregada são usados apenas no piloto, sem emissão ou conexão com o município.
- `/api/rollout/waves` registra ondas por filial e exige evidências de treinamento, migração, conciliação e retorno antes de avançar. A aplicação não executa ações de implantação.
- `/api/rollout/waves/:id/parallel-run` reúne comparações diárias entre ERP e legado. A autorização interna de corte exige checklist preenchido e pelo menos dois dias com comparações revisadas e sem divergências.
- `/api/rollout/waves/:id/rehearsals` vincula ao corte autorizado as referências do ensaio e da restauração, as contagens e o prazo medido. A confirmação é independente e exige contagens iguais e cumprimento do prazo. A execução da restauração segue o processo operacional externo.
- `/api/rollout/waves/:id/cutover-windows` registra janela, público e referência de comunicação de um corte autorizado. A última revisão confirmada fica vigente. A comunicação é realizada pelas equipes responsáveis.
- `/api/rollout/waves/:id/support` acompanha rejeições de documentos, conciliação, desempenho e outras ocorrências pós-corte. A resolução exige evidência e o encerramento exige revisão independente.
- `/api/rollout/waves/:id/exceptions` registra decisões internas de interrupção e retomada com evidência e revisão independente. A retomada exige o encerramento de todas as ocorrências graves da onda.
- `/api/rollout/waves/:id/evidence-bundle` reúne checklist, operação paralela, ensaios, comunicação, suporte e decisões da onda em um dossiê de conferência. Com `download=1`, a consulta exporta o JSON.
- `/api/rollout/waves/:id/evidence-attestations` congela o dossiê de uma onda para conferência independente e preserva suas lacunas e a decisão no histórico interno.
- `/api/rollout/waves/:id/evidence-attestations/:attestationId/comparison` compara o dossiê conferido com o estado atual e indica mudanças, lacunas e seções cujo histórico é parcial.
- `/api/rollout/evidence-attestation-worklist` lista, por filial, ondas sem conferência confirmada e conferências desatualizadas ou inconclusivas.
- `/api/rollout/evidence-attestation-worklist/export` exporta uma página dessa fila em JSON versionado e aceita o mesmo cursor de consulta.
- `/api/rollout/pilot-acceptances` e sua exportação JSON permitem filtrar a conclusão das ondas por datas inclusivas em UTC com `concludedFrom` e `concludedTo`. Cada limite é opcional. A data de conclusão vem do histórico da onda e o recorte é aplicado antes da contagem e da paginação.
- `/api/crm/service-tickets/sla-queue` reúne chamados vencidos, próximos do vencimento, dentro do prazo, sem meta e resolvidos com atraso. O prazo vem da meta fixada na abertura de cada chamado.
- `/api/crm/service-tickets/:id/escalations` registra um escalonamento interno por ciclo de chamado vencido, com evidência, prazo original e ciência independente da gerência.
- `/api/crm/service-tickets/escalation-queue` reúne escalonamentos por situação da ciência e identificação do responsável. A fila mantém as pendências de chamados encerrados.
- `/api/crm/service-tickets/escalation-queue/summary` totaliza por autor do escalonamento, mantendo os filtros, o escopo da filial e a contagem de pendências em chamados encerrados.
- `/api/planning/resource-calendar` registra revisões diárias de horários e dias fechados por recurso. As datas configuradas limitam reservas e sugestões, e uma revisão que conflita com reservas ativas é bloqueada.
- `/api/planning/resource-calendar/weekly` registra regras por dia da semana e vigência. Configurações de data específica prevalecem, e a agenda recusa revisões incompatíveis com reservas ativas.
- `/api/analytics/operations/history` apresenta séries mensais por filial de produção, qualidade, solicitações de manutenção e movimentos de caixa por moeda. O mês atual aparece como parcial.
- `/api/analytics/operations/history/export` exporta as mesmas séries em JSON versionado com o período consultado e os valores exatos.
- `/api/projects/:id/staffing` planeja alocações individuais em intervalos cobertos pelo vínculo de RH da filial. O fluxo impede sobreposição de alocações e preserva liberações no histórico.
- `/api/projects/:id/labor-costs` apura mão de obra mensal a partir de apontamentos aprovados e tarifa explícita, com revisão independente e registro interno do resultado.
- `/api/projects/:id/indirect-costs` registra custos indiretos documentados por competência e moeda. A aprovação independente libera o valor para os totais internos do projeto.
- `/api/projects/:id/financial-overview` consolida custos internos aprovados e preparações de cobrança por competência e moeda. O saldo acumulado do orçamento considera apenas custos na moeda do projeto.
- `/api/projects/:id/financial-overview/export` exporta a execução financeira em JSON versionado com a mesma competência e os valores monetários exatos.
- `/api/projects/:id/budget-revisions` versiona propostas de alteração do orçamento com evidência e revisão independente. A aprovação atualiza o limite vigente e preserva os valores anterior e original.
- `/api/projects/:id/contract` registra um acordo interno e as medições vinculadas aos marcos. Medições em revisão e aprovadas consomem o saldo acordado; a revisão é independente.
- `/api/projects/:id/billing` prepara a cobrança interna com o valor integral da medição aprovada, vincula a evidência de origem e exige revisão independente.
- `/api/quality/inspections` e a exportação JSON aceitam `pendingDays` de 0 a 3650 para filtrar tratativas abertas ou atribuídas. A idade conta períodos completos de 24 horas desde a inspeção e aparece em `treatment.pendingDays`.
- `/api/quality/purchase-quarantine` retém quantidades fisicamente separadas de recebimentos ativos de compras. A retenção protege o saldo genérico e a liberação exige outro responsável.
- `/api/quality/purchase-quarantine/:purchaseId/:holdId/samples` registra amostras documentadas com revisão independente. Se houver amostragem, a liberação exige aprovação da revisão vigente dentro do limite de defeitos.
- `/api/quality/purchase-quarantine/sampling-report` agrega amostras por fornecedor e SKU. Os totais usam a última amostra revisada por retenção e mostram reinspeções em contagem separada.
- `/api/quality/supplier-corrective-actions` acompanha ações corretivas vinculadas a amostras rejeitadas. Um operador designado registra a tratativa, e a gerência revisa a evidência.
- `/api/quality/supplier-corrective-actions/:id/dossier` reúne amostra de origem, tratativas, revisão, prazo e situação atual da retenção. `download=1` exporta o dossiê JSON com o mesmo controle de acesso da consulta.
- `/api/quality/supplier-corrective-actions/summary` agrega ocorrências, reinspeções rejeitadas e ações corretivas por fornecedor e SKU. A data local da filial orienta os indicadores de prazo.
- `/api/quality/supplier-corrective-actions/summary/export` exporta a mesma consulta em CSV e indica no cabeçalho `X-ERP-Export-Truncated` se existem resultados além do limite.
- A fila de ações corretivas admite prazo informado na atribuição e filtros por situação do prazo conforme a data local da filial.
- `/api/procurement/supplier-delivery` compara quantidades pedidas e recebidas por SKU, com duração desde a aprovação e situação do prazo quando foi informado no pedido.
- `/api/procurement/supplier-delivery/worklist` lista os itens ainda pendentes após os recebimentos e classifica os pedidos pelo prazo de entrega local.
- `/api/purchases/:id/receipt-review` confere por SKU as quantidades pedidas, recebidas, estornadas e pendentes, com as evidências do pedido.
- A conferência do pedido também compara o faturamento interno com o pedido e os recebimentos vigentes e mostra notas bloqueadas e estornadas separadamente.
- `/api/ops/alerts` permite à operação técnica registrar sintomas por filial, com gravidade e evidência. A controladoria reconhece e encerra os alertas com histórico auditável.
- O resumo de alertas pendentes agrupa por categoria, gravidade e tempo desde o registro, incluindo os registros fora da página de detalhes.
- O detector HTTP usa contagens agregadas por filial e instância e registra um alerta por janela de cinco minutos quando observa ao menos dez respostas elegíveis, cinco falhas e taxa de falhas de pelo menos 20%.
- `/api/ops/metrics/history` consulta contagens persistidas por filial em janelas de cinco minutos, com segregação de erros 4xx e 5xx. `ERP_METRICS_RETENTION_DAYS` define a retenção do processo e o limite de consulta entre 1 e 30 dias, com padrão de 7 dias. Use o mesmo valor nos processos que compartilham o banco.
- O campo `coverage` do histórico informa quantos intervalos completos têm amostras persistidas, quantos estão sem amostras e se há amostras do intervalo ainda em curso.
- `/api/catalog/imports/batches` mostra contagens, linhas de origem e versões registradas nos novos lotes de importação. A controladoria registra a decisão de conferência com evidência.
- `/api/stock/opening-batches/:id/reconciliations` compara a origem de um lote de estoque aplicado com seus movimentos de abertura. A decisão independente fica vinculada à evidência por SKU.
- `/api/maintenance/orders/:id/part-reversals` registra retorno parcial ou integral de peças consumidas. A aprovação repõe estoque na mesma filial, com limite no consumo original e preservação do histórico.
- `/api/planning/demand-forecast` projeta a demanda do próximo mês por SKU e filial. A média recente usa meses completos consecutivos. A estimativa sazonal compara o mês-alvo em anos anteriores e exige pelo menos dois períodos com expedições registradas.
- `/api/tax-rules/publications` registra evidência de publicação de uma versão sintética em ambiente de teste. A confirmação independente pode estar vinculada a uma mudança regulatória aprovada da mesma jurisdição.
- `/api/regulatory/changes/deadlines` prioriza mudanças em aberto pela vigência registrada no fuso da filial e apresenta as evidências de preparação e simulação do ciclo atual.
- `/api/planning/materials` estima as necessidades por data a partir da demanda informada, das estruturas ativas e do estoque disponível da filial. Pode receber políticas e recebimentos previstos para o cenário e gera sugestões sem efetuar compras ou abrir ordens.
- `/api/planning/policies` lista ou versiona estoque de segurança e prazo de reposição por SKU e filial. A simulação devolve as versões vigentes dos SKUs do cenário e dos seus componentes.
- `/api/planning/capacity` simula a distribuição dos minutos restantes de ordens selecionadas pelos dias de capacidade informados. A consulta usa os roteiros congelados e seus tempos já apontados, sem agendar ordens.
- `/api/planning/resources` cadastra recursos da filial e `/api/planning/schedule` agenda etapas do roteiro congelado no horário local. A agenda rejeita sobreposições no recurso ou na ordem e mantém histórico de cancelamentos.
- `/api/planning/schedule/suggestion` procura o primeiro intervalo livre de uma etapa entre recursos candidatos, em uma janela de até 31 dias. O agendamento confirma a disponibilidade na gravação.
- `/api/planning/schedule/simulation` aplica a mesma pesquisa a até 12 etapas em ordem de prioridade. Os horários sugeridos para etapas anteriores são tratados como ocupados na mesma simulação.
- Na consulta de políticas, use `prefix` para buscar SKUs ou `sku` para ver seu histórico, com paginação por `cursor`. `/api/planning/policies/compare` recebe `sku`, `from` e `to` para comparar as revisões vigentes em duas datas.
- `/api/planning/proposals` registra as sugestões recalculadas a partir do cenário e as envia para decisão independente em `/api/planning/proposals/:id/review`. A decisão fica associada à versão registrada do cenário e não gera compras ou ordens automaticamente.
- `/api/planning/proposals/:id/production-orders` converte uma sugestão aprovada de fabricação em rascunho. O planejador informa o número da linha e a justificativa. A ordem adota a estrutura de produto ativa na conversão e segue o fluxo usual de liberação.
- `/api/planning/proposals/purchases` mostra as sugestões de compra aprovadas para o solicitante da filial. Em `/api/planning/proposals/:id/purchases`, o solicitante escolhe a linha, informa fornecedor cadastrado, preço unitário e justificativa e cria uma única requisição em rascunho.
- `/api/catalog/partners` e `/api/catalog/products` para cadastro por empresa. O perfil de dados mestres pode cadastrar itens e parceiros e registrar revisões com a versão atual. Novas compras podem referenciar um parceiro ativo por `supplierId`.
- `GET /api/catalog/products/export` exporta uma página do cadastro de produtos em JSON versionado. O arquivo mantém o cursor da consulta, os campos da listagem e o cursor da próxima página.
- `GET /api/catalog/partners/export` exporta os metadados de uma página do cadastro de parceiros da empresa em JSON versionado. O arquivo mantém o cursor da consulta e o da próxima página. Os campos cadastrais exportados são identificador interno, país fiscal, tipo, situação e versão.
- A listagem e a exportação de parceiros aceitam `auditCoverage=1` para conferir os metadados vigentes com a trilha da mesma empresa. `auditStatus=MATCHED|MISSING|DIVERGENT` filtra o resultado. A resposta informa a situação por registro e os totais do recorte antes da paginação. A conferência considera identificador interno, país fiscal, tipo, situação e versão.
- `/api/localization/nif/validate` verifica a estrutura do NIF de Portugal. Cadastros de parceiros aceitam `taxCountry` `BR` ou `PT`. A situação cadastral requer confirmação oficial.
- `/api/localization/cross-border/sources` e `/api/localization/cross-border/preflight` conferem documentos de compras ou vendas da filial com parceiro cadastrado no outro país do recorte Brasil–Portugal. A conferência apresenta origem, destino, moeda, data local e pendências cadastrais.
- `/api/localization/cross-border/evidence` registra o resultado da conferência com revisão independente. O recurso `/:id/export` devolve o JSON da evidência decidida, preservando a captura original.
- `/api/catalog/imports/preview` e `/api/catalog/imports` para validar e importar lotes de cadastros de até 100 linhas. Erros são apontados por linha, e um conflito durante a gravação reverte o lote.
- `/api/health` verifica a disponibilidade do banco. `/api/ops/metrics` exige o perfil técnico de demonstração, por exemplo `horizonte-sp-operations`, e expõe somente métricas em memória por padrão de rota desde o início do processo.
- `/api/access-review/grants` e `/api/access-review/reviews` exibem concessões de demonstração por filial e registram decisões independentes sobre o papel e a alçada capturados. O parecer documenta a revisão. O acesso efetivo continua sob o mecanismo de demonstração.
- `/api/treasury/forecast?asOf=AAAA-MM-DD` para projeção dos saldos atuais dos documentos por moeda, filial e faixa de vencimento. O relatório separa títulos bloqueados e não apresenta saldo bancário.

As mutações de compras e vendas exigem `Idempotency-Key`. Repetir a operação com a mesma chave, escopo e conteúdo devolve o primeiro resultado. O mesmo identificador com conteúdo diferente gera conflito. As mudanças de estoque e de documentos são transacionais.

## Verificação

```powershell
npm test
$env:ERP_TEST_DATABASE_URL = 'postgresql://erp_local:erp_local@127.0.0.1:5442/erp_local'
npm run test:integration
```

O teste de integração cria e derruba um esquema descartável identificado por UUID. Use um banco dedicado ao desenvolvimento ou a testes.
