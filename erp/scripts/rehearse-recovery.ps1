[CmdletBinding()]
param(
    [ValidateNotNullOrEmpty()]
    [string] $ReportPath,
    [ValidateRange(1, 3600000)]
    [int] $MaxDumpMs,
    [ValidateRange(1, 3600000)]
    [int] $MaxRestoreMs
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
CREATE TEMP TABLE recovery_fixture ON COMMIT DROP AS
SELECT company_id, 'recovery-sp' AS branch_id, purchase_id::uuid, units, reserved, amount_minor
FROM (VALUES
    ('recovery-demo', '45032bb7-51c2-4a05-be25-adc796ceb96a', 5, 2, 5000),
    ('recovery-peer', 'd563b664-0018-4803-be92-3bf46ba81453', 9, 1, 9000)
) AS fixtures(company_id, purchase_id, units, reserved, amount_minor);

INSERT INTO erp_company (id, name)
SELECT company_id, 'Empresa sintética ' || company_id FROM recovery_fixture;
INSERT INTO erp_branch (company_id, id, name, jurisdiction)
SELECT company_id, branch_id, 'Filial sintética', 'BR-SP' FROM recovery_fixture;
INSERT INTO erp_accounting_policy (company_id, time_zone)
SELECT company_id, 'America/Sao_Paulo' FROM recovery_fixture;
INSERT INTO erp_accounting_period (company_id, period, status)
SELECT company_id, DATE '2026-12-01', 'CLOSED' FROM recovery_fixture;
INSERT INTO erp_purchase (id, company_id, branch_id, snapshot)
SELECT purchase_id, company_id, branch_id,
    jsonb_build_object('supplier', 'Fornecedor sintético', 'currency', 'BRL', 'status', 'RECEIVED',
      'receipts', jsonb_build_array(jsonb_build_object('id', 'R-1', 'items',
        jsonb_build_array(jsonb_build_object('sku', 'SKU-REC', 'quantity', units)))), 'journal', '[]'::jsonb)
FROM recovery_fixture;
INSERT INTO erp_purchase_action (purchase_id, actor_id, action, request_key)
SELECT purchase_id, 'warehouse-demo', 'receive', 'receive-key-1' FROM recovery_fixture ORDER BY company_id;
INSERT INTO erp_action_request (company_id, branch_id, actor_id, request_key, fingerprint, result)
SELECT company_id, branch_id, 'warehouse-demo', 'receive-key-1', 'synthetic-fingerprint',
    jsonb_build_object('receiptId', 'R-1', 'quantity', units) FROM recovery_fixture;
INSERT INTO erp_stock_position (company_id, branch_id, sku, on_hand, reserved)
SELECT company_id, branch_id, 'SKU-REC', units, reserved FROM recovery_fixture;
INSERT INTO erp_stock_movement (company_id, branch_id, sku, source_type, source_id, on_hand_delta, reserved_delta)
SELECT company_id, branch_id, 'SKU-REC', 'purchase', purchase_id, units, 0 FROM recovery_fixture;
WITH posted AS (
    INSERT INTO erp_ledger_entry (company_id, branch_id, period, module, document_id, source_entry_id,
        source_type, source_reference, currency, occurred_at)
    SELECT company_id, branch_id, DATE '2026-12-01', 'purchase', purchase_id,
        'J-1', 'receipt', 'R-1', 'BRL', TIMESTAMPTZ '2026-12-15 10:00:00-03'
    FROM recovery_fixture RETURNING id, company_id
)
INSERT INTO erp_ledger_line (entry_id, line_number, account, debit_minor, credit_minor)
SELECT posted.id, 1, 'INVENTORY', fixture.amount_minor, 0 FROM posted JOIN recovery_fixture fixture USING (company_id)
UNION ALL
SELECT posted.id, 2, 'RECEIPT_CLEARING', 0, fixture.amount_minor FROM posted JOIN recovery_fixture fixture USING (company_id);

INSERT INTO erp_accounting_period (company_id, period, status)
VALUES ('recovery-demo', DATE '2027-01-01', 'OPEN');
INSERT INTO erp_chart_account (company_id, code, name, type, postable)
VALUES ('recovery-demo', 'RECOVERY-EQUITY', 'Patrimônio sintético', 'EQUITY', true);
INSERT INTO erp_result_closing_proposal (id, company_id, branch_id, period, equity_account, snapshot, created_by, created_at, reason)
VALUES ('5d0943b5-dc1c-4df9-9a39-8c3b579856a7', 'recovery-demo', 'recovery-sp', DATE '2027-01-01', 'RECOVERY-EQUITY',
    '{"period":"2027-01","equityAccount":"RECOVERY-EQUITY","currencies":[{"currency":"BRL","resultMinor":"7500","lines":[{"account":"SALES","type":"REVENUE","closingMinor":"-7500","debitMinor":"7500","creditMinor":"0"}],"counterpart":{"account":"RECOVERY-EQUITY","debitMinor":"0","creditMinor":"7500"}}],"unclassifiedAccounts":[]}'::jsonb,
    'recovery-controller', TIMESTAMPTZ '2027-01-28 11:00:00+00', 'Preparar encerramento sintético');
UPDATE erp_result_closing_proposal
SET status = 'APPROVED', reviewed_by = 'recovery-manager', reviewed_at = TIMESTAMPTZ '2027-01-28 12:00:00+00',
    review_reason = 'Aprovar evidência sintética'
WHERE id = '5d0943b5-dc1c-4df9-9a39-8c3b579856a7';
'@

$snapshotSql = @'
SELECT jsonb_build_object(
  'purchases', (SELECT jsonb_agg(to_jsonb(p) ORDER BY id) FROM erp_purchase p),
  'audit', (SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM erp_purchase_action a),
  'requests', (SELECT jsonb_agg(to_jsonb(r) ORDER BY company_id, branch_id, actor_id, request_key) FROM erp_action_request r),
  'stock', (SELECT jsonb_agg(to_jsonb(s) ORDER BY company_id, branch_id, sku) FROM erp_stock_position s),
  'stockMovements', (SELECT jsonb_agg(to_jsonb(s) ORDER BY id) FROM erp_stock_movement s),
  'periods', (SELECT jsonb_agg(to_jsonb(p) ORDER BY company_id, period) FROM erp_accounting_period p WHERE period = DATE '2026-12-01'),
  'closingPeriods', (SELECT jsonb_agg(to_jsonb(p) ORDER BY company_id, period) FROM erp_accounting_period p WHERE period = DATE '2027-01-01'),
  'closingProposals', (SELECT jsonb_agg(to_jsonb(p) ORDER BY company_id, branch_id, id) FROM erp_result_closing_proposal p),
  'ledger', (SELECT jsonb_agg(to_jsonb(e) ORDER BY id) FROM erp_ledger_entry e),
  'ledgerLines', (SELECT jsonb_agg(to_jsonb(l) ORDER BY entry_id, line_number) FROM erp_ledger_line l),
  'unbalancedEntries', (SELECT count(*) FROM (
      SELECT entry_id FROM erp_ledger_line GROUP BY entry_id HAVING sum(debit_minor) <> sum(credit_minor)
  ) unbalanced)
);
'@

$verifyClosingImmutability = @'
DO $$
BEGIN
  BEGIN
    UPDATE erp_result_closing_proposal SET snapshot = '{}'::jsonb WHERE id = '5d0943b5-dc1c-4df9-9a39-8c3b579856a7';
    RAISE EXCEPTION 'A proposta aprovada restaurada aceitou modificação';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;
  BEGIN
    DELETE FROM erp_result_closing_proposal WHERE id = '5d0943b5-dc1c-4df9-9a39-8c3b579856a7';
    RAISE EXCEPTION 'A proposta aprovada restaurada aceitou exclusão';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;
END;
$$;
'@

try {
    $containerId = Invoke-Docker -Arguments @('run', '--detach', '--rm', '--pull', 'never', '--network', 'none', '--name', $container,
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
    $archiveBytes = [long](Invoke-Docker -Arguments @('exec', $containerId, 'stat', '-c', '%s', $dumpFile))
    if ($archiveBytes -le 0) { throw 'O arquivo do backup lógico está vazio.' }
    $restoreDuration = Measure-Command {
        Invoke-Docker -Arguments @('exec', $containerId, 'pg_restore', '-U', $owner, '--single-transaction',
            '--exit-on-error', '--no-owner', '--no-privileges', '-d', $target, $dumpFile) | Out-Null
    }
    $after = (Invoke-Database $target $snapshotSql) -join "`n"
    if ([string]::IsNullOrWhiteSpace($before) -or $before -cne $after) { throw 'O conteúdo restaurado diverge da origem.' }
    $state = $after | ConvertFrom-Json
    if ($state.purchases.Count -ne 2 -or $state.audit.Count -ne 2 -or $state.requests.Count -ne 2 -or
        $state.stock.Count -ne 2 -or $state.stockMovements.Count -ne 2 -or $state.periods.Count -ne 2 -or
        $state.ledger.Count -ne 2 -or $state.ledgerLines.Count -ne 4 -or $state.unbalancedEntries -ne 0) {
        throw 'O conteúdo restaurado não satisfaz o cenário do ensaio.'
    }
    $proposal = $state.closingProposals[0]
    $proposalPeriod = $state.closingPeriods[0]
    if ($state.closingProposals.Count -ne 1 -or $state.closingPeriods.Count -ne 1 -or
        $proposal.company_id -cne 'recovery-demo' -or $proposal.branch_id -cne 'recovery-sp' -or
        $proposal.status -cne 'APPROVED' -or $proposal.created_by -cne 'recovery-controller' -or
        $proposal.reviewed_by -cne 'recovery-manager' -or $proposal.review_reason -cne 'Aprovar evidência sintética' -or
        $proposal.snapshot.currencies[0].resultMinor -cne '7500' -or $proposal.snapshot.equityAccount -cne $proposal.equity_account -or
        $proposalPeriod.company_id -cne $proposal.company_id -or $proposalPeriod.period -cne $proposal.period -or
        $proposalPeriod.status -cne 'OPEN') {
        throw 'A proposta de encerramento aprovada diverge no banco restaurado.'
    }
    Invoke-Database $target $verifyClosingImmutability | Out-Null
    $expectedBranches = @(
        @{ companyId = 'recovery-demo'; purchaseId = '45032bb7-51c2-4a05-be25-adc796ceb96a'; units = 5; reserved = 2; amountMinor = 5000 }
        @{ companyId = 'recovery-peer'; purchaseId = 'd563b664-0018-4803-be92-3bf46ba81453'; units = 9; reserved = 1; amountMinor = 9000 }
    )
    $branches = @(
        foreach ($expected in $expectedBranches) {
            $companyId = $expected.companyId
            $purchaseId = $expected.purchaseId
            $purchase = @($state.purchases | Where-Object company_id -CEQ $companyId)
            $audit = @($state.audit | Where-Object purchase_id -CEQ $purchaseId)
            $request = @($state.requests | Where-Object company_id -CEQ $companyId)
            $stock = @($state.stock | Where-Object company_id -CEQ $companyId)
            $movement = @($state.stockMovements | Where-Object company_id -CEQ $companyId)
            $period = @($state.periods | Where-Object company_id -CEQ $companyId)
            $ledger = @($state.ledger | Where-Object company_id -CEQ $companyId)
            $lines = @($state.ledgerLines | Where-Object entry_id -EQ $ledger[0].id)
            if ($purchase.Count -ne 1 -or $audit.Count -ne 1 -or $request.Count -ne 1 -or
                $stock.Count -ne 1 -or $movement.Count -ne 1 -or $period.Count -ne 1 -or
                $ledger.Count -ne 1 -or $lines.Count -ne 2 -or
                @($purchase[0], $request[0], $stock[0], $movement[0], $ledger[0]).branch_id -cne 'recovery-sp' -or
                $purchase[0].id -cne $purchaseId -or $purchase[0].snapshot.receipts[0].id -cne 'R-1' -or
                $purchase[0].snapshot.receipts[0].items[0].quantity -ne $expected.units -or
                $audit[0].request_key -cne 'receive-key-1' -or $request[0].request_key -cne 'receive-key-1' -or
                $request[0].result.receiptId -cne 'R-1' -or $request[0].result.quantity -ne $expected.units -or
                $stock[0].sku -cne 'SKU-REC' -or $stock[0].on_hand -ne $expected.units -or $stock[0].reserved -ne $expected.reserved -or
                $movement[0].source_id -cne $purchaseId -or $movement[0].sku -cne 'SKU-REC' -or
                $movement[0].on_hand_delta -ne $expected.units -or $period[0].status -cne 'CLOSED' -or
                $ledger[0].document_id -cne $purchaseId -or $ledger[0].source_entry_id -cne 'J-1' -or
                $ledger[0].source_reference -cne 'R-1' -or $ledger[0].currency -cne 'BRL' -or
                $lines[0].account -cne 'INVENTORY' -or $lines[0].debit_minor -ne $expected.amountMinor -or $lines[0].credit_minor -ne 0 -or
                $lines[1].account -cne 'RECEIPT_CLEARING' -or $lines[1].debit_minor -ne 0 -or $lines[1].credit_minor -ne $expected.amountMinor) {
                throw "O conteúdo restaurado diverge no escopo sintético $companyId."
            }
            [ordered]@{
                companyId = $companyId
                branchId = $purchase[0].branch_id
                purchaseCount = $purchase.Count
                purchaseAuditCount = $audit.Count
                idempotencyRecordCount = $request.Count
                unitsOnHand = $stock[0].on_hand
                unitsReserved = $stock[0].reserved
                stockMovementCount = $movement.Count
                accountingPeriodStatus = $period[0].status
                ledgerEntryCount = $ledger.Count
                ledgerLineCount = $lines.Count
                accountBalancesMinor = [ordered]@{
                    INVENTORY = [string]$lines[0].debit_minor
                    RECEIPT_CLEARING = [string](-$lines[1].credit_minor)
                }
            }
        }
    )
    $nextAuditId = Invoke-Database $target "SELECT nextval(pg_get_serial_sequence('erp_purchase_action', 'id'));"
    if ($nextAuditId -ne '3') { throw 'A sequência da auditoria não foi recuperada no valor esperado.' }
} finally {
    if ($containerId -match '^[a-f0-9]{64}$') {
        Invoke-Docker -Arguments @('stop', $containerId) | Out-Null
    }
}
$stopwatch.Stop()

$dumpMs = [math]::Round($dumpDuration.TotalMilliseconds, 1)
$restoreMs = [math]::Round($restoreDuration.TotalMilliseconds, 1)
$limits = [ordered]@{}
if ($PSBoundParameters.ContainsKey('MaxDumpMs')) { $limits.dumpMs = $MaxDumpMs }
if ($PSBoundParameters.ContainsKey('MaxRestoreMs')) { $limits.restoreMs = $MaxRestoreMs }
$measurements = @{ dumpMs = $dumpMs; restoreMs = $restoreMs }
$violations = @(
    foreach ($metric in $limits.Keys) {
        if ($measurements[$metric] -gt $limits[$metric]) {
            [ordered]@{ metric = $metric; observedMs = $measurements[$metric]; limitMs = $limits[$metric] }
        }
    }
)
$primary = $branches[0]
if ($ReportPath) {
    $report = [ordered]@{
        schemaVersion = 1
        outcome = 'verified'
        startedAtUtc = $startedAt.ToString('o')
        durationMs = $stopwatch.ElapsedMilliseconds
        migrationCount = $migrationFiles.Count
        dumpMs = $dumpMs
        restoreMs = $restoreMs
        archiveBytes = $archiveBytes
        restored = [ordered]@{
            purchaseCount = $primary.purchaseCount
            purchaseAuditCount = $primary.purchaseAuditCount
            idempotencyRecordCount = $primary.idempotencyRecordCount
            nextPurchaseAuditId = [int]$nextAuditId
            unitsOnHand = $primary.unitsOnHand
            unitsReserved = $primary.unitsReserved
            stockMovementCount = $primary.stockMovementCount
            accountingPeriodStatus = $primary.accountingPeriodStatus
            ledgerEntryCount = $primary.ledgerEntryCount
            ledgerLineCount = $primary.ledgerLineCount
            unbalancedEntryCount = $state.unbalancedEntries
            branches = $branches
            resultClosingProposal = [ordered]@{
                id = $proposal.id
                companyId = $proposal.company_id
                branchId = $proposal.branch_id
                period = $proposal.period
                status = $proposal.status
                snapshot = $proposal.snapshot
                createdBy = $proposal.created_by
                createdAt = $proposal.created_at
                reason = $proposal.reason
                reviewedBy = $proposal.reviewed_by
                reviewedAt = $proposal.reviewed_at
                reviewReason = $proposal.review_reason
                immutabilityVerified = $true
            }
        }
    }
    if ($limits.Count) {
        $report.acceptance = [ordered]@{ limits = $limits; passed = $violations.Count -eq 0; violations = $violations }
    }
    $pendingPath = Join-Path $reportDirectory ('.erp-recovery-' + [guid]::NewGuid().ToString('N') + '.tmp')
    $pendingStream = [IO.File]::Open($pendingPath, [IO.FileMode]::CreateNew)
    try {
        try {
            $reportBytes = [Text.Encoding]::UTF8.GetBytes(($report | ConvertTo-Json -Depth 12) + [Environment]::NewLine)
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
    Estado = if ($violations.Count) { 'Recuperado com limite de tempo excedido' } else { 'Recuperado e conferido' }
    Compras = $primary.purchaseCount
    AcoesAuditadas = $primary.purchaseAuditCount
    RegistrosIdempotencia = $primary.idempotencyRecordCount
    Estoque = $primary.unitsOnHand
    Reservado = $primary.unitsReserved
    Periodo = $primary.accountingPeriodStatus
    Lancamentos = $primary.ledgerEntryCount
    DumpMs = $dumpMs
    RestoreMs = $restoreMs
    ArchiveBytes = $archiveBytes
}
if ($violations.Count) {
    $failedMetrics = $violations | ForEach-Object { "$($_.metric) $($_.observedMs) ms (limite $($_.limitMs) ms)" }
    throw "O ensaio excedeu os limites de tempo: $($failedMetrics -join ', ')."
}
