# Abertura contábil por filial

O perfil de controle registra a referência do legado, o primeiro mês de operação, a moeda e de 2 a 100 contas distintas com lançamento permitido. Informe débitos e créditos em unidades monetárias menores, com um único lado positivo por conta. A validação usa inteiros exatos e exige igualdade entre os totais da mesma moeda.

A gerência contábil verifica os valores contra o balancete do legado e decide em outra identidade. A aplicação confere novamente as contas, exige um período aberto e registra as partidas no primeiro dia do mês conforme o fuso contábil da empresa. A filial pode aplicar um lote de abertura original por moeda. A decisão e as partidas são gravadas na mesma transação e a conciliação compara o diário com o lote aprovado.

Após um [estorno integral aprovado](../accounting/README.md), o controle pode enviar outro lote com a referência do saldo corrigido e o identificador do estorno em `correctionId`. O novo lote usa a mesma moeda e uma competência igual ou posterior à do estorno. Cada estorno admite um único lote corrigido em revisão ou aplicado. A rejeição conserva sua trilha e libera o estorno para nova preparação. A reaplicação aprovada entra no balancete como ajuste de abertura da competência escolhida. O lançamento original, o estorno e a reaplicação permanecem disponíveis para conferência.

`GET /api/accounting/opening-balances/export` baixa em JSON versionado os mesmos 100 lotes mais recentes da consulta por empresa e filial. O arquivo inclui as partidas em unidades monetárias menores inteiras, a moeda, as referências do legado e de estorno, a situação e a autoria do registro e da decisão. A exportação aplica as permissões da consulta.
