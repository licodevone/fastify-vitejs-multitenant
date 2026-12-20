# Registro de riscos

O registro avalia probabilidade e impacto em escalas inteiras de 1 a 5. O produto dos dois valores define a pontuação de 1 a 25. A classificação orienta a priorização interna.

1. O responsável registra o risco na própria filial e designa um revisor da mesma filial. A validação usa os usuários disponíveis no diretório da aplicação.
2. O responsável descreve a mitigação e os controles planejados. Uma nova versão da mitigação exige nova revisão.
3. O revisor designado registra a aprovação ou solicita ajustes. O encerramento exige aprovação da versão atual. A reabertura invalida a aprovação em vigor e mantém o histórico da decisão.

Os perfis de governança e controle consultam os riscos da filial. As escritas têm verificação de versão e devem usar a transação do chamador junto com o histórico. O detalhe apresenta os 100 eventos mais recentes em ordem decrescente e informa se existem registros anteriores.

## Verificação mensal de controles

O responsável designado registra o código do controle, a competência, o procedimento aplicado, a quantidade de elementos examinados, a quantidade aprovada e a referência da evidência. O resultado da amostra é eficaz quando todos os elementos passam. O revisor designado aprova a documentação do teste ou solicita ajustes mediante parecer, inclusive quando a amostra aponta falhas. O parecer confirma a análise interna da evidência apresentada.

Cada controle e competência pode ter uma revisão pendente por risco. Novas revisões preservam o procedimento, as quantidades e a evidência de cada revisão anterior. O registro da amostra e o parecer são imutáveis. A filial delimita a consulta, e a execução do teste segue o procedimento da operação responsável.
## Fila de testes registrados

`GET /api/governance/control-check-queue` reúne a última revisão registrada para cada risco, controle e competência da filial. Aceita `period` no formato `AAAA-MM` e `status` com `OPEN`, `PENDING`, `CHANGES_REQUESTED`, `APPROVED` ou `ALL`. `OPEN` é o padrão e mostra testes aguardando revisão ou com ajustes solicitados. O revisor designado pode decidir uma pendência pelo fluxo existente de revisão. Competências sem teste registrado ficam fora da fila, pois o cadastro atual não define periodicidade obrigatória de testes.
## Programação de testes

O responsável do risco propõe um teste por código de controle e competência, com referência de evidência e justificativa. O revisor designado decide em etapa separada. Um pedido rejeitado permanece no histórico e permite uma nova proposta. O vínculo entre uma programação aprovada e a revisão vigente do teste é calculado pela mesma empresa, filial, risco, controle e competência.

As situações de acompanhamento distinguem espera por teste, revisão, ajustes e teste revisado. Um teste revisado registra que a evidência recebeu parecer. O resultado de eficácia continua no registro do teste.
