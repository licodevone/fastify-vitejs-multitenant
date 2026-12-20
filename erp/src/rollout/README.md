# Ondas de implantação

O piloto registra ondas por empresa e filial. A equipe de planejamento abre a onda e aponta evidências para quatro critérios fixos. A data planejada é opcional e serve para coordenação. O status avança por decisões explícitas.

| Critério | Evidência sugerida |
| --- | --- |
| Treinamento | Registro da capacitação da equipe e responsáveis pelos processos |
| Migração | Execução ensaiada, lote e relatório de resultado |
| Conciliação | Conferência dos totais e divergências entre origem e destino |
| Retorno | Versão do plano de retorno e resultado do ensaio |

A gerência de aprovação precisa ter identidade distinta de quem criou a onda ou alterou seu checklist. Ela aprova, inicia, pausa, retoma e conclui a onda. Aprovação, início, retomada e conclusão exigem os quatro critérios com evidência preenchida. Durante a pausa, a equipe de planejamento pode substituir ou remover referências. A trilha preserva as referências anteriores. A retomada exige uma nova decisão após corrigir o checklist.

As referências são fornecidas pelos operadores. O registro não verifica o conteúdo dos documentos, não executa implantação e não aplica o plano de retorno. O piloto controla o procedimento interno de uma filial, enquanto dependências entre ondas e execução externa exigem coordenação própria.

`createRolloutWave` e `actOnRolloutWave` precisam de um cliente PostgreSQL vinculado a uma transação. `getRolloutWave` inclui a trilha. `listRolloutWaves` mostra as últimas 100 ondas da filial e seus checklists. A migração `029-rollout-waves.sql` depende de empresas e filiais.
