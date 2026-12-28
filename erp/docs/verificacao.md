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

O comando `npm test` usa até quatro arquivos de teste em paralelo, tanto localmente quanto no CI. O PostgreSQL do Compose local usa `max_locks_per_transaction=512` para comportar a criação e a remoção simultâneas dos esquemas. Ao usar uma instância externa com orçamento de bloqueios menor, execute `npm test -- --test-concurrency=1`.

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

### Ensaio misto com três filiais

```powershell
node scripts/bench-purchases.mjs 600 24 mixed
```

O terceiro argumento ativa uma fase com criações concorrentes, consultas de pedidos da própria filial e tentativas de consulta entre filiais e empresas. Cada grupo de quatro requisições envia duas criações com a mesma chave, consulta um pedido da própria filial e tenta consultar um pedido de outra filial. Os grupos são distribuídos por três solicitantes de duas empresas. As filiais reutilizam as mesmas chaves dentro dos seus escopos. Para execuções alternativas, informe pelo menos 12 requisições em múltiplos de quatro.

Resultado de 20 de dezembro de 2026 no mesmo ambiente local, com concorrência 24 e pool de oito conexões. As taxas por operação usam a duração da fase mista inteira.

| Operação | Requisições | p50 | p95 | p99 | Requisições por segundo | Erros |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Fase mista | 600 | 29,63 ms | 45,10 ms | 71,59 ms | 786,58 | 0 |
| Criar ou repetir compra | 300 | 36,43 ms | 50,51 ms | 74,17 ms | 393,29 | 0 |
| Consultar pedido da própria filial | 150 | 20,54 ms | 25,42 ms | 52,50 ms | 196,65 | 0 |
| Verificar bloqueio de consulta entre escopos | 150 | 21,12 ms | 26,76 ms | 52,35 ms | 196,65 | 0 |

Os 150 pares de criação devolveram um único identificador por chave e escopo. As 150 sondas entre escopos receberam o HTTP 404 esperado. Cada filial terminou com 51 compras e 51 ações de criação auditadas, contando o pedido de preparação de cada filial. A amostra local mede o fluxo em processo em um esquema recém-migrado. Capacidade corporativa ainda exige duração e volumes representativos, tráfego de rede e fluxos concorrentes além de compras.

### Ensaio misto em rodadas

```powershell
node scripts/bench-purchases.mjs 600 24 mixed 30
```

O quarto argumento, exclusivo do cenário misto quando maior que um, aceita de 1 a 100 rodadas. O script aplica as migrações uma vez, abre uma sessão por filial e executa as rodadas no mesmo esquema descartável. Os registros se acumulam entre rodadas com chaves de criação específicas de cada rodada. Uma rodada mantém o formato de saída anterior.

A saída para várias rodadas registra a duração total da sequência, o número de rodadas executadas e, em cada rodada, latências, vazão, erros, tempo de conferência, pares idempotentes e contagens acumuladas de compras e auditoria por filial. As consultas entre escopos devem receber HTTP 404 a cada rodada. A primeira divergência encerra a sequência com código diferente de zero e preserva as métricas obtidas na saída. O esquema do ensaio é removido ao encerrar.

Em 20 de dezembro de 2026, a verificação local com `node scripts/bench-purchases.mjs 48 8 mixed 3` executou 144 operações em 790,93 ms, após preparar as três filiais. Os 36 pares de criação foram idempotentes e as 36 consultas entre escopos foram bloqueadas. Cada filial terminou com 13 compras e 13 ações de criação auditadas, sem erros. O recorte confirma a execução em rodadas com dados sintéticos. A medição corporativa requer volumes, duração e metas definidos com a empresa piloto.

### Sequência de 30 rodadas com dados acumulados

Em 20 de dezembro de 2026, a revisão `06cc04e` executou `node scripts/bench-purchases.mjs 600 24 mixed 30`. O ambiente local tinha Windows x64, Intel Core i7-7700HQ com oito CPUs lógicas, Node.js 24.22.2 e PostgreSQL 17.12 em contêiner descartável, acessível apenas pelo loopback. O pool usou até oito conexões.

| Operação | Requisições | Faixa do p95 por rodada | Faixa do p99 por rodada | Erros |
| --- | ---: | ---: | ---: | ---: |
| Fase mista | 18.000 | 47,06 a 332,75 ms | 55,79 a 404,81 ms | 0 |
| Criar ou repetir compra | 9.000 | 50,16 a 367,77 ms | 59,15 a 412,53 ms | 0 |
| Consultar pedido da própria filial | 4.500 | 30,12 a 239,48 ms | 36,45 a 304,31 ms | 0 |
| Verificar bloqueio entre escopos | 4.500 | 31,03 a 245,94 ms | 36,08 a 309,98 ms | 0 |

As faixas mostram os menores e maiores percentis observados entre as 30 rodadas. A sequência levou 72.835,68 ms após a preparação, incluindo a conferência de cada rodada. As 30 verificações passaram. Os 4.500 pares de criação foram idempotentes e as 4.500 consultas entre escopos receberam HTTP 404. Cada filial terminou com 1.501 compras e 1.501 ações de criação auditadas, já incluída a compra de preparação. Confirmei a remoção do esquema antes de descartar o contêiner.

O teste usou requisições em processo e compras sintéticas de três filiais de duas empresas. A validação de longa duração, o tráfego HTTP real, as operações concorrentes de outros módulos e as metas de desempenho corporativas seguem pendentes.

### Limites opcionais por rodada

No modo misto, informe um ou os dois limites em milissegundos positivos, com até duas casas decimais. O ensaio conserva o formato original quando os limites são omitidos.

```powershell
node scripts/bench-purchases.mjs 48 8 mixed 3 --max-p95-ms=120 --max-p99-ms=200
```

Cada limite é comparado ao percentil da fase mista de cada rodada, na precisão de centésimos de milissegundo que o relatório exibe. O valor no limite é aceito. A seção `acceptance` registra `limits`, `passed` e `violations`. Cada violação identifica a rodada, o percentil, o valor observado e o limite. Os percentis são calculados nas amostras de cada rodada.

Para avaliar operações separadamente, acrescente o nome `create`, `read` ou `cross-scope` antes do percentil. `create` inclui a criação e a repetição da chave idempotente, `read` mede a leitura autorizada e `cross-scope` mede a consulta que deve retornar HTTP 404 em outra filial ou empresa. Combine os limites por operação com os limites da fase mista. O relatório registra os limites em `acceptance.operationLimits` e identifica a operação nas respectivas violações. O parâmetro `--pool-size` aceita de 1 a 32 conexões, com padrão 8, nos dois modos. O valor usado aparece em `environment.poolSize`.

```powershell
node scripts/bench-purchases.mjs 48 8 mixed 3 --pool-size=4 --max-p95-ms=120 --max-create-p99-ms=200 --max-read-p95-ms=80 --max-cross-scope-p95-ms=60
```

O código de saída é 1 se houver uma violação de latência ou falha funcional. Violações de latência deixam o ensaio percorrer todas as rodadas para reunir as ocorrências. Falhas funcionais continuam interrompendo a sequência. Os limites mostrados no exemplo são sintéticos.

Em 21 de dezembro de 2026, a verificação com PostgreSQL descartável executou dois ensaios de três rodadas com 48 requisições por rodada e concorrência 8. Com os dois limites em 1.000 ms, a saída foi 0. Com os dois em 0,01 ms, foi 1 e o relatório registrou seis violações. As verificações funcionais passaram em todas as rodadas dos dois ensaios.

### Duração mínima do ensaio

No modo misto, `--duration-seconds` substitui a quantidade fixa de rodadas. Aceita de 1 a 3.600 segundos. A contagem começa após preparar as compras iniciais e inclui a carga e a verificação de cada rodada. O ensaio termina ao concluir a primeira rodada que alcança a duração pedida ou ao detectar uma falha funcional.

```powershell
node scripts/bench-purchases.mjs 48 8 mixed --duration-seconds=60
```

O JSON registra a duração solicitada e medida, as rodadas concluídas, o total de requisições e as métricas e verificações por rodada. Os limites opcionais de latência continuam valendo para todas as rodadas. O ensaio usa PostgreSQL local e tráfego sintético em processo.

Em 26 de dezembro de 2026, um ensaio com duração mínima de 60 segundos, 96 requisições por rodada e concorrência 12 concluiu 132 rodadas e 12.672 requisições em 60,46 segundos. As verificações de escopo, idempotência e auditoria passaram em todas as rodadas. Cada uma das três filiais terminou com 1.057 compras e 1.057 ações de criação auditadas, incluindo a compra de preparação.

### Ensaio misto de dois minutos

Em 26 de dezembro de 2026, `node scripts/bench-purchases.mjs 600 24 mixed --duration-seconds=120` completou 44 rodadas e 26.400 requisições em 122,19 segundos após a preparação, com PostgreSQL local. As rodadas tiveram p99 entre 42,00 e 348,80 ms. Todas passaram nas verificações funcionais, com 6.600 pares idempotentes e 2.201 compras e ações de criação auditadas em cada filial, incluindo a preparação. A execução compartilhou a máquina com verificações de desenvolvimento. Os dados e a carga foram sintéticos.

### Ensaio misto com compras acumuladas

Use `--seed-per-branch` para criar entre 1 e 10.000 compras por filial antes da primeira rodada do modo misto. A preparação usa a mesma API autenticada de compras e o limite de concorrência do ensaio. As consultas das rodadas variam os pedidos iniciais de cada filial. Cada rodada confere as compras iniciais e as novas contra as ações de criação auditadas e verifica a idempotência e o isolamento de escopos.

```powershell
node scripts/bench-purchases.mjs 120 12 mixed 3 --seed-per-branch=1000
```

O JSON inclui as métricas da preparação em `seed` e a quantidade inicial total em `seededPurchases`. A duração das rodadas e os limites por percentil usam somente as medições após a preparação.

Em 27 de dezembro de 2026, o comando acima preparou 3.000 compras em 8,33 segundos e completou as três rodadas com 360 requisições e p99 entre 36,07 e 41,57 ms. Cada filial terminou com 1.030 compras e 1.030 ações de criação auditadas. Os 90 pares idempotentes e as 90 leituras entre escopos passaram. A consulta após os ensaios confirmou a remoção dos esquemas descartáveis.
