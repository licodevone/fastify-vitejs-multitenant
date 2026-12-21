# Acompanhamento de entregas de fornecedores

`GET /api/procurement/supplier-delivery/worklist` acompanha pedidos aprovados ou recebidos parcialmente da filial. O prazo do pedido é comparado à data local da filial. A fila distingue prazo vencido, vencimento no dia, prazo futuro e ausência de prazo informado. Os pedidos aparecem por data de entrega, com os pedidos sem prazo ao final.

A fila pode ser filtrada por `supplierId` e `status` e aceita `limit` de 1 a 100 pedidos. Cada pedido exibe somente os SKUs ainda pendentes. A quantidade pendente desconta os recebimentos em situação `RECORDED`. Estornos são preservados no histórico da compra e não reduzem o saldo pendente. O resultado usa os mesmos perfis de leitura e escopo territorial do relatório de entregas.
