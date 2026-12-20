# Conferência interna Brasil–Portugal

O controle e a gerência contábil podem consultar documentos reais de compra e venda da filial. A busca lista até 100 documentos de parceiros ativos do outro país, com papel comercial compatível e situação diferente de cancelado. Em uma venda, a filial é a origem. Em uma compra, a filial é o destino. O país do parceiro vem do cadastro mestre, e a jurisdição da filial vem da organização.

A conferência recebe o tipo e identificador do documento e uma data de referência. Ela verifica o vínculo comercial e sua versão, a estrutura do identificador fiscal cadastrado, a moeda BRL ou EUR e a presença de valor positivo. A data deve ser igual ou posterior à criação do documento no fuso da filial. Os valores monetários são retornados como texto decimal em unidades mínimas. Uma mudança posterior no parceiro é sinalizada para revisão. O recorte usa o cadastro vigente na consulta e a versão do vínculo armazenada no documento.

O resultado indica se o cenário passou nas verificações internas. O sistema não altera pedidos, parceiros ou lançamentos. Apuração tributária, situação cadastral oficial, despacho aduaneiro e integrações externas exigem validação própria.
