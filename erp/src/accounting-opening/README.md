# Abertura contábil por filial

O perfil de controle registra a referência do legado, o primeiro mês de operação, a moeda e de 2 a 100 contas distintas com lançamento permitido. Informe débitos e créditos em unidades monetárias menores, com um único lado positivo por conta. A validação usa inteiros exatos e exige igualdade entre os totais da mesma moeda.

A gerência contábil verifica os valores contra o balancete do legado e decide em outra identidade. A aplicação confere novamente as contas, exige um período aberto e registra as partidas no primeiro dia do mês conforme o fuso contábil da empresa. A filial pode aplicar um lote de abertura original por moeda. A decisão e as partidas são gravadas na mesma transação e a conciliação compara o diário com o lote aprovado.

Após um [estorno integral aprovado](../accounting/README.md), o controle pode enviar outro lote com a referência do saldo corrigido e o identificador do estorno em `correctionId`. O novo lote usa a mesma moeda e uma competência igual ou posterior à do estorno. Cada estorno admite um único lote corrigido em revisão ou aplicado. A rejeição conserva sua trilha e libera o estorno para nova preparação. A reaplicação aprovada entra no balancete como ajuste de abertura da competência escolhida. O lançamento original, o estorno e a reaplicação permanecem disponíveis para conferência.

`GET /api/accounting/opening-balances` aceita `status` (`DRAFT`, `APPLIED` ou `REJECTED`), `q` (trecho literal de até 120 caracteres da referência, sem distinção de maiúsculas e minúsculas), `periodFrom`, `periodTo` e `currency`. Os limites de competência são inclusivos no formato `AAAA-MM`; a moeda usa três letras maiúsculas. Os filtros são aplicados no escopo da filial antes da paginação.

`account` seleciona lotes que contenham o código completo de uma conta. `origin=INITIAL` seleciona aberturas iniciais e `origin=CORRECTED` seleciona reaplicações vinculadas a estornos. A consulta e o JSON preservam todas as partidas de cada lote encontrado.

`GET /api/accounting/opening-balances/export` baixa o mesmo recorte em JSON versionado. As duas rotas aceitam `limit` entre 1 e 100 e `cursor` com o UUID de um lote desta filial. Quando a paginação é solicitada, a resposta informa `total` textual para todo o recorte e `nextCursor` para continuar na ordem decrescente de registro. O painel exibe 50 lotes por página. O arquivo mantém as partidas em unidades monetárias menores inteiras, a moeda, as referências do legado e de estorno, a situação e a autoria do registro e da decisão.

`GET /api/accounting/opening-balances/:id/export` baixa o dossiê individual a partir do painel. O arquivo inclui o lote, os totais exatos de débito e crédito em texto, o instante de efeito contábil e a identificação do lançamento original no razão quando o lote foi aplicado. Lotes pendentes ou rejeitados têm `ledgerEntry: null`. O download usa os mesmos perfis e escopo da consulta de saldos de abertura.
