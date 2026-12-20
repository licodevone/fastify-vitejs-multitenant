# Extrato e conciliação do piloto

A tesouraria importa um lote JSON de até 100 lançamentos com código e rótulo interno da conta, referência, data, moeda, direção e valor inteiro positivo em unidades monetárias mínimas. O código identifica a conta dentro da filial. Referências iguais na mesma conta são repetidas de forma segura quando todos os dados conferem. Uma divergência reverte a gravação de todo o lote.

A tesouraria e o controle consultam a filial. O controle vincula um débito ao pagamento registrado de uma compra ou um crédito ao recebimento registrado de uma venda quando moeda e valor coincidem. Cada lançamento pode ser vinculado uma vez, e cada recebimento de venda aceita um único crédito. O vínculo e a trilha no documento são gravados na mesma transação.

O controle pode desfazer a conciliação de um recebimento de venda com justificativa. O crédito importado volta a ficar disponível, e o vínculo anterior fica no histórico do recebimento. A operação não altera o razão.

O extrato é declarado pelo operador. Conectores bancários, confirmação externa, desconciliação de pagamentos de compras, conciliação de contralançamentos, transferência de fundos e cálculo de saldo bancário seguem pendentes.
