# Dossiês de cadastro mestre

O painel de cadastros oferece um download JSON para cada parceiro e produto. Os perfis de cadastro mestre e controladoria consultam os dossiês com o escopo da empresa.

- `GET /api/catalog/partners/:id/export` inclui os metadados vigentes e por versão, com UUID, país fiscal, tipo, situação e versão. O arquivo omite o nome e o identificador fiscal.
- `GET /api/catalog/products/:sku/export` inclui o cadastro vigente e os dados do produto antes e depois de cada alteração registrada.
- `GET /api/catalog/products/:sku/comparison?fromVersion=1&toVersion=2` compara duas versões registradas do mesmo produto e destaca diferenças de nome, unidade e situação. A consulta por versão independe do limite do dossiê e usa o mesmo escopo. O painel oferece `download=1` para o resultado em JSON.
- `GET /api/catalog/partners/:id/comparison?fromVersion=1&toVersion=2` compara duas versões registradas do parceiro com país fiscal, tipo e situação. `nameChanged` informa se a razão social mudou. O painel e o JSON omitem os nomes e identificadores fiscais das versões comparadas. Use `download=1` para baixar o resultado.

Os dossiês incluem autoria e data em até 100 versões registradas, da mais recente para a mais antiga. `historyTruncated` sinaliza versões adicionais. A criação registrada tem `before: null`. Um cadastro sem eventos registrados tem histórico vazio.

Use `asOf=AAAA-MM-DD` ou **Dossiê por data de corte** para baixar a versão registrada até o fim do dia UTC. O arquivo usa a última versão conhecida naquela data, inclui a trilha disponível no mesmo corte e continua omitindo razão social e identificador fiscal dos parceiros. Se nenhuma versão estiver registrada até a data consultada, o dossiê histórico retorna `MASTER_DATA_CUTOFF_VERSION_NOT_FOUND`.

As listas de `/api/catalog/products` e `/api/catalog/partners` aplicam os filtros ao cadastro da empresa antes da paginação. Ambas aceitam `active=true` ou `active=false`. A lista de produtos combina SKU exato (`sku`) e trecho literal do nome (`name`, sem distinção de maiúsculas). A lista de parceiros combina UUID (`id`), tipo exato (`kind`) e país fiscal (`taxCountry`). Os downloads de `/export` preservam o recorte, o cursor e os metadados permitidos.

O cadastro de parceiros também aceita `name` para buscar um trecho literal da razão social, sem distinção de maiúsculas. Com `limit` de 1 a 100, a lista e o JSON informam `total` antes do cursor. A exportação sinaliza a busca com `nameSearchApplied`, sem incluir o trecho consultado.

O cadastro de produtos aceita `unit` para consultar a unidade de medida completa, sem distinção de maiúsculas. Quando `limit` está presente (1 a 100), a consulta e a exportação informam `total` como texto decimal para todo o recorte da empresa, inclusive quando a página está vazia.

O painel, a API e o JSON de produtos e parceiros aceitam `auditFrom` e `auditTo` em dias inclusivos em UTC. A faixa seleciona a data do registro da trilha da versão vigente. Cadastros sem registro nessa versão ficam fora da faixa. O recorte traz a data em `auditRecordedAt`, o total e o resumo da conferência antes do cursor. A exportação de parceiros mantém apenas os metadados do cadastro.

Use `auditCoverage=1` para conferir a trilha da versão vigente do produto. `auditStatus` seleciona `MATCHED` quando o evento da mesma versão confirma SKU, nome, unidade e situação, `MISSING` quando o evento está ausente, ou `DIVERGENT` quando os dados divergem. O filtro também habilita a conferência. O painel e o JSON mostram a classificação de cada item e `auditSummary` com contagens exatas do recorte antes do cursor. Os registros da trilha são consultados no escopo da empresa. O relatório verifica a versão vigente, e os eventos de versões anteriores ficam no dossiê.

Use `minAuditAgeDays` de 0 a 36500 para localizar produtos e parceiros cuja trilha da versão vigente tem pelo menos o número indicado de dias completos de 24 horas. O painel e o JSON mostram a data da trilha e `auditAgeDays` por cadastro. O filtro pode ser combinado com a faixa de datas e a classificação da trilha e se aplica antes dos totais e da paginação. Cadastros sem trilha na versão vigente podem ser consultados por `auditStatus=MISSING` sem o filtro de idade.

Use `maxAuditAgeDays` para selecionar trilhas com até a idade informada. Os dois limites de idade são independentes e inclusivos. Ao informar ambos, o mínimo deve ser menor ou igual ao máximo. A exportação de parceiros continua omitindo a razão social e o identificador fiscal.
