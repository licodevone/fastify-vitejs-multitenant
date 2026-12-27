# Prévia de NF-e de entrada

Use `parseNfePreview(xml)` em `nfe.mjs` para ler XML UTF-8 textual ou bytes, limitado a 512 KiB. O resultado é uma prévia de `nfeProc` no leiaute 4.00 e modelo 55. Ela expõe chave, ambiente, série, número, emissão, identificadores e nomes das partes, protocolo declarado e itens com seus decimais como texto. O extrator compara o identificador do documento com a chave declarada no protocolo, verifica o ambiente e recusa DTD, estruturas fora dos limites e campos selecionados duplicados.

`verification: "unverified"` é parte do contrato. O processamento fiscal deve complementar a prévia com esquemas oficiais vigentes, verificação de autenticidade e situação autorizativa, validação de destinatário pelo cadastro, protocolo/eventos, gestão de armazenamento e duplicidade em todo o escopo do estabelecimento. Use a informação declarada pelo XML apenas para conferência preliminar, sem lançar estoque ou gerar títulos. O teste usa exclusivamente XML sintético.

O dossiê `GET /api/fiscal/nfe/incoming/:id/export` contém a prévia, a comparação com a compra e a procedência registradas na importação. O JSON versionado usa as mesmas permissões e o mesmo escopo por empresa e filial da consulta individual. O download acompanha a pré-entrada no painel de compras e preserva o estado `unverified`.

O registro `/api/fiscal/nfe/incoming` e seu `/export` aceitam `issue` para localizar divergências registradas. Os códigos são `ZERO_QUANTITY`, `UNMAPPED_PRODUCT_CODE`, `CURRENCY_REVIEW_REQUIRED`, `UNIT_PRICE_MISMATCH`, `PRODUCT_TOTAL_MISMATCH` e `EXCEEDS_ORDER`. O filtro antecede o total e a paginação. O JSON do registro preserva o código filtrado e os metadados internos.

O painel, a lista e o JSON também aceitam `productCode` com o valor completo de `cProd`, com distinção entre maiúsculas e minúsculas. Em conjunto com `issue`, a divergência deve pertencer ao mesmo item ou ao SKU agregado no caso de `EXCEEDS_ORDER`. O filtro antecede a contagem e a paginação.

O painel solicita `issueSummary=1` para exibir a quantidade de pré-entradas por divergência registrada antes da paginação. Cada pré-entrada conta uma vez por código, mesmo quando várias linhas têm a mesma divergência. Os totais respeitam os filtros da consulta e acompanham o JSON do registro em `issueCounts`.

`GET /api/fiscal/nfe/incoming/purchase-coverage?purchaseId=...` reúne todas as pré-entradas da compra na filial e compara as quantidades declaradas com a revisão vigente. A cobertura agrupa cada código por unidade comercial, destaca códigos ausentes no pedido e só calcula diferenças com a unidade cadastral vigente quando todas as declarações do SKU usam essa unidade. O download em `download=1` contém os totais e metadados internos, preservando `verification: "unverified"`.

Para cada SKU, `receipts` traz o recebido vigente e o recebido estornado em separado. A diferença compara o declarado com os recebimentos vigentes. Sem declaração para o SKU ou com unidade comercial incompatível com o cadastro vigente, a diferença fica indisponível. As quantidades são inteiros em escala de quatro casas decimais, apresentados como texto no JSON.

O parâmetro opcional `asOf=AAAA-MM-DD` inclui pré-entradas importadas e eventos de recebimento até o fim desse dia em UTC. Um estorno posterior ao corte preserva o recebimento no saldo daquele dia. Registros com datas insuficientes aparecem em `undatedScaled4` e impedem calcular a diferença do SKU. A referência do pedido e das unidades comerciais vem da revisão e do cadastro vigentes, identificados por `orderAndUnitsBasis: "CURRENT"`.

A conferência em `GET /api/fiscal/nfe/incoming/:id/comparison` compara a prévia preservada com a compra vigente na filial. O painel e o JSON mostram a revisão, o resultado da identidade do emitente, quantidades agregadas por SKU, valores exatos e pendências antigas e atuais por item. O relatório contém somente os metadados desses testes, sem chave de acesso, nomes das partes, identificadores fiscais, protocolo ou XML. A consulta preserva o retrato original e mantém a verificação `unverified`. Use `download=1` para baixar o JSON.

O registro `GET /api/fiscal/nfe/incoming` e o JSON em `/export` aceitam `limit` de 1 a 100 e `cursor` com o UUID devolvido em `nextCursor`. A fila avança pela data da importação e pelo UUID, conserva os filtros de compra, situação e datas, e inclui `filteredCount` de todo o recorte. O download da fila contém os metadados da página, no escopo da filial e da compra consultadas.

O Context7 retornou erro de cota. A API estrita, namespaces, eventos e limites foram conferidos na documentação do pacote instalado. [sax-js](https://github.com/isaacs/sax-js) · [Manual de Orientação ao Contribuinte da NF-e](https://www.nfe.fazenda.gov.br/portal/listaConteudo.aspx?AspxAutoDetectCookieSupport=1&tipoConteudo=ndIjl+iEFdE%3D) · [Nota técnica do CNPJ alfanumérico](https://www.nfe.fazenda.gov.br/portal/exibirArquivo.aspx?AspxAutoDetectCookieSupport=1&conteudo=5ZkvIZt10mQ%3D)
