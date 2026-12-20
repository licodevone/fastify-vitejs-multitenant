# Inspeção de qualidade

A inspeção do piloto associa uma única medição a uma ordem de produção concluída da empresa e filial ativas. O perfil de inspeção deve usar identidade diferente da pessoa responsável pela conclusão. A amostra tem quantidade entre um e o total produzido. Um ou mais defeitos reprovam a inspeção. O limiar zero é uma política do piloto.

Uma reprovação abre automaticamente um tratamento. A gerência de qualidade atribui o plano de ação e um responsável da filial. A aplicação deve validar o papel e o âmbito cadastral do responsável antes de chamar a atribuição. Somente o responsável atribuído pode resolver o tratamento com evidência textual. O histórico guarda abertura, atribuições e resolução. A medição e o resultado original ficam preservados.

O registo e a resolução do tratamento são decisões de qualidade internas. A posição de estoque permanece conforme a transação de produção. Quarentena física, bloqueio de venda, reinspeção, liberação de lote e aprovação de tolerâncias requerem processos próprios.

`recordInspection`, `assignCorrectiveTreatment` e `resolveCorrectiveTreatment` precisam de um cliente PostgreSQL vinculado a uma transação. `listInspectableOrders` lista ordens concluídas sem inspeção e `listInspections` lista as últimas 100 inspeções por empresa e filial. `getInspection` inclui o histórico do tratamento. A migração `012-quality.sql` depende da tabela das ordens de produção.
