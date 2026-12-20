# Planeamento de materiais

`planMaterialRequirements(input)` simula um plano determinístico com quantidades inteiras e datas civis. O chamador fornece a data-base, as necessidades independentes da parcela já comprometida por reservas e o recorte de estoque e estruturas da filial. O cálculo devolve sugestões e as respetivas origens e não grava pedidos ou ordens.

| Entrada | Campos |
| --- | --- |
| `asOf` | Data-base `AAAA-MM-DD` |
| `demands` | Lista com `sku`, `quantity`, `dueDate` e `reference` opcional |
| `stock` | Lista opcional com `sku`, `onHand` e `reserved` opcional |
| `boms` | Lista opcional com `sku`, `outputQuantity` por lote com padrão 1 e `components` com `sku` e `quantity` por lote |
| `policies` | Lista opcional com `sku`, `safetyStock` e `leadTimeDays` em dias corridos, ambos com padrão 0 |
| `scheduledReceipts` | Lista opcional com `sku`, `quantity`, `dueDate` e `reference` opcional |

O saldo inicial é o estoque físico líquido das reservas. Cada SKU consome o saldo cronologicamente, com recebimentos programados disponíveis na data informada. O estoque de segurança é um alvo a partir da data-base. O motor arredonda faltas de itens com estrutura para lotes inteiros e gera demanda dependente na data de liberação do item pai. Agrega estruturas partilhadas antes de compensar o saldo de cada componente. Itens sem estrutura resultam em sugestões de compra. Quantidades são calculadas exatamente e rejeitadas se excederem a precisão suportada pelo contrato JSON.

`suggestions` contém quantidade, data pretendida, data de liberação, indicador de atraso e vínculo à demanda. Uma liberação anterior à data-base indica um plano em atraso. `items` contém a evolução de saldo por SKU, recebimentos programados e planeados e referências das origens. Quantidades planeadas em atraso representam necessidades a tratar e não disponibilidade confirmada. Recebimentos com data anterior à data-base devem ser reconciliados no saldo inicial antes da simulação.

O cálculo usa as estruturas fornecidas pelo chamador para toda a janela. Capacidade finita, dias úteis, compras mínimas, estruturas alternativas ou futuras, previsão estatística e confirmação do fornecedor requerem etapas próprias.

## Políticas por filial

`GET /api/planning/policies` lista a última versão registrada de cada SKU. Informe `?sku=CX-01` para consultar seu histórico. A resposta traz até 100 registros e indica se existem mais. Planejadores e gerentes de produção podem consultar as políticas.

O gerente de produção inclui uma revisão em `POST /api/planning/policies` com os campos `sku`, `version`, `effectiveFrom`, `safetyStock`, `leadTimeDays` e `reason`. Use `version: 0` para o primeiro registro e a última versão retornada para revisões seguintes. A gravação acrescenta uma versão com autor e data. Para retirar a política a partir de uma data, registre uma revisão com `active: false`, estoque e prazo iguais a zero. Duas gravações concorrentes com a mesma versão esperada produzem uma única revisão.

A simulação usa a data-base `asOf` para escolher a vigência aplicável a cada SKU do cenário e a seus componentes. Revisões na mesma data usam a versão mais alta. Uma política informada pelo chamador substitui a política inteira do SKU na simulação, e políticas de SKUs alheios ao cenário ficam fora do cálculo. `policyVersions` identifica as versões persistidas selecionadas, inclusive uma retirada que tenha entrado em vigor. Os parâmetros da simulação e os registros de política não alteram estoque, compras ou ordens de produção.
