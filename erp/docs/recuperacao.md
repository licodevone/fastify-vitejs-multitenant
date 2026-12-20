# Ensaio de recuperação do PostgreSQL

Execute na raiz do ERP com PowerShell 7 e Docker Desktop ativo.

```powershell
pwsh -NoProfile -File ./scripts/rehearse-recovery.ps1
```

O script inicia um contêiner PostgreSQL 17 isolado, sem rede, portas publicadas ou montagem de dados do ERP. Gera dois bancos exclusivos para a execução, aplica as migrações ao primeiro e grava um cenário sintético. Em seguida, produz um arquivo local em formato customizado, restaura o segundo banco em uma transação e compara os registros. O contêiner e seu volume anônimo são descartados ao final.

A comparação verifica o pedido, a trilha de auditoria, o resultado de uma chave de idempotência, a posição e o movimento de estoque, a competência fechada e os dois lados do lançamento contábil. Também verifica o próximo identificador da sequência de auditoria. O ensaio falha se qualquer verificação divergir.

Em 20/12/2026, o ensaio local recuperou uma compra, uma ação de auditoria, uma chave de idempotência e um lançamento de partidas dobradas. A posição de estoque permaneceu com cinco unidades e duas reservadas. A competência continuou fechada. O backup levou 889,7 ms e a restauração, 753,8 ms neste conjunto sintético. O contêiner foi removido ao final.

O PostgreSQL produz um backup lógico consistente de um banco com `pg_dump`. A recuperação usa o formato customizado e `pg_restore` com interrupção em caso de erro. [Documentação de pg_dump](https://www.postgresql.org/docs/17/app-pgdump.html) · [Documentação de pg_restore](https://www.postgresql.org/docs/17/app-pgrestore.html)

## Critérios para produção

Defina o tempo-alvo de recuperação e a perda de dados tolerável com o responsável pela operação. Faça um ensaio periódico com volumes representativos e valide acesso, integrações e operações após recuperar os dados. Teste retenção, proteção e acesso aos backups, restauração em outra instância e recuperação até um ponto no tempo. O temporizador deste script mede o backup e a restauração do conjunto sintético local.
