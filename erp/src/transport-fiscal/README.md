# Prévias fiscais de transporte

A prévia usa o registro de transporte existente e preserva os identificadores internos da venda, expedição e transportador, a data da expedição e o estado capturado. A jurisdição da filial brasileira é copiada do cadastro. A escolha de CT-e ou MDF-e registra a intenção para revisão. Incidência, emitente, origem fiscal, autorização competente e cobertura por operação dependem da validação fiscal do caso.

Cada par de transporte e modelo tem versões próprias. Um preparador registra nova versão. Uma identidade de revisão diferente pode aprovar internamente ou devolver somente o rascunho mais recente do modelo. Versões anteriores conservam a captura e as decisões originais. A aprovação interna não emite documento, não atribui número fiscal, não gera XML e não realiza consultas, assinaturas ou comunicação externa. O módulo não calcula tributos nem altera o transporte.

Para uma futura integração, consulte os manuais e notas técnicas vigentes do modelo e a autorização aplicável à operação. O Portal Nacional do CT-e descreve o documento e a autorização de uso. O portal do MDF-e da SVRS publica orientações, esquemas e atos. As prévias podem ajudar a conferir a origem dos dados, mas o registro atual tem apenas um transporte de origem e não cobre a composição fiscal de uma carga ou viagem. [Portal Nacional do CT-e](https://www.cte.fazenda.gov.br/portal/perguntasFrequentes.aspx?tipoConteudo=fYFuI10FiqM%3D) · [Portal MDF-e, documentação técnica](https://dfe-portal.svrs.rs.gov.br/MDFE/Documentos) · [Portal MDF-e, legislação](https://dfe-portal.svrs.rs.gov.br/Mdfe/Legislacao)

`createTransportFiscalPreview` e `reviewTransportFiscalPreview` precisam de um cliente PostgreSQL vinculado a uma transação. `listTransportFiscalSources` lista até 100 transportes brasileiros da filial, `listTransportFiscalPreviews` lista até 100 versões no mesmo escopo e `getTransportFiscalPreview` inclui a trilha. A migração `032-transport-fiscal.sql` depende da migração de Transporte.

`GET /api/fiscal/transport/previews` aceita `status=DRAFT|APPROVED|RETURNED`, `transportId`, `model=CTE|MDFE` e `revision=LATEST|SUPERSEDED`. A consulta aplica os filtros antes do limite de 100 registros e calcula a versão mais recente do modelo considerando todo o histórico do transporte. O painel permite combinar situação, modelo e versão.

O filtro `previewId` localiza uma versão pelo UUID completo. Quando houver mais resultados, use `nextCursor` em `cursor` com os mesmos filtros para consultar a página seguinte. A posição usa o instante de criação e o UUID, ambos em ordem decrescente. O painel permite avançar ou voltar ao início e baixa a página exibida.

`reviewedFrom` e `reviewedTo` filtram pelo dia UTC da revisão, de forma inclusiva. Esse recorte exclui prévias sem decisão e inclui `filteredCount` como texto, com a contagem anterior ao limite e ao cursor. Os mesmos filtros são aplicados na lista e no JSON.

Use `asOf=AAAA-MM-DD` para consultar e exportar as prévias e decisões registradas até o fim desse dia em UTC. Uma prévia com parecer posterior ao corte aparece em preparação e os dados desse parecer ficam fora da página e do JSON. A indicação de versão mais recente considera as versões existentes naquela data. Filtros, contagem e paginação usam a situação no corte. O painel histórico oferece acesso identificado ao dossiê atual da prévia e reserva as ações de revisão para a visão atual.

`GET /api/fiscal/transport/previews/export` baixa um JSON versionado com os mesmos campos, filtros e permissões da lista. O arquivo indica quando o recorte ultrapassa 100 versões. O download no painel usa os filtros da última consulta concluída. O dossiê individual em `GET /api/fiscal/transport/previews/:id/export` inclui a captura da versão selecionada e seu histórico de preparação e revisão, com autoria, datas e justificativas.

O filtro `minPendingHours` seleciona a versão mais recente sem parecer de cada modelo e transporte quando ela acumula pelo menos a quantidade informada de horas completas, de 0 a 87600. Com `asOf`, a espera é calculada até o último instante daquele dia em UTC, usando as versões e os pareceres registrados até o corte. A lista e o JSON informam `filteredCount` antes da paginação.

`GET /api/fiscal/transport/previews/:id/comparison` compara a captura da versão com o transporte atual da filial. O relatório indica correspondência, campos alterados ou origem indisponível. A alteração da situação também aparece quando o despacho ou a entrega ocorre depois da captura. O painel mostra os valores capturado e atual de cada campo alterado e baixa o mesmo relatório com `download=1`. A comparação é uma consulta interna e preserva a captura e a decisão registradas.

## Dossiê interno por carga

O dossiê consulta a carga, as expedições vinculadas e a revisão mais recente de cada modelo por transporte em uma única leitura. O acesso é restrito aos perfis fiscais de transporte da filial. A listagem destaca cargas de filiais brasileiras e preserva associações históricas de cargas canceladas no detalhe.

A prontidão representa um critério interno de conferência. Exige carga liberada, vínculos vigentes e a última revisão interna aprovada dos dois modelos para cada transporte. O dossiê sinaliza lacunas, revisões pendentes, vínculos desativados e divergências entre a captura e a origem da carga. A escolha dos dois modelos serve à cobertura da revisão do piloto. A incidência e os documentos exigidos para a operação dependem de validação fiscal própria.

Se a última prévia aprovada divergir do transporte atual, a conferência identifica o modelo, a expedição e os valores capturado e atual de cada campo alterado. `PREVIEW_SCOPE_MISMATCH` indica alteração de venda, expedição, transportador ou jurisdição. `PREVIEW_SOURCE_CHANGED` indica alteração dos demais campos comparados, como a situação após despacho. O painel mostra as diferenças e o JSON preserva o detalhe.

O resultado JSON é uma consulta interna, com data de geração e referência às versões que embasaram a conferência. Uma revisão posterior pode alterar o resultado da consulta seguinte. O dossiê preserva o fluxo separado de autorização fiscal.
