# Verificação do ERP piloto

O [workflow do GitHub Actions](../../.github/workflows/erp-ci.yml) verifica alterações do ERP e da própria configuração. O job usa Node.js 24 e um PostgreSQL 17 descartável. A URL local de teste habilita os testes de integração. O workflow tem permissão de leitura do repositório e usa credenciais exclusivas do banco descartável. [Serviços PostgreSQL no GitHub Actions](https://docs.github.com/en/actions/tutorials/use-containerized-services/create-postgresql-service-containers)

## Reproduzir localmente

Execute na pasta `erp`, com Node.js 24 e Docker Desktop disponíveis.

```powershell
npm ci
npm run db:up
$env:ERP_TEST_DATABASE_URL = 'postgresql://erp_local:erp_local@127.0.0.1:5442/erp_local'
npm test
node --check web/app.js
```

A suíte cria esquemas descartáveis com nomes gerados por UUID e remove esses esquemas ao encerrar. Use um banco dedicado a desenvolvimento ou testes. A execução do Node.js informa quantos testes passaram ou foram pulados. Confirme que os casos de PostgreSQL foram executados.

## Cobertura e limites

- Compras a pagamento com recebimentos parciais, divergência, conciliação, estorno, idempotência e referências duplicadas.
- Estoque e vendas com disputa concorrente por saldo, reserva, expedição, faturamento interno, recebimento e devolução.
- Contabilidade com migração de lançamentos históricos, isolamento por filial, fechamento, reabertura e totais exatos.
- Localização e NF-e com seleção temporal de regras sintéticas, validação de CNPJ e leitura estrutural de XML.
- Interface com verificação de sintaxe e checagens HTTP nas rotas cobertas. Aceite das jornadas visuais, validação contábil e homologação com autoridades e instituições financeiras exigem evidência separada.

## Medir capacidade

Use um ambiente isolado com dados sintéticos representativos, e registre versão do código, configuração e recursos de CPU e memória, tamanho do banco, índices e número de conexões. Defina volumes-alvo com a empresa piloto antes de estabelecer critérios de aprovação.

1. Gere uma carga inicial de documentos e movimentos distribuídos entre empresas, filiais e períodos. Inclua SKUs com alta disputa e concentração de registros em datas de corte.
2. Meça as latências p50, p95 e p99, a taxa de operações e os erros por fluxo em três condições. Use carga típica, pico simultâneo e retomada depois de falha ou indisponibilidade de uma integração.
3. Observe espera por locks, uso do pool de conexões, consumo de memória, CPU e crescimento de banco. Para consultas lentas, capture o plano no banco de ensaio e repita com a mesma massa após ajustes.
4. Comprove que estoque, razão, documentos e referências externas continuam conciliados depois de expedições simultâneas, tentativas repetidas e fechamento de período. Registre os bloqueios de negócio esperados à parte das falhas técnicas.
5. Preserve os dados de cenário, os comandos e o intervalo da medição para repetir os testes. A suíte funcional cobre exemplos de concorrência. A capacidade operacional depende desse ensaio com volumes definidos.
