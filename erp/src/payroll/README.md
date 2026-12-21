# Apontamentos mensais de folha

O piloto organiza dados internos antes da preparação da folha. A revisão configura categorias por filial em horas, dias ou unidades. A preparação informa competência, vínculo, categoria, referência, data e quantidade. O seletor apresenta apenas código de colaborador e cargo. A data precisa estar dentro do mês e da vigência do vínculo. A quantidade é um decimal textual positivo, e categorias de unidades exigem números inteiros.

`GET /api/payroll/categories/export` baixa o catálogo da filial em JSON com `schemaVersion: 1` e os campos `code`, `name` e `unit` por categoria. O arquivo contém somente configuração, com as mesmas permissões da consulta de categorias.

O preparador registra, corrige e submete seus apontamentos. Outro usuário, com perfil de revisão, deve aprovar ou rejeitar. Uma rejeição permite corrigir e submeter outra versão. Cada etapa acrescenta uma revisão imutável com data, autor e justificativa da decisão, quando aplicável. Uma aprovação encerra esse fluxo interno. A retificação de aprovações já concluídas permanece pendente.

`GET /api/payroll/inputs` consulta os apontamentos da competência com os parâmetros opcionais `cursor` e `status`. O filtro considera apenas a revisão vigente e aceita `DRAFT`, `SUBMITTED`, `APPROVED` ou `REJECTED`. O painel mantém a competência e a situação selecionada ao carregar as próximas páginas.

A prévia mensal apresenta a contagem completa por situação, até 100 registros de detalhe e o total de vínculos cuja data deixou de ser válida após mudanças no RH. O painel exibe as contagens por situação e o total da competência inteira junto à lista paginada. O filtro de situação da lista não altera esse resumo. `readyForSubmission` é sempre falso. A prévia é de conferência interna e não contém remunerações calculadas, documentos pessoais, tributos, contabilidade ou transmissão.

No eSocial, os eventos de remuneração ou pagamento dependem do vínculo, da natureza do fato e do leiaute aplicável. Para trabalhadores vinculados ao RGPS, o S-1200 trata de remuneração. O S-1210 trata de pagamentos de rendimentos. O S-1299 informa o encerramento dos eventos periódicos de um movimento. Aprovar um apontamento nesse piloto não produz qualquer um desses eventos. [Manual Web Geral do eSocial](https://www.gov.br/esocial/pt-br/empresas/manual-web-geral/manual-web-geral/) · [Documentação Técnica do eSocial](https://www.gov.br/esocial/pt-br/documentacao-tecnica/)
