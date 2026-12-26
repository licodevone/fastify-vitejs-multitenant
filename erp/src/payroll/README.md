# Apontamentos mensais de folha

O piloto organiza dados internos antes da preparação da folha. A revisão configura categorias por filial em horas, dias ou unidades. A preparação informa competência, vínculo, categoria, referência, data e quantidade. O seletor apresenta apenas código de colaborador e cargo. A data precisa estar dentro do mês e da vigência do vínculo. A quantidade é um decimal textual positivo, e categorias de unidades exigem números inteiros.

`GET /api/payroll/categories/export` baixa o catálogo da filial em JSON com `schemaVersion: 1` e os campos `code`, `name` e `unit` por categoria. O arquivo contém somente configuração, com as mesmas permissões da consulta de categorias.

O preparador registra, corrige e submete seus apontamentos. Outro usuário, com perfil de revisão, deve aprovar ou rejeitar. Uma rejeição permite corrigir e submeter outra versão. Cada etapa acrescenta uma revisão imutável com data, autor e justificativa da decisão, quando aplicável. Uma aprovação encerra esse fluxo interno. A retificação de aprovações já concluídas permanece pendente.

`GET /api/payroll/inputs` consulta os apontamentos da competência com filtros combináveis por referência interna completa (`reference`), código do colaborador (`collaboratorCode`) e situação vigente (`status`: `DRAFT`, `SUBMITTED`, `APPROVED` ou `REJECTED`). A consulta aplica os filtros antes do limite de 100 registros, e o painel mantém o recorte ao carregar as próximas páginas com `cursor`.

O filtro `assignmentValidity` combina com os demais filtros. Use `VALID` para listar datas dentro da vigência atual do vínculo ou `INVALID` para localizar apontamentos fora da vigência, inclusive os que já passaram pela revisão.

O filtro `categoryCode` busca o código completo da categoria. `eventFrom` e `eventTo` limitam a data do movimento na revisão vigente com limites inclusivos em `AAAA-MM-DD`. O painel permite abrir o recorte pela categoria no resumo e mantém os filtros de data, vínculo e situação já preenchidos. O resumo agregado continua abrangendo toda a competência.

`GET /api/payroll/inputs/:id/export` baixa o dossiê JSON do apontamento com `schemaVersion: 1`, a revisão vigente, o histórico de até 100 revisões e o indicador de truncamento. O painel oferece o download com o mesmo escopo de filial e as mesmas permissões da consulta individual.

A prévia mensal apresenta a contagem completa por situação, até 100 registros de detalhe e o total de vínculos cuja data deixou de ser válida após mudanças no RH. O painel exibe as contagens por situação e o total da competência inteira junto à lista paginada. O resumo sempre considera a competência inteira. `readyForSubmission` é sempre falso. A prévia é de conferência interna e não contém remunerações calculadas, documentos pessoais, tributos, contabilidade ou transmissão.

A conferência agrega os apontamentos por categoria e unidade. Informa o total da categoria, quantos ficaram fora da vigência do vínculo e quantos estão aprovados com vínculo válido. A soma decimal textual considera os aprovados com vínculo válido, com zero quando nenhum se enquadra. `GET /api/payroll/preview/export?period=AAAA-MM` baixa o resumo agregado da filial, com `schemaVersion: 1`, sem a lista de movimentos, identificadores de colaboradores ou observações individuais.

O campo `readiness` usa a revisão vigente de todos os movimentos da competência. `EMPTY` indica ausência de apontamentos, `PENDING` indica rascunhos, movimentos em revisão, rejeições ou vínculos fora da vigência, e `REVIEWED` indica que todos os apontamentos estão aprovados com vínculo válido. A matriz `byStatus` separa movimentos dentro e fora da vigência em cada situação. Os contadores de `blockers` podem se sobrepor, pois um rascunho também pode ter vínculo fora da vigência. No painel, cada contagem clicável abre exatamente o recorte da matriz para a competência. O JSON conserva o mesmo diagnóstico agregado.

No eSocial, os eventos de remuneração ou pagamento dependem do vínculo, da natureza do fato e do leiaute aplicável. Para trabalhadores vinculados ao RGPS, o S-1200 trata de remuneração. O S-1210 trata de pagamentos de rendimentos. O S-1299 informa o encerramento dos eventos periódicos de um movimento. Aprovar um apontamento nesse piloto não produz qualquer um desses eventos. [Manual Web Geral do eSocial](https://www.gov.br/esocial/pt-br/empresas/manual-web-geral/manual-web-geral/) · [Documentação Técnica do eSocial](https://www.gov.br/esocial/pt-br/documentacao-tecnica/)
