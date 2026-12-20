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

### Ensaio sintético de referência

Execute na pasta `erp` após subir o PostgreSQL local. Os argumentos opcionais informam quantidade de requisições por fase e concorrência. Por padrão, o script cria 100 pedidos e depois consulta 100 detalhes, com até 8 requisições simultâneas por fase. O script usa a sessão autenticada de um solicitante do piloto, executa migrações em um esquema descartável e o remove ao término. A verificação final compara o número de compras persistidas e o de ações de criação auditadas.

```powershell
$env:ERP_TEST_DATABASE_URL = 'postgresql://erp_local:erp_local@127.0.0.1:5442/erp_local'
node scripts/bench-purchases.mjs 100 8
```

Resultado de uma execução local em 20 de dezembro de 2026, em Windows x64, Intel Core i7-7700HQ com 8 CPUs lógicas, Node.js 24.22.2, PostgreSQL 17.12 no Docker e pool de até 8 conexões.

| Fase | Requisições | p50 | p95 | Máxima | Requisições por segundo | Erros |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Criar pedido | 100 | 107,69 ms | 200,71 ms | 236,69 ms | 67,58 | 0 |
| Consultar detalhe | 100 | 14,63 ms | 50,19 ms | 70,35 ms | 378,40 | 0 |

O banco registrou 100 compras e 100 ações de criação. A consulta posterior confirmou a remoção do esquema do ensaio. A latência é medida depois que o trabalhador admite a requisição, e a vazão usa o tempo total da fase. Os números refletem um único teste com dados sintéticos, um usuário, uma filial e banco recém-migrado. O Fastify executa as requisições em processo. Capacidade corporativa exige testes com volume acumulado, tráfego de rede real, usuários e filiais simultâneos, disputa de estoque, fechamento e integrações externas.

### Segundo ensaio com percentil 99

Em 20 de dezembro de 2026, o mesmo ambiente executou `node scripts/bench-purchases.mjs 100 8` e `node scripts/bench-purchases.mjs 600 24` em sequência. Os esquemas foram isolados por execução e o pool permaneceu limitado a oito conexões.

| Fase | Requisições | Concorrência | p50 | p95 | p99 | Requisições por segundo | Erros |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Criar pedido | 100 | 8 | 17,48 ms | 68,92 ms | 72,83 ms | 365,67 | 0 |
| Consultar detalhe | 100 | 8 | 4,59 ms | 5,88 ms | 6,83 ms | 1.632,72 | 0 |
| Criar pedido | 600 | 24 | 45,46 ms | 56,98 ms | 107,34 ms | 498,72 | 0 |
| Consultar detalhe | 600 | 24 | 14,55 ms | 21,64 ms | 30,80 ms | 1.565,55 | 0 |

Os dois recortes confirmaram uma compra persistida e uma ação auditada para cada criação solicitada. As medições representam amostras locais do fluxo de compras em processo, com dados sintéticos de um usuário e uma filial.
