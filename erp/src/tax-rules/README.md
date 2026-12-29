# Regras tributárias sintéticas

O piloto guarda versões de regras hipotéticas por empresa, código, país, jurisdição, capacidade, operação e regime. A primeira versão define o escopo do código. A vigência começa na data inicial e termina antes da data final, quando informada. A fonte descreve a origem do cenário sintético, como um caso de teste interno.

O registrador propõe uma versão e outro usuário, com perfil de revisão, aprova ou rejeita. As versões revisadas permanecem no histórico. Em cada simulação, indique o identificador de uma versão aprovada e informe um contexto compatível com ela. Isso permite comparar resultados históricos e versões que tenham vigências sobrepostas.

A base é uma string inteira de unidades monetárias mínimas. A alíquota hipotética é um inteiro em pontos-base. O cálculo multiplica a base pelos pontos-base, divide por 10.000 e arredonda empates para cima na unidade mínima. O resultado inclui o contexto, a unidade de entrada e saída, a taxa, a revisão e a versão selecionada. A simulação é somente leitura e usa o ambiente de homologação. Este fluxo registra cenários fictícios. Obrigações, autorizações e cálculos tributários reais exigem regras oficiais verificadas e integração própria.

`GET /api/tax-rules` e `GET /api/tax-rules/export` aceitam o filtro opcional `status` (`PENDING`, `APPROVED` ou `REJECTED`) junto com a chave da regra e o cursor. A situação é aplicada antes do limite da página. O JSON versionado (`schemaVersion: 1`) inclui `ruleKey`, `cursor` e, quando selecionada, a situação em `filters`, além das versões da consulta e do `nextCursor`. O download usa as mesmas permissões e o mesmo escopo por empresa da listagem.

O painel compara qualquer versão visível com a última versão aprovada de número inferior para a mesma regra e empresa. Para escolher outra versão anterior aprovada da mesma regra, informe o seu número no painel ou use `baselineVersion` em `GET /api/tax-rules/:id/comparison`. Uma referência explícita indisponível retorna `404` com o código `TAX_RULE_BASELINE_NOT_FOUND`. A comparação mostra alterações de taxa, data e fonte e distingue vigências sobrepostas, consecutivas ou com lacuna, considerando o fim exclusivo. Informe `baseMinor` para calcular os dois resultados hipotéticos com a mesma base e obter a diferença dos valores arredondados. A comparação usa as taxas como cenário, independentemente da vigência. Use `download=1` para baixar o JSON versionado.

## Evidência de publicação em ambiente de testes

O registrador solicita a publicação de uma versão sintética já aprovada. Informa a referência da publicação, a evidência do ensaio e o motivo. Pode vincular uma mudança regulatória aprovada ou com ativação registrada quando ela pertence à mesma empresa, filial e jurisdição da regra. Um revisor distinto confirma ou rejeita a evidência. Uma filial admite somente um registro pendente ou confirmado por versão. A rejeição conserva o histórico e permite nova tentativa com referência própria.

O registro documenta a publicação de teste. As simulações continuam selecionando explicitamente uma versão de regra aprovada. A confirmação serve à conferência interna do catálogo sintético.

`GET /api/tax-rules/publications` combina os filtros opcionais `ruleVersionId` e `status` (`PENDING`, `CONFIRMED` ou `REJECTED`) antes do limite de 100 registros. `GET /api/tax-rules/publications/export` baixa em JSON versionado as evidências, decisões e autoria das publicações mais recentes no mesmo recorte do painel, com os filtros aplicados. A exportação preserva as permissões e o escopo por empresa e filial, com indicação de truncamento.

A fila e a exportação também aceitam UUID do registro regulatório vinculado (`regulatoryChangeId`) e trecho literal da referência da publicação (`reference`). O dossiê em `GET /api/tax-rules/publications/:id/export` reúne a publicação de teste, sua versão de regra, a decisão de revisão e um resumo do registro regulatório vinculado, quando houver, com as mesmas permissões por filial.

Use `reviewAction=1` na fila e nos dois downloads para incluir `reviewAction.allowed` e `reviewAction.blocker` em cada publicação. O diagnóstico considera o papel do usuário, a autoria, a situação da publicação e o corte histórico. O painel usa essa informação para mostrar as ações disponíveis. Uma consulta com `asOf` é somente leitura. A confirmação e a rejeição voltam a validar as permissões e a situação da publicação no momento da decisão.

Use `summary=1` na fila e na exportação da página para contar publicações em revisão, confirmadas e rejeitadas. Os números são inteiros em texto e abrangem o recorte filtrado inteiro, antes do cursor e do limite. Com `asOf`, cada publicação é contada na situação observada ao fim da data de corte UTC.

A listagem e a exportação aceitam `limit` de 1 a 100 (padrão 100). Quando há mais registros, `nextCursor` contém o UUID da última publicação da página. Envie esse valor em `cursor` com os mesmos filtros para consultar a página seguinte. A data de criação e o UUID determinam a ordem decrescente. O cursor é resolvido na empresa e filial da consulta, e a exportação acompanha a página exibida.

Use `asOf=AAAA-MM-DD` para consultar as publicações criadas até o fim daquela data em UTC. O filtro `status` usa a situação naquele dia. Uma publicação revisada depois do corte aparece como pendente, com os campos de revisão vazios. O painel histórico mantém a data de corte no download da fila e de cada dossiê. O dossiê inclui a data em `asOf` e reflete a situação da publicação e do registro regulatório vinculado naquele dia.

Os limites opcionais `reviewedFrom` e `reviewedTo` selecionam a data UTC do parecer de forma inclusiva. O filtro considera pareceres já registrados até o corte escolhido e é aplicado antes da paginação. O painel exibe a data do parecer, e a exportação preserva o intervalo consultado.
