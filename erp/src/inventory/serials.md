# Cadastro de números de série

O almoxarifado registra o SKU ativo, o número de série e uma referência da conferência física. A combinação de empresa, SKU e série é única. A consulta é restrita à filial do registro e combina os códigos exatos de SKU e série com a situação cadastral `REGISTERED` ou `RETIRED`. Uma controladoria independente pode encerrar o registro com referência e justificativa próprias, mantendo o registro original e o parecer no histórico.

O cadastro registra a identificação física declarada. A quantidade disponível é apurada por filial e SKU. Transferência e venda por número de série exigem fluxos operacionais próprios.

O painel baixa o recorte consultado em JSON versionado por `GET /api/stock/serials/export`. O arquivo inclui `schemaVersion`, os filtros normalizados `sku` e `serial`, o filtro `status` quando aplicado, os registros e o indicador `truncated` quando houver mais de 100 resultados. O download usa as mesmas permissões e o mesmo escopo da filial que a consulta.

Para paginar, use `limit` de 1 a 100 e reaplique os filtros enviando `nextCursor` como `cursor`. A ordem é decrescente por data de registro e UUID. A lista e o download informam `total` em texto decimal para todo o recorte, mesmo em uma página vazia.

Use `recordedThrough=AAAA-MM-DD` para reconstruir a situação cadastral e física ao fim da data escolhida em UTC. O filtro considera apenas os cadastros, encerramentos, solicitações e pareceres registrados até esse momento, inclusive para totais, cursores e exportação. No painel, o recorte histórico oferece consulta e download da lista.

O link de dossiê individual no painel histórico preserva o corte. `GET /api/stock/serials/:id/export?recordedThrough=AAAA-MM-DD` exporta o cadastro, as solicitações de saída e retorno, os pareceres e os movimentos registrados até o fim da data UTC. Uma solicitação já registrada com parecer posterior aparece pendente. Uma série cadastrada após a data consultada permanece fora do recorte.

O filtro `physicalStatus` combina com os demais antes do limite e aparece no JSON quando informado. A lista e o dossiê identificam o ciclo físico como `NO_MOVEMENT` (sem movimento efetivado ou pendente), `ISSUE_PENDING` (saída em revisão), `ISSUED` (saída registrada), `RETURN_PENDING` (retorno em revisão) ou `RETURNED` (retorno registrado). Uma solicitação rejeitada conserva o estado físico anterior. Um retorno aprovado repõe uma unidade no estoque genérico e mantém a série encerrada.

`GET /api/stock/serials/:id/export` baixa o dossiê individual da série a partir do painel. No mesmo retrato da filial, o arquivo reúne cadastro, encerramento, saídas, retornos e movimentos físicos vinculados às solicitações, com quantidades em texto e identificação da origem. Cada grupo de histórico exibe até 100 registros e tem indicador próprio de truncamento.

## Saída física por série

O almoxarifado registra uma solicitação por série ativa e informa a evidência de que a unidade conferida pertence ao saldo livre da filial. A solicitação aguarda avaliação da controladoria. A revisão deve partir de uma identidade diferente de quem cadastrou a série e de quem solicitou a saída. A aprovação movimenta uma unidade pelo controle de estoque existente e encerra o registro da série na mesma transação. O saldo reservado e os lotes protegidos permanecem indisponíveis para essa saída. O motivo e a evidência ficam no histórico da série. Uma rejeição permite uma nova solicitação. O encerramento cadastral por si só segue como outra ação e aguarda a decisão quando há uma saída física em análise.

`GET /api/stock/serials/:id/issues/export` baixa o histórico de saídas físicas da série em JSON versionado. O arquivo inclui `schemaVersion`, `serialId`, evidências, autoria, pareceres e `truncated`. A exportação usa as mesmas permissões por filial e o limite de 100 solicitações da consulta.

## Retorno físico ao estoque

O almoxarifado vincula a conferência da unidade recebida à saída física aprovada da mesma série e filial. A controladoria independente decide a solicitação. A aprovação repõe uma unidade no estoque genérico, registra o movimento vinculado ao retorno e conserva a série encerrada como evidência do ciclo físico. Uma saída admite apenas um retorno aprovado, e solicitações rejeitadas permitem nova conferência. O retorno de uma unidade envolve o estoque operacional da filial.

`GET /api/stock/serials/:id/returns/export` baixa os retornos da série em JSON versionado. O arquivo inclui `schemaVersion`, `serialId`, solicitações com evidência física e vínculo à saída, autoria, pareceres e `truncated`. A exportação usa as mesmas permissões e o limite de 100 retornos da consulta por filial.
