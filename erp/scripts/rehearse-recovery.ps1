[CmdletBinding()]
param(
    [ValidateNotNullOrEmpty()]
    [string] $ReportPath
)

$ErrorActionPreference = 'Stop'
if ($ReportPath) {
    $reportFullPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($ReportPath)
    $reportDirectory = [IO.Path]::GetDirectoryName($reportFullPath)
    if (-not [IO.Directory]::Exists($reportDirectory)) {
        throw 'O diretório do relatório de recuperação deve existir.'
    }
    if (Test-Path -LiteralPath $reportFullPath) {
        throw 'O caminho do relatório de recuperação já existe.'
    }
}
$startedAt = [DateTimeOffset]::UtcNow
$stopwatch = [Diagnostics.Stopwatch]::StartNew()
$erpRoot = Split-Path -Parent $PSScriptRoot
$migrationFiles = Get-ChildItem -LiteralPath (Join-Path $erpRoot 'src') -Recurse -File -Filter '*.sql' |
    Where-Object Name -Match '^\d{3}-.*\.sql$' | Sort-Object Name
if (-not $migrationFiles -or $migrationFiles[0].Name -ne '001-initial.sql') {
    throw 'As migrações esperadas do ERP não foram encontradas.'
}

$runId = [guid]::NewGuid().ToString('N')
$container = "erp-recovery-$runId"
$source = "erp_source_$runId"
$target = "erp_restore_$runId"
$dumpFile = '/tmp/erp-recovery.dump'
$image = 'postgres:17-alpine'
$owner = 'erp_recovery'
$containerId = $null

function Invoke-Docker([string[]] $Arguments) {
    $output = & docker @Arguments
    if ($LASTEXITCODE -ne 0) { throw "O Docker retornou código $LASTEXITCODE durante o ensaio." }
    return $output
}

function Invoke-Database([string] $Database, [string] $Sql) {
    if ($Database -notin @($source, $target)) { throw 'Banco fora do ensaio.' }
    $output = $Sql | & docker exec -i $containerId psql -X -q -A -t -v ON_ERROR_STOP=1 -U $owner -d $Database
    if ($LASTEXITCODE -ne 0) { throw "O PostgreSQL retornou código $LASTEXITCODE durante o ensaio." }
    return $output
}

$fixture = @'
INSERT INTO erp_company (id, name) VALUES ('recovery-demo', 'Empresa sintética');
INSERT INTO erp_branch (company_id, id, name, jurisdiction) VALUES ('recovery-demo', 'recovery-sp', 'Filial sintética', 'BR-SP');
INSERT INTO erp_accounting_policy (company_id, time_zone) VALUES ('recovery-demo', 'America/Sao_Paulo');
INSERT INTO erp_accounting_period (company_id, period, status) VALUES ('recovery-demo', DATE '2026-12-01', 'CLOSED');
INSERT INTO erp_purchase (id, company_id, branch_id, snapshot)
VALUES ('45032bb7-51c2-4a05-be25-adc796ceb96a', 'recovery-demo', 'recovery-sp',
        '{"supplier":"Fornecedor sintético","currency":"BRL","status":"RECEIVED","receipts":[{"id":"R-1","items":[{"sku":"SKU-REC","quantity":5}]}],"journal":[]}');
INSERT INTO erp_purchase_action (purchase_id, actor_id, action, request_key)
VALUES ('45032bb7-51c2-4a05-be25-adc796ceb96a', 'warehouse-demo', 'receive', 'receive-key-1');
INSERT INTO erp_action_request (company_id, branch_id, actor_id, request_key, fingerprint, result)
VALUES ('recovery-demo', 'recovery-sp', 'warehouse-demo', 'receive-key-1', 'synthetic-fingerprint', '{"receiptId":"R-1"}');
INSERT INTO erp_stock_position (company_id, branch_id, sku, on_hand, reserved)
VALUES ('recovery-demo', 'recovery-sp', 'SKU-REC', 5, 2);
INSERT INTO erp_stock_movement (company_id, branch_id, sku, source_type, source_id, on_hand_delta, reserved_delta)
VALUES ('recovery-demo', 'recovery-sp', 'SKU-REC', 'purchase', '45032bb7-51c2-4a05-be25-adc796ceb96a', 5, 0);
WITH posted AS (
    INSERT INTO erp_ledger_entry (company_id, branch_id, period, module, document_id, source_entry_id,
        source_type, source_reference, currency, occurred_at)
    VALUES ('recovery-demo', 'recovery-sp', DATE '2026-12-01', 'purchase', '45032bb7-51c2-4a05-be25-adc796ceb96a',
        'J-1', 'receipt', 'R-1', 'BRL', TIMESTAMPTZ '2026-12-15 10:00:00-03') RETURNING id
)
INSERT INTO erp_ledger_line (entry_id, line_number, account, debit_minor, credit_minor)
SELECT id, 1, 'INVENTORY', 5000, 0 FROM posted
UNION ALL SELECT id, 2, 'RECEIPT_CLEARING', 0, 5000 FROM posted;
'@

$snapshotSql = @'
SELECT jsonb_build_object(
  'purchases', (SELECT jsonb_agg(to_jsonb(p) ORDER BY id) FROM erp_purchase p),
  'audit', (SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM erp_purchase_action a),
  'requests', (SELECT jsonb_agg(to_jsonb(r) ORDER BY request_key) FROM erp_action_request r),
  'stock', (SELECT jsonb_agg(to_jsonb(s) ORDER BY sku) FROM erp_stock_position s),
  'stockMovements', (SELECT jsonb_agg(to_jsonb(s) ORDER BY id) FROM erp_stock_movement s),
  'periods', (SELECT jsonb_agg(to_jsonb(p) ORDER BY period) FROM erp_accounting_period p),
  'ledger', (SELECT jsonb_agg(to_jsonb(e) ORDER BY id) FROM erp_ledger_entry e),
  'ledgerLines', (SELECT jsonb_agg(to_jsonb(l) ORDER BY entry_id, line_number) FROM erp_ledger_line l),
  'unbalancedEntries', (SELECT count(*) FROM (
      SELECT entry_id FROM erp_ledger_line GROUP BY entry_id HAVING sum(debit_minor) <> sum(credit_minor)
  ) unbalanced)
);
'@

try {
    $containerId = Invoke-Docker -Arguments @('run', '--detach', '--rm', '--network', 'none', '--name', $container,
        '--env', "POSTGRES_USER=$owner", '--env', 'POSTGRES_HOST_AUTH_METHOD=trust', $image)
    if ($containerId -notmatch '^[a-f0-9]{64}$') { throw 'ID de contêiner inesperado.' }

    $postgresReady = $false
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
        & docker exec $containerId pg_isready -q -h 127.0.0.1 -U $owner -d postgres
        if ($LASTEXITCODE -eq 0) { $postgresReady = $true; break }
        Start-Sleep -Seconds 1
    }
    if (-not $postgresReady) { throw 'A instância isolada do PostgreSQL não ficou pronta.' }

    foreach ($database in @($source, $target)) {
        Invoke-Docker -Arguments @('exec', $containerId, 'createdb', '-U', $owner, $database) | Out-Null
    }
    foreach ($migration in $migrationFiles) {
        $sql = Get-Content -LiteralPath $migration.FullName -Raw
        Invoke-Database $source "BEGIN;`n$sql`nCOMMIT;" | Out-Null
    }
    Invoke-Database $source "BEGIN;`n$fixture`nCOMMIT;" | Out-Null
    $before = (Invoke-Database $source $snapshotSql) -join "`n"
    $dumpDuration = Measure-Command {
        Invoke-Docker -Arguments @('exec', $containerId, 'pg_dump', '-U', $owner, '-Fc', '-f', $dumpFile, $source) | Out-Null
    }
    $restoreDuration = Measure-Command {
        Invoke-Docker -Arguments @('exec', $containerId, 'pg_restore', '-U', $owner, '--single-transaction',
            '--exit-on-error', '--no-owner', '--no-privileges', '-d', $target, $dumpFile) | Out-Null
    }
    $after = (Invoke-Database $target $snapshotSql) -join "`n"
    if ([string]::IsNullOrWhiteSpace($before) -or $before -cne $after) { throw 'O conteúdo restaurado diverge da origem.' }
    $state = $after | ConvertFrom-Json
    if ($state.purchases.Count -ne 1 -or $state.audit.Count -ne 1 -or $state.requests.Count -ne 1 -or
        $state.stock[0].on_hand -ne 5 -or $state.stock[0].reserved -ne 2 -or $state.stockMovements.Count -ne 1 -or
        $state.periods[0].status -ne 'CLOSED' -or $state.ledger.Count -ne 1 -or $state.ledgerLines.Count -ne 2 -or
        $state.unbalancedEntries -ne 0) {
        throw 'O conteúdo restaurado não satisfaz o cenário do ensaio.'
    }
    $nextAuditId = Invoke-Database $target "SELECT nextval(pg_get_serial_sequence('erp_purchase_action', 'id'));"
    if ($nextAuditId -ne '2') { throw 'A sequência da auditoria não foi recuperada no valor esperado.' }
} finally {
    if ($containerId -match '^[a-f0-9]{64}$') {
        Invoke-Docker -Arguments @('stop', $containerId) | Out-Null
    }
}
$stopwatch.Stop()

$dumpMs = [math]::Round($dumpDuration.TotalMilliseconds, 1)
$restoreMs = [math]::Round($restoreDuration.TotalMilliseconds, 1)
if ($ReportPath) {
    $report = [ordered]@{
        schemaVersion = 1
        outcome = 'verified'
        startedAtUtc = $startedAt.ToString('o')
        durationMs = $stopwatch.ElapsedMilliseconds
        migrationCount = $migrationFiles.Count
        dumpMs = $dumpMs
        restoreMs = $restoreMs
        restored = [ordered]@{
            purchaseCount = $state.purchases.Count
            purchaseAuditCount = $state.audit.Count
            idempotencyRecordCount = $state.requests.Count
            nextPurchaseAuditId = [int]$nextAuditId
            unitsOnHand = $state.stock[0].on_hand
            unitsReserved = $state.stock[0].reserved
            stockMovementCount = $state.stockMovements.Count
            accountingPeriodStatus = $state.periods[0].status
            ledgerEntryCount = $state.ledger.Count
            ledgerLineCount = $state.ledgerLines.Count
            unbalancedEntryCount = $state.unbalancedEntries
        }
    }
    $pendingPath = Join-Path $reportDirectory ('.erp-recovery-' + [guid]::NewGuid().ToString('N') + '.tmp')
    $pendingStream = [IO.File]::Open($pendingPath, [IO.FileMode]::CreateNew)
    try {
        try {
            $reportBytes = [Text.Encoding]::UTF8.GetBytes(($report | ConvertTo-Json -Depth 6) + [Environment]::NewLine)
            $pendingStream.Write($reportBytes, 0, $reportBytes.Length)
        } finally {
            $pendingStream.Dispose()
        }
        [IO.File]::Move($pendingPath, $reportFullPath, $false)
    } finally {
        if ([IO.File]::Exists($pendingPath)) { [IO.File]::Delete($pendingPath) }
    }
}

[pscustomobject]@{
    Estado = 'Recuperado e conferido'
    Compras = $state.purchases.Count
    AcoesAuditadas = $state.audit.Count
    RegistrosIdempotencia = $state.requests.Count
    Estoque = $state.stock[0].on_hand
    Reservado = $state.stock[0].reserved
    Periodo = $state.periods[0].status
    Lancamentos = $state.ledger.Count
    DumpMs = $dumpMs
    RestoreMs = $restoreMs
}
