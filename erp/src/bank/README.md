# Extrato e conciliação do piloto

A tesouraria importa um lote JSON de até 100 lançamentos com código e rótulo interno da conta, referência, data, moeda, direção e valor inteiro positivo em unidades monetárias mínimas. O código identifica a conta dentro da filial. Referências iguais na mesma conta são repetidas de forma segura quando todos os dados conferem. Uma divergência reverte a gravação de todo o lote.

A tesouraria e o controle consultam a filial. O controle vincula um débito ao pagamento registrado de um pedido quando a moeda e o valor coincidem. O vínculo guarda a referência, a conta, o pedido, o pagamento e a trilha da aprovação. A associação e a conciliação da compra usam a mesma transação. Um débito pode ser vinculado uma vez.

O extrato é declarado pelo operador. Conectores bancários, confirmação externa, conciliação de entradas e contralançamentos, transferência de fundos e cálculo de saldo bancário seguem pendentes.
