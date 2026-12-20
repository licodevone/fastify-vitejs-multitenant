# Inventário cíclico do piloto

O estoquista abre uma contagem para um SKU com posição existente na filial e informa a quantidade física inteira. O controlador, com identidade diferente de quem abriu e de quem contou, aprova ou rejeita com justificativa. A aprovação ajusta apenas o saldo físico e preserva reservas. O movimento aponta para a contagem e pode ser consultado com a trilha de abertura, submissão e decisão.

A aprovação exige a mesma posição e o mesmo último movimento observados na abertura. Uma sequência de movimentações que termine no mesmo saldo também exige nova contagem. Uma contagem obsoleta ou cujo saldo ficaria abaixo da reserva pode ser rejeitada para liberar outra contagem.

O fluxo usa uma posição por SKU e filial. A aprovação aplica um ajuste quantitativo, sem avaliação monetária ou lançamento no razão. Lotes, endereços, unidades fracionárias, custeio da diferença e contabilização dos ajustes de inventário ficam pendentes.

## Histórico de estoque

`GET /api/stock/movements?sku=ABC-01&from=2026-12-01&to=2026-12-31` consulta os movimentos de um SKU na filial do perfil. Estoque e controle podem consultar. As datas são inclusivas e usam o fuso do estabelecimento, conforme a localização e a configuração contábil. O filtro usa a data em que o movimento foi registrado no estoque. Na carga de compras legadas, essa data é a do registro da migração.

Cada linha preserva a origem, a referência interna, a variação física e a variação da reserva. Os saldos após o movimento são calculados na ordem crescente dos identificadores, incluindo os registros anteriores ao recorte. Quantidades e identificadores são devolvidos como texto decimal para manter a precisão. A tela pode consultar até 100 linhas por página em ordem decrescente. Use `nextCursor` como `cursor` para continuar com os mesmos filtros.
# Transferências entre filiais

Uma pessoa do estoque registra itens ativos, quantidades inteiras e referência única na filial de origem. A expedição baixa o saldo disponível para movimentos genéricos na origem e torna a transferência visível ao destino. Outra pessoa na filial de destino registra o recebimento por SKU, em etapas ou de uma vez. Cada etapa credita apenas as unidades recebidas e grava um movimento vinculado à transferência na filial responsável.

O estoque em trânsito permanece identificado pelo saldo a receber. Quando o saldo chega a zero, a transferência fica recebida. O cancelamento se aplica ao rascunho, antes de qualquer baixa. Reservas e lotes protegidos seguem os controles já usados no estoque. Documentos fiscais e devoluções de trânsito seguem processos próprios.

O recebimento aceita `items` com SKU e quantidade e exige uma `receiptReference` única na transferência quando os itens são informados. Sem `items`, o comando recebe todo o saldo pendente e aceita a referência como campo opcional. O histórico preserva as quantidades de cada etapa e a referência informada.
# Transferência de lotes identificados

Cada item da transferência admite um código de lote junto ao SKU. A expedição exige saldo reconciliado e disponível do lote, sem bloqueio de qualidade ou vencimento na origem. O sistema preserva o apontamento de produção original e grava a saída por lote na mesma transação que atualiza o estoque.

Cada recebimento confirma a combinação de SKU e lote. O saldo recebido entra em custódia identificada na filial de destino e aparece entre as unidades protegidas. A custódia pode ser consultada com o lote, a validade e a origem. A venda, a transferência seguinte e outras baixas de unidades em custódia aguardam um fluxo próprio de liberação.
