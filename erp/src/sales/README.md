# Venda de mercadoria B2B

A venda registra pedido, aprovação, reserva por posição, expedição, faturamento comercial interno, recebimento manual, devolução e reembolso. As quantidades são inteiras. O valor é inteiro em unidades mínimas da moeda do pedido. A fatura tem referência à expedição e a devolução referencia a fatura.

`applySalesAction(order, action, payload, actor)` retorna o próximo agregado com os registros, eventos contábeis e efeitos de estoque. O chamador deve resolver o ator, consultar a disponibilidade real das posições e confirmar os novos efeitos de estoque junto com a gravação do pedido na mesma transação. Na reserva, informe `availableQuantity` a partir da posição bloqueada. Um efeito `RESERVE` aumenta o reservado, `SHIP_RESERVED` baixa o físico e o reservado, e `RETURN` repõe físico. A disponibilidade é saldo físico menos reservas. Autorização por empresa e filial também se aplica à posição.

O diário contabiliza receita, contas a receber, entrada de recursos, devolução e reembolso. O escopo ainda depende de custeio e CMV, períodos contábeis, cancelamento da reserva, autorização fiscal, integração bancária e tratamento de peças devolvidas que precisam de inspeção. O faturamento é um documento comercial registrado por referência. A emissão fiscal e o recebimento ou reembolso via banco têm integrações próprias.

Execute `node --test src/sales/index.test.mjs` na raiz do ERP.
