# Preparação fiscal de saída em ambiente de testes

O faturamento registra uma preparação a partir de uma fatura operacional da própria filial, em reais, sem devolução registrada. O cliente associado à venda precisa manter a mesma versão de cadastro e um CNPJ estruturalmente válido. Identificação do cliente, itens, referências de expedição e valores são copiados da origem. Cada fatura operacional admite uma única preparação, inclusive depois do arquivamento.

A revisão fiscal de outro responsável repete as verificações antes de marcar o registro como conferido para testes. O revisor pode arquivar rascunhos ou preparações conferidas sem remover o histórico. Uma conferência posterior depende do estado atual da origem. A marcação anterior registra apenas a decisão tomada naquele momento.

O painel filtra as preparações por situação. `GET /api/fiscal/outbound/drafts` aceita `status=DRAFT`, `status=READY` ou `status=CANCELLED`, combinável com `saleId`. A consulta aplica ambos os filtros antes do limite de 100 registros da filial. Com `status` omitido, a consulta inclui todas as situações. Valor inválido retorna 400.

O painel baixa os metadados do último recorte consultado em JSON versionado pela rota `GET /api/fiscal/outbound/drafts/export`. Com as mesmas permissões e filtros da lista, o arquivo inclui os identificadores da preparação e da venda, situação, ambiente, datas do fluxo e indicador de truncamento quando há mais de 100 resultados. A projeção exclui dados do cliente, referências de fatura, conteúdo comercial e justificativas.

Lista e exportação aceitam `limit` de 1 a 100 e `cursor` com o UUID da preparação que encerrou a página anterior. O painel mantém ambos os filtros ao navegar. O cursor usa a data de criação e o UUID em ordem decrescente e continua válido se a preparação usada como referência mudar de situação. `filteredCount` é o total textual antes da paginação e `nextCursor` é nulo no fim do recorte. O JSON baixa os metadados da página exibida.

Cada linha do painel permite baixar o dossiê individual em `GET /api/fiscal/outbound/drafts/:id/export`. O JSON versionado reúne a fatura de origem, o retrato do cliente e das linhas, os valores e os dados registrados de revisão e arquivamento. O download privado aplica os mesmos perfis e o mesmo escopo de empresa e filial da listagem.

Use `asOf=AAAA-MM-DD` na fila ou nos downloads para consultar as preparações registradas até o fim do dia em UTC. O recorte recompõe a situação da preparação e os dados de revisão e arquivamento disponíveis naquela data. O filtro de situação, a contagem e a paginação operam sobre o recorte histórico. A comparação com a origem continua consultando a fatura atual. As ações de revisão e cancelamento ficam disponíveis na visão atual.

**Comparar com a origem atual** consulta `GET /api/fiscal/outbound/drafts/:id/comparison`. O relatório mostra correspondência, mudanças por seção ou o motivo da indisponibilidade da origem. Quando a fatura está disponível, a comparação associa cada item à sua expedição e SKU, separando linhas correspondentes, alteradas, incluídas ou removidas. O painel e o JSON registram posição, quantidade, preço unitário e total em cada lado disponível, sem repetir os dados do cliente. Use `download=1` para baixar o mesmo relatório em JSON. A consulta usa um retrato consistente do banco. A decisão de revisão revalida a origem antes de gravar.

`shipmentTotals=1` acrescenta a conferência por expedição, com contagem de linhas, valores da preparação e da origem atual e a diferença em unidades monetárias mínimas. Os valores são textos exatos. Expedições presentes em apenas uma base têm valor zero na outra. Origem indisponível retorna `shipmentComparison: null`. O painel e o download usam essa opção.

Os filtros combináveis `lineStatus=MATCHED|CHANGED|ADDED|REMOVED` e `shipmentId` (identificador exato da expedição) recortam as linhas exibidas e acrescentam `lineComparison.filteredCount`. O diagnóstico, o resumo de linhas e os totais por expedição continuam refletindo toda a fatura. O painel e o JSON preservam o mesmo recorte.

Este piloto opera em ambiente de testes e todos os registros preservam o estado fiscal não verificado. O módulo não emite NF-e, não gera XML oficial nem numeração fiscal e não calcula tributos ou envia dados à SEFAZ. O cancelamento apenas arquiva a preparação interna.
