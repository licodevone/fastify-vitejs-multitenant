# Ensaio de recuperação do PostgreSQL

Execute na raiz do ERP com PowerShell 7 e Docker Desktop ativo.

```powershell
pwsh -NoProfile -File ./scripts/rehearse-recovery.ps1
```

O script usa a imagem local `postgres:17-alpine` e inicia um contêiner isolado, sem rede, portas publicadas ou montagem de dados do ERP. Gera dois bancos exclusivos para a execução, aplica as migrações ao primeiro e grava um cenário sintético. Em seguida, produz um arquivo local em formato customizado, restaura o segundo banco em uma transação e compara os registros. O contêiner e seu volume anônimo são descartados ao final.

A comparação verifica a compra, a trilha de auditoria, o resultado da chave de idempotência, a posição e o movimento de estoque, a competência fechada e os dois lados do lançamento contábil em cada escopo. As duas empresas sintéticas reutilizam o identificador da filial, o SKU, a referência de recebimento e a chave de idempotência, com compras distintas. A primeira filial tem cinco unidades, duas reservadas e saldo de estoque de R$ 50,00 no razão. A segunda tem nove unidades, uma reservada e saldo de estoque de R$ 90,00. O ensaio exige os saldos próprios de cada escopo na restauração e verifica o próximo identificador global da sequência de auditoria.

Em 20/12/2026, o ensaio local recuperou uma compra, uma ação de auditoria, uma chave de idempotência e um lançamento de partidas dobradas. A posição de estoque permaneceu com cinco unidades e duas reservadas. A competência continuou fechada. O backup levou 889,7 ms e a restauração, 753,8 ms neste conjunto sintético. O contêiner foi removido ao final.

Na execução ampliada, as 124 migrações foram aplicadas e cada escopo recuperou uma compra, uma ação de auditoria, uma chave de idempotência, um movimento de estoque e um lançamento equilibrado. Os saldos próprios de cinco e nove unidades foram conferidos, e o próximo identificador da auditoria foi 3. O ensaio completo levou 55.223 ms, com 1.824,8 ms de backup e 5.318,2 ms de restauração.

O escopo principal também contém uma proposta de encerramento aprovada em outra competência, aberta. A restauração confere o retrato das partidas, a conta de contrapartida, a autoria e a decisão de revisão. O ensaio tenta alterar e excluir a proposta restaurada e exige que o banco recuse ambas as operações. As partidas da proposta são dados sintéticos de conferência. O ensaio com a proposta passou em 70.699 ms, com 126 migrações, 1.504,5 ms de backup e 6.848,5 ms de restauração.

O PostgreSQL produz um backup lógico consistente de um banco com `pg_dump`. A recuperação usa o formato customizado e `pg_restore` com interrupção em caso de erro. [Documentação de pg_dump](https://www.postgresql.org/docs/17/app-pgdump.html) · [Documentação de pg_restore](https://www.postgresql.org/docs/17/app-pgrestore.html)

Para guardar a evidência do ensaio lógico, informe um arquivo novo em um diretório já existente.

```powershell
pwsh -NoProfile -File ./scripts/rehearse-recovery.ps1 -ReportPath ./recuperacao-logica.json
```

O JSON versionado é publicado após a conferência e a remoção do contêiner. Ele registra a duração total, os tempos do backup e da restauração e a quantidade de migrações. Em `restored.branches`, cada empresa e filial tem contagens verificadas, posição de estoque, competência e saldos por conta em unidades monetárias mínimas como texto. Os campos legados de contagem e estoque e a saída do console descrevem o primeiro escopo. A sequência de auditoria é global. O arquivo de backup e os dados sintéticos continuam restritos ao contêiner descartável.

O campo `restored.resultClosingProposal` registra a competência, o escopo, o retrato aprovado, a trilha de revisão e a confirmação das verificações de imutabilidade.

O relatório registra em `archiveBytes` o tamanho do arquivo lógico. Os parâmetros opcionais `-MaxDumpMs` e `-MaxRestoreMs` aplicam limites independentes de 1 a 3.600.000 ms às fases medidas. A comparação usa a precisão de décimos de milissegundo do relatório e aceita o valor no limite.

```powershell
pwsh -NoProfile -File ./scripts/rehearse-recovery.ps1 -MaxDumpMs 10000 -MaxRestoreMs 15000 -ReportPath ./recuperacao-com-limites.json
```

Após validar o conteúdo restaurado e remover o contêiner, o script registra em `acceptance` os limites, o resultado e as violações. Se houver violação, o relatório continua disponível e o processo retorna erro. Os valores do exemplo são sintéticos.

Em 26/12/2026, dois ensaios locais usaram contêineres independentes em paralelo. Ambos conferiram o conteúdo restaurado. A execução com limites de 60.000 ms por fase registrou 900.097 bytes, 844,2 ms de backup e 3.399,8 ms de restauração e terminou com saída zero. Com limite de restauração de 1 ms, a segunda execução registrou a violação de 3.419,6 ms no JSON e retornou código 1.

## Recuperação a um ponto escolhido no WAL

```powershell
pwsh -NoProfile -File ./scripts/rehearse-pitr.ps1
```

O ensaio requer a imagem local `postgres:17-alpine` e usa dois contêineres descartáveis sem rede, com sockets Unix internos e um volume de contingência. Aplica em ordem todas as migrações SQL numeradas encontradas em `src/`. Após o backup físico com `pg_basebackup`, o banco de origem registra um recebimento sintético de cinco unidades no valor de R$ 50,00, fecha a competência de dezembro de 2026 e registra o início de uma etapa de fabricação. O ponto de restauração `erp_pitr_target` é gravado após essa transação. Em seguida, a origem reabre a competência, estorna o recebimento, encerra a etapa e confirma o arquivamento do respectivo WAL. [Recuperação a ponto no tempo no PostgreSQL 17](https://www.postgresql.org/docs/17/continuous-archiving.html) · [Alvos de recuperação e configuração](https://www.postgresql.org/docs/17/runtime-config-wal.html#RUNTIME-CONFIG-WAL-RECOVERY-TARGET)

No ensaio local de 20/12/2026, a origem terminou com a competência reaberta, a compra estornada e saldo zero no estoque e nas duas contas envolvidas. A instância recuperada preservou a competência fechada, a ação de fechamento, cinco unidades em estoque, um movimento de recebimento, uma ação de compra auditada e uma chave de idempotência. O razão recuperado continha apenas o lançamento original, com R$ 50,00 de débito em estoque e R$ 50,00 de crédito na conta de transição de recebimentos. A conferência inclui o vínculo do estorno ao lançamento original na origem, a soma dos movimentos de estoque e o saldo por conta nos dois bancos. O script falha se o WAL não chegar ao arquivo, se a instância não concluir a promoção ou se qualquer estado conferido divergir.

O ensaio ampliado com 124 migrações também conferiu a ordem liberada e os eventos da primeira etapa de fabricação. A origem preservou o início e o encerramento. A instância recuperada preservou o início, com autoria, justificativa e horário, e deixou o encerramento posterior fora da trilha restaurada.

Uma segunda ordem sintética conclui a produção de duas unidades, consome três unidades de insumo e registra a contagem inicial do lote antes do marcador. O estorno posterior retira o produto, repõe o insumo e reabre a ordem na origem. O banco recuperado mantém a ordem concluída, duas unidades do produto, quatro de insumo e os movimentos originais. A conferência exige que o estorno, o evento do lote e os movimentos inversos apareçam apenas na origem.

O backup e o WAL permanecem no volume local após o encerramento do contêiner de origem. O contêiner de recuperação monta esse volume em modo somente leitura, verifica o manifesto e os arquivos com `pg_verifybackup` e restaura uma cópia até o marcador. A conferência de compras, estoque, razão e fabricação usa os estados coletados nas duas fases. O volume é descartado ao término. A validação para produção exige armazenamento independente do WAL e do backup, retenção definida e testes com volume representativo, fluxos da aplicação e integrações. [Verificação de backup físico no PostgreSQL 17](https://www.postgresql.org/docs/17/app-pgverifybackup.html)

Para verificar a recuperação a partir de armazenamento provisionado para o piloto, informe em `-ArtifactVolume` o nome de um volume já configurado no Docker e gravável pelo usuário `postgres` da imagem. Escolha um volume dedicado ao ensaio, com retenção e controle de acesso definidos. O script cria um diretório exclusivo por execução, monta o volume em modo somente leitura na recuperação e mantém os artefatos para inspeção, inclusive após uma falha. A remoção dos artefatos segue a política do operador.

```powershell
pwsh -NoProfile -File ./scripts/rehearse-pitr.ps1 -ArtifactVolume erp-pitr-piloto -SyntheticProductCount 25000 -ReportPath ./pitr-piloto.json
```

O objeto `artifactStorage` do JSON identifica o modo de armazenamento, o driver, o diretório e a retenção. Use `retainedVolume` e `directory` para localizar os artefatos preservados. `retainedVolume` tem valor nulo para os ensaios com volume temporário. `files.backup` e `files.wal` mostram a contagem de arquivos regulares (`files`) e a soma dos seus tamanhos lógicos em bytes (`logicalBytes`), medidas no volume somente leitura depois da conferência. Esses valores permitem comparar o tamanho do conjunto entre ensaios. `physicalIndependence` permanece `not-verified`. A equipe de infraestrutura deve confirmar e documentar o domínio de falha e a disponibilidade do armazenamento separado ao simular a perda da origem.

Para repetir a conferência a partir dos mesmos artefatos, informe o volume e o diretório do relatório original. A execução inicia somente o contêiner de recuperação, abre o volume em leitura e obtém o volume sintético e a quantidade de migrações dos metadados gravados na origem. O relatório marca `runMode: replay-retained` e `sourcePhaseMs: null`. O novo resultado permite conferir o ponto de restauração, os estados operacionais e o inventário dos arquivos retidos.

```powershell
$evidencia = Get-Content ./pitr-piloto.json -Raw | ConvertFrom-Json
pwsh -NoProfile -File ./scripts/rehearse-pitr.ps1 -ArtifactVolume $evidencia.artifactStorage.retainedVolume -ReplayRunId $evidencia.artifactStorage.directory -ReportPath ./pitr-reexecucao.json
```

A reexecução exige os metadados produzidos pelo script com suporte a `-ReplayRunId`. Selecione artefatos gerados para o ensaio sintético correspondente. A verificação usa os critérios da versão do script em execução.

A CI do ERP repete o ensaio com 25.000 produtos sintéticos em um trabalho próprio para mudanças que acionam o workflow. A execução registra a quantidade de migrações, o ponto de restauração, o segmento WAL e os estados conferidos no log. A execução aprovada publica o JSON no artefato `erp-pitr`, com retenção de 30 dias. Qualquer divergência ou ausência do relatório reprova o trabalho de recuperação.

O comando local usa 1.000 produtos sintéticos por padrão em uma empresa separada. Use `-SyntheticProductCount` entre 0 e 100.000. O valor `0` executa apenas os cenários funcionais. Cada produto recebe uma posição e um movimento no backup. Um segundo movimento entra no WAL antes do ponto de restauração e um terceiro depois. O script exige três movimentos por produto e saldo de duas unidades na origem, e dois movimentos e saldo de três unidades por produto na recuperação. Também verifica a consistência entre o saldo e os movimentos de cada posição.

Para guardar a evidência do ensaio em JSON, informe um arquivo novo em um diretório já existente.

```powershell
pwsh -NoProfile -File ./scripts/rehearse-pitr.ps1 -SyntheticProductCount 25000 -ReportPath ./pitr-ensaio.json
```

O arquivo é publicado após o sucesso do ensaio. O relatório registra alvo de recuperação, segmento WAL posterior ao alvo, quantidade de migrações e estados da origem e da instância recuperada. Os campos `backupVerified` e `restoreEnvironment` registram a verificação e o modo de recuperação. O campo `productionStepEvents` de cada estado contém os eventos conferidos da etapa, com identificador da ordem, SKU, situação da ordem, sequência, ação, autoria, justificativa e horário. O campo `productionOutput` registra o estado da segunda ordem, os saldos do lote, produto e insumo, a evidência de estorno e os eventos e movimentos físicos conferidos. O campo `durationMs` cobre a leitura das migrações e as duas fases do ensaio. O campo `amountMinor` usa texto decimal para preservar os valores exatos em unidades monetárias mínimas.

`syntheticScale` registra o volume solicitado e, para origem e recuperação, a contagem de produtos, posições e movimentos por fase, o saldo de estoque e a quantidade de posições inconsistentes.

O log e o JSON registram a duração de cada fase. `sourcePhaseMs` mede a preparação da origem, o backup e as alterações usadas no ensaio. `restorePhaseMs` mede o tempo desde a execução do contêiner de recuperação até o fim da conferência. Inclui a verificação do backup, a inicialização do PostgreSQL e o inventário dos arquivos quando o relatório JSON é solicitado.

Para verificar um limite no ambiente de teste, acrescente `-MaxRestoreMilliseconds` ao comando do ensaio. O limite, em milissegundos, aparece em `maxRestoreMs` no JSON, com valor nulo quando omitido. Se a fase de recuperação ultrapassar o limite, o comando falha, registra a duração no log e o relatório de sucesso fica indisponível. Esse tempo vale para o ambiente e o volume sintético selecionados.

## Critérios para produção

Defina o tempo-alvo de recuperação e a perda de dados tolerável com o responsável pela operação. Faça um ensaio periódico com volumes representativos e valide acesso, integrações e operações após recuperar os dados. Teste retenção, proteção e acesso aos backups, restauração em outra instância e recuperação até um ponto no tempo. O temporizador deste script mede o backup e a restauração do conjunto sintético local.
