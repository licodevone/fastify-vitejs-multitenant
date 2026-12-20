# Importação de cadastros existentes

O piloto importa até 100 linhas de parceiros e produtos por lote JSON. O perfil de dados mestres é obrigatório, e a empresa é a do usuário autenticado. Identifique a empresa antes de importar e preserve o arquivo de origem para conciliação.

```json
{
  "partners": [
    { "name": "Fornecedor de teste", "taxId": "04.252.011/0001-10", "kind": "supplier" }
  ],
  "products": [
    { "sku": "FILTRO-001", "name": "Filtro industrial", "unit": "UN" }
  ]
}
```

- Consulte a prévia. Ela lista as ocorrências por coleção e posição da linha, começando em 1. A validação inclui o leiaute, o CNPJ, o SKU e as chaves repetidas no arquivo ou existentes na empresa. A prévia não grava dados.
- Corrija a origem e reenvie até que a prévia aceite o lote. A aplicação valida novamente e grava por meio dos mesmos caminhos do cadastro manual, com trilha de auditoria. Conflitos concorrentes abortam toda a importação. Chaves existentes nunca são sobrescritas.
- Compare o relatório de registros criados com as linhas de origem. A repetição da mesma operação segue a regra de idempotência da API. Um novo lote que contenha cadastros já importados é bloqueado pela chave cadastral.

O serviço de aplicação precisa ser chamado dentro da transação aberta pelo módulo consumidor. Configurações de parceiros de outros países, saldos de abertura, estoque em mãos, documentos históricos e outras entidades permanecem no roteiro de migração.
