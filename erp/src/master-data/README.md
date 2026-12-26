# Dossiês de cadastro mestre

O painel de cadastros oferece um download JSON para cada parceiro e produto. Os perfis de cadastro mestre e controladoria consultam os dossiês com o escopo da empresa.

- `GET /api/catalog/partners/:id/export` inclui os metadados vigentes e por versão, com UUID, país fiscal, tipo, situação e versão. O arquivo omite o nome e o identificador fiscal.
- `GET /api/catalog/products/:sku/export` inclui o cadastro vigente e os dados do produto antes e depois de cada alteração registrada.

Os dossiês incluem autoria e data em até 100 versões registradas, da mais recente para a mais antiga. `historyTruncated` sinaliza versões adicionais. A criação registrada tem `before: null`. Um cadastro sem eventos registrados tem histórico vazio.
