# Conferência interna para preparação da ECD

O pacote reúne movimentos do razão normalizado de uma filial e de um mês contábil e os compara com os lançamentos dos módulos de origem. A consulta é somente leitura, exige perfil de controle ou gestão contábil e usa uma visão consistente do PostgreSQL para todas as verificações. O resultado reproduz o mesmo conteúdo enquanto os registros de origem permanecerem iguais.

O pacote apresenta lançamentos, movimentos acumulados por conta e moeda, totais de débitos e créditos e divergências da conciliação. Valores monetários são inteiros textuais em unidades mínimas, sem conversão entre moedas. `INTERNAL_REVIEW` indica que as verificações internas passaram. `BLOCKED` chama atenção para período aberto, ausência de movimentos, lançamentos inconsistentes ou divergências. Ausência de movimentos exige conferência do escopo e pode ser legítima.

Na versão 2, `openingBalances.balances` inclui, por conta e moeda, o saldo anterior, os lançamentos de abertura do mês, o saldo inicial, os movimentos e o saldo final calculados a partir do razão da filial. O estado `NO_LEDGER_DATA` sinaliza ausência de lançamentos acumulados.

O campo `balanceContinuity` compara o saldo final do balancete anterior com o saldo anterior do balancete atual antes dos ajustes de abertura. A comparação usa a mesma filial, separa conta e moeda, considera saldo zero quando a combinação aparece em apenas uma competência e conserva os valores em unidades mínimas textuais. O JSON distingue ausência de saldos e primeiro mês suportado. Uma divergência bloqueia a conferência interna, e o total de divergências abrange todas as contas, com detalhes das primeiras 100.

O painel e o campo `ledgerIntegrity` no JSON identificam lançamentos sem partidas, com quantidade insuficiente de partidas, com débitos e créditos diferentes ou com total nulo. A contagem inclui todos os lançamentos da filial e competência. Os primeiros 100 casos mostram identificação de origem, moeda, quantidade de partidas e totais exatos.

Em `GET /api/sped/ecd/preflight`, use `issue` (`NO_LINES`, `INSUFFICIENT_LINES`, `UNBALANCED` ou `ZERO_TOTAL`), `currency` ou `entryId` para recortar os detalhes antes do limite de 100. O painel e o download apresentam o total de casos filtrados e o resumo de todo o período por moeda e tipo de pendência. Os filtros preservam o diagnóstico completo da competência.

Para avançar nos detalhes, envie `ledgerIntegrity.nextCursor` como `cursor`. `limit` aceita de 1 a 100 lançamentos e o cursor pertence à filial e à competência consultadas. A ordem usa o momento do lançamento e o ID. O painel e `download=1` usam os mesmos filtros e a mesma página de pendências. O restante do pacote e as contagens de integridade continuam cobrindo a competência conforme os filtros vigentes.

A continuidade do livro oficial da entidade, o mapeamento de registros e contas, as demonstrações contábeis, a assinatura e a validação oficial seguem pendentes. `readyForSubmission` é sempre falso. O artefato disponível é um JSON para conferência interna.

- O portal oficial apresenta os manuais e o leiaute da ECD. O responsável contábil deve selecionar a versão e os dados aplicáveis ao caso concreto antes de preparar o arquivo. [ECD no portal SPED](https://www.gov.br/sped/pt-br/assuntos/escrituracoes-digitais/ecd) · [Manuais e documentos técnicos](https://www.gov.br/sped/pt-br/assuntos/escrituracoes-digitais/ecd/manuais-e-documentos-tecnicos/)
- A Receita Federal descreve a recuperação da escrituração imediatamente anterior pelo programa oficial quando aplicável. O piloto deixa essa etapa e seus saldos para conferência. [Recuperação da ECD anterior](https://www.gov.br/receitafederal/pt-br/acesso-a-informacao/perguntas-frequentes/sped/ecd/ecd/como-e-realizada-a-recuperacao)
- A validação oficial usa os programas disponibilizados pela Receita Federal. A saída deste módulo não incorpora verificação por esses programas. [Programas do SPED](https://www.gov.br/receitafederal/pt-br/centrais-de-conteudo/download/sped/)

## Conferência interna por empresa

A gestão contábil pode consultar `GET /api/sped/ecd/company-preflight?period=AAAA-MM` para a própria empresa. O painel e o JSON reúnem todas as filiais, inclusive as que estiverem sem lançamentos, e mostram a quantidade de lançamentos, as falhas de integridade e o resumo da conciliação com as origens por filial. Os débitos e créditos totalizados no nível da empresa permanecem separados por moeda. As verificações usam a mesma competência e uma leitura consistente.

O estado `INTERNAL_REVIEW` exige competência fechada, ao menos um movimento na empresa e ausência de falhas de integridade e conciliação em todas as filiais. O JSON versionado identifica a leitura como conferência interna e mantém `readyForSubmission` falso. Use `download=1` para baixar o pacote.

Com `continuity=1`, a consulta e o download incluem a competência anterior e a conferência de continuidade por filial, conta e moeda. Comparam o fechamento anterior com o saldo anterior ao ajuste de abertura do mês atual. A resposta distingue ausência de saldos da primeira competência suportada e limita o detalhe a 100 diferenças por filial, preservando a contagem total. Uma divergência de continuidade bloqueia a conferência interna quando essa opção é solicitada.
