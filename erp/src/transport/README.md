# Acompanhamento de transporte

O piloto registra o transporte interno de uma expedição já existente em Vendas. A expedição e o transportador pertencem ao âmbito da empresa e a expedição pertence à filial. O transportador precisa estar ativo como fornecedor para preparar e despachar. A seleção consulta apenas identificação interna e nome. O par venda e expedição identifica um único transporte.

O despacho inicia o andamento do transporte. Uma identidade distinta da preparação e do despacho registra ocorrência ou entrega, sempre com motivo. A ocorrência preserva o andamento do transporte. A entrega encerra este fluxo. Os eventos registram estado anterior e posterior, responsável, hora e tipo de ocorrência quando aplicável. Descreva ocorrências sem contactos ou moradas pessoais.

`createTransportRecord` e `actOnTransportRecord` devem receber um cliente PostgreSQL numa transação. `getTransportRecord` devolve o histórico. `listEligibleShipments`, `listTransportRecords` e `listTransportCarriers` devolvem até 100 registros. A migração `017-transport.sql` depende de Vendas e do cadastro mestre.

O módulo mantém o acompanhamento operacional. Emissão de CT-e ou MDF-e, cálculo e pagamento de frete, cobrança, integração externa de comprovativos e cancelamento operacional permanecem fora deste piloto.
