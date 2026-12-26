# Extrato e conciliação do piloto

A tesouraria importa um lote JSON de até 100 lançamentos com código e rótulo interno da conta, referência, data, moeda, direção e valor inteiro positivo em unidades monetárias mínimas. O código identifica a conta dentro da filial. Referências iguais na mesma conta são repetidas de forma segura quando todos os dados conferem. Uma divergência reverte a gravação de todo o lote.

Cada importação confirmada retorna um `receipt` imutável com conta, autoria, horário, quantidades inseridas e repetidas e totais em unidades monetárias mínimas por moeda, direção e situação (`NEW` ou `REPEATED`). O recibo é gravado na transação da importação e uma repetição da mesma chave de idempotência devolve o recibo original. O histórico começa com as importações feitas após a migração 186.

Tesouraria e controle consultam os recibos da filial em `GET /api/bank/statements/import-receipts`, com código de conta opcional em `accountCode` e limite de 1 a 100, padrão 50. Use `nextCursor` como `cursor` para avançar no mesmo recorte. `GET /api/bank/statements/import-receipts/export` retorna a mesma página em JSON versionado com os filtros aplicados e sem referências individuais das linhas.

`POST /api/bank/statements/import-preview` permite à tesouraria conferir a importação com o mesmo JSON usado no registro. A resposta identifica empresa, filial e conta, classifica cada linha como nova, repetida ou divergente, e indica se a referência já aparece no arquivo ou no extrato registrado. Os totais cobrem as linhas declaradas por moeda, direção e situação e usam textos decimais exatos. Um rótulo de conta divergente ou uma referência com dados diferentes bloqueia o lote. A prévia lê a situação atual e a importação confere o lote na própria transação antes de gravá-lo.

A tesouraria e o controle consultam a filial. O controle vincula um débito ao pagamento registrado de uma compra ou a um reembolso de venda, ou vincula um crédito ao recebimento de uma venda, quando moeda e valor coincidem. Cada lançamento e documento financeiro admite um vínculo ativo. O extrato distingue o reembolso pelo campo `matchedRefundId`. O vínculo e a trilha no documento são gravados na mesma transação.

A consulta `GET /api/bank/statements` aceita os filtros opcionais `accountCode`, `reference`, `status`, `from` e `to`. O painel permite combiná-los para localizar linhas de uma conta por trecho literal da referência, sem distinção de maiúsculas e minúsculas, situação atual da conciliação (`MATCHED` ou `UNMATCHED`) e data bancária de lançamento. Cada limite de data é inclusivo e usa o formato AAAA-MM-DD. A paginação ordena as linhas por data de lançamento e identificador, ambos decrescentes. Envie `nextCursor` como `cursor` para avançar com os mesmos filtros. O parâmetro opcional `limit` aceita de 1 a 100 linhas e o padrão é 100. `truncated` indica que há mais linhas após a página exibida.

O campo `summary` contabiliza todas as linhas do recorte antes da paginação, separadas por moeda, direção e situação. Quantidade de linhas e total em unidades monetárias mínimas são enviados como texto decimal exato. `GET /api/bank/statements/export` baixa a mesma página, totais, cursor seguinte e indicação de truncamento em JSON, com os filtros efetivos e `schemaVersion: 1`.

O controle pode desfazer a conciliação de recebimentos e reembolsos de vendas com versão e justificativa. O lançamento importado volta a ficar disponível, e o vínculo anterior permanece no histórico do documento. O razão preserva o lançamento financeiro original.

A fila de pendências reúne lançamentos de extrato sem vínculo, recebimentos e reembolsos de clientes sem conciliação e pagamentos de fornecedores ainda registrados e pendentes. A data de referência inclui registros com data efetiva até aquele dia e define a idade em dias corridos. Recebimentos, reembolsos e pagamentos usam o fuso contábil cadastrado para a empresa. O extrato mantém a data bancária informada na importação. A situação de conciliação corresponde à consulta atual, inclusive quando a data de referência é anterior.

O controle e a tesouraria podem filtrar por moeda, direção, origem e faixa de idade. O parâmetro opcional `source` aceita `STATEMENT`, `SUPPLIER_PAYMENT`, `CUSTOMER_RECEIPT` e `CUSTOMER_REFUND`. O parâmetro opcional `ageBucket` aceita `DAYS_0_7`, `DAYS_8_30`, `DAYS_31_60` e `DAYS_61_PLUS`. Os totais de valor e quantidade são calculados para todo o recorte, separados por moeda, direção e origem. O detalhe mostra primeiro os pendentes mais antigos, com até 100 linhas e indicação de que há mais resultados. Valores e totais usam texto decimal em unidades monetárias mínimas para preservar a precisão.

O filtro opcional `accountCode` usa o código cadastrado da conta, em maiúsculas. O recorte inclui somente linhas pendentes do extrato dessa conta na filial. A combinação com uma origem de documento interno retorna uma fila vazia. A distribuição por idade também considera a conta selecionada, e a exportação registra o filtro efetivo.

O filtro opcional `reference` localiza linhas pendentes do extrato por trecho literal, sem distinção de maiúsculas e minúsculas. Pode ser combinado com a conta. Os totais e as faixas de idade usam o mesmo recorte antes do limite, e a exportação inclui o trecho consultado quando preenchido.

O campo `agingBuckets` detalha os totais nas faixas de 0 a 7, 8 a 30, 31 a 60 e 61 ou mais dias corridos. Ele considera data, moeda, direção e origem e preserva o total de cada faixa com pendências quando a seleção de idade restringe a lista e os totais do recorte.

`GET /api/bank/reconciliation-worklist/export` disponibiliza o mesmo relatório em JSON versionado (`schemaVersion: 1`), com filtros efetivos em `filters`. O download aplica as permissões da consulta e recalcula as pendências vigentes no momento em que é solicitado. O arquivo preserva o limite de linhas, o indicador de truncamento e os totais exatos de todo o recorte.

O extrato é declarado pelo operador. Conectores bancários, confirmação externa, conciliação de contralançamentos, transferência de fundos e cálculo de saldo bancário seguem pendentes.
