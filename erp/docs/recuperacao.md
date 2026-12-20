# Ensaio de recuperação do PostgreSQL

Execute na raiz do ERP com PowerShell 7 e Docker Desktop ativo.

```powershell
pwsh -NoProfile -File ./scripts/rehearse-recovery.ps1
```

O script inicia um contêiner PostgreSQL 17 isolado, sem rede, portas publicadas ou montagem de dados do ERP. Gera dois bancos exclusivos para a execução, aplica as migrações ao primeiro e grava um cenário sintético. Em seguida, produz um arquivo local em formato customizado, restaura o segundo banco em uma transação e compara os registros. O contêiner e seu volume anônimo são descartados ao final.

A comparação verifica o pedido, a trilha de auditoria, o resultado de uma chave de idempotência, a posição e o movimento de estoque, a competência fechada e os dois lados do lançamento contábil. Também verifica o próximo identificador da sequência de auditoria. O ensaio falha se qualquer verificação divergir.

Em 20/12/2026, o ensaio local recuperou uma compra, uma ação de auditoria, uma chave de idempotência e um lançamento de partidas dobradas. A posição de estoque permaneceu com cinco unidades e duas reservadas. A competência continuou fechada. O backup levou 889,7 ms e a restauração, 753,8 ms neste conjunto sintético. O contêiner foi removido ao final.

O PostgreSQL produz um backup lógico consistente de um banco com `pg_dump`. A recuperação usa o formato customizado e `pg_restore` com interrupção em caso de erro. [Documentação de pg_dump](https://www.postgresql.org/docs/17/app-pgdump.html) · [Documentação de pg_restore](https://www.postgresql.org/docs/17/app-pgrestore.html)

## Recuperação a um ponto escolhido no WAL

```powershell
pwsh -NoProfile -File ./scripts/rehearse-pitr.ps1
```

O ensaio usa um contêiner descartável com dois diretórios de dados, sockets Unix internos e um arquivo WAL local. Aplica as duas primeiras migrações do ERP para criar o cenário mínimo de compras e estoque. Após o backup físico com `pg_basebackup`, o banco de origem registra um recebimento sintético e cria o ponto de restauração `erp_pitr_target`. Em seguida registra um estorno e confirma que o WAL desse estorno foi arquivado. O banco recuperado reaplica o WAL até o marcador e precisa concluir a promoção antes da conferência. [Recuperação a ponto no tempo no PostgreSQL 17](https://www.postgresql.org/docs/17/continuous-archiving.html) · [Alvos de recuperação e configuração](https://www.postgresql.org/docs/17/runtime-config-wal.html#RUNTIME-CONFIG-WAL-RECOVERY-TARGET)

No ensaio local de 20/12/2026, a origem terminou com a compra estornada, saldo zero e dois movimentos. A instância recuperada preservou o recebimento posterior ao backup, cinco unidades em estoque e exatamente um movimento, uma ação auditada e uma chave de idempotência. O estorno posterior ao marcador ficou fora da recuperação. O script falha se o WAL não chegar ao arquivo, se a instância não concluir a promoção ou se qualquer estado divergir.

O backup e os arquivos WAL ficam no mesmo contêiner e são descartados ao término. O ensaio usa dados sintéticos e demonstra o limite de recuperação escolhido. A validação de produção exige armazenamento independente do WAL e do backup, retenção definida e testes com todo o esquema e volume representativo.

## Critérios para produção

Defina o tempo-alvo de recuperação e a perda de dados tolerável com o responsável pela operação. Faça um ensaio periódico com volumes representativos e valide acesso, integrações e operações após recuperar os dados. Teste retenção, proteção e acesso aos backups, restauração em outra instância e recuperação até um ponto no tempo. O temporizador deste script mede o backup e a restauração do conjunto sintético local.
