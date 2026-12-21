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
        throw 'O diretório do relatório PITR deve existir.'
    }
    if (Test-Path -LiteralPath $reportFullPath) {
        throw 'O caminho do relatório PITR já existe.'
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
$schema = ($migrationFiles | ForEach-Object { Get-Content -LiteralPath $_.FullName -Raw }) -join "`n"

$rehearsal = @'
set -eu
source=/tmp/pitr-source
restored=/tmp/pitr-restored
archive=/tmp/pitr-wal
mkdir -m 700 "$archive"

trap 'result=$?; if [ "$result" -ne 0 ]; then
    for file in /tmp/pitr-init.log /tmp/pitr-source.log /tmp/pitr-restored.log; do
        if [ -f "$file" ]; then tail -n 30 "$file" >&2; fi
    done
fi' EXIT

query() {
    port=$1
    shift
    psql -X -qAt -v ON_ERROR_STOP=1 -h /tmp -p "$port" -U postgres -d postgres "$@"
}

initdb --no-locale --auth=trust -D "$source" >/tmp/pitr-init.log 2>&1
cat >> "$source/postgresql.conf" <<'CONFIG'
listen_addresses = ''
unix_socket_directories = '/tmp'
port = 5443
wal_level = replica
archive_mode = on
archive_command = 'if test -f /tmp/pitr-wal/%f; then cmp /tmp/pitr-wal/%f %p; else cp %p /tmp/pitr-wal/%f; fi'
CONFIG
pg_ctl -D "$source" -l /tmp/pitr-source.log -w -t 60 start >/dev/null
query 5443 <<'SCHEMA'
BEGIN;
__ERP_SCHEMA__
COMMIT;
SCHEMA

query 5443 <<'BEFORE_BACKUP'
BEGIN;
INSERT INTO erp_company VALUES ('pitr', 'Empresa sintética');
INSERT INTO erp_branch VALUES ('pitr', 'pitr-sp', 'Filial sintética', 'BR-SP');
INSERT INTO erp_accounting_policy (company_id, time_zone) VALUES ('pitr', 'America/Sao_Paulo');
INSERT INTO erp_accounting_period (company_id, period) VALUES ('pitr', DATE '2026-12-01');
INSERT INTO erp_purchase (id, company_id, branch_id, snapshot)
VALUES ('a65cad3b-9031-4844-8bf7-321b5101b7ed', 'pitr', 'pitr-sp', '{"status":"APPROVED"}');
INSERT INTO erp_stock_position (company_id, branch_id, sku) VALUES ('pitr', 'pitr-sp', 'PITR-001');
INSERT INTO erp_product (company_id, sku, name, unit)
VALUES ('pitr', 'PITR-STEP', 'Produto sintético de fabricação', 'UN');
INSERT INTO erp_bill_of_materials (id, company_id, sku, revision, status, created_by,
    activated_by, activated_at, activation_reason)
VALUES ('3a0aa93c-7f42-4b6c-99b3-f3d7ff9599a2', 'pitr', 'PITR-STEP', 1, 'ACTIVE', 'pitr-planner',
    'pitr-release', TIMESTAMPTZ '2026-12-15 09:00:00-03', 'Estrutura sintética conferida');
INSERT INTO erp_production_order (id, company_id, branch_id, sku, bill_id, bill_revision, quantity, status,
    created_by, released_by, released_at, release_reason, routing_snapshot)
VALUES ('57dd3be5-0ddb-4099-88eb-3539df71bc1a', 'pitr', 'pitr-sp', 'PITR-STEP',
    '3a0aa93c-7f42-4b6c-99b3-f3d7ff9599a2', 1, 1, 'RELEASED', 'pitr-planner', 'pitr-release',
    TIMESTAMPTZ '2026-12-15 09:15:00-03', 'Ordem sintética conferida',
    '{"revision":1,"steps":[{"sequence":1,"description":"Montagem","durationMinutes":30}]}');
COMMIT;
BEFORE_BACKUP

pg_basebackup -h /tmp -p 5443 -U postgres --no-password -D "$restored" --wal-method=stream --checkpoint=fast
query 5443 <<'BEFORE_TARGET'
BEGIN;
UPDATE erp_purchase SET snapshot = '{"status":"RECEIVED"}';
UPDATE erp_stock_position SET on_hand = 5;
INSERT INTO erp_stock_movement (company_id, branch_id, sku, source_type, source_id, on_hand_delta, reserved_delta)
VALUES ('pitr', 'pitr-sp', 'PITR-001', 'purchase', 'a65cad3b-9031-4844-8bf7-321b5101b7ed', 5, 0);
INSERT INTO erp_purchase_action (purchase_id, actor_id, action, request_key)
VALUES ('a65cad3b-9031-4844-8bf7-321b5101b7ed', 'pitr-operator', 'receive', 'before-target');
INSERT INTO erp_action_request VALUES ('pitr', 'pitr-sp', 'pitr-operator', 'before-target', 'synthetic-1', '{"onHand":5}');
WITH posted AS (
    INSERT INTO erp_ledger_entry (company_id, branch_id, period, module, document_id, source_entry_id,
        source_type, source_reference, currency, occurred_at)
    VALUES ('pitr', 'pitr-sp', DATE '2026-12-01', 'purchase', 'a65cad3b-9031-4844-8bf7-321b5101b7ed',
        'J-1', 'receipt', 'R-1', 'BRL', TIMESTAMPTZ '2026-12-15 10:00:00-03') RETURNING id
)
INSERT INTO erp_ledger_line (entry_id, line_number, account, debit_minor, credit_minor)
SELECT id, 1, 'INVENTORY', 5000, 0 FROM posted
UNION ALL SELECT id, 2, 'RECEIPT_CLEARING', 0, 5000 FROM posted;
UPDATE erp_accounting_period SET status = 'CLOSED' WHERE company_id = 'pitr' AND period = DATE '2026-12-01';
INSERT INTO erp_accounting_period_action (company_id, period, action, actor_id, reason)
VALUES ('pitr', DATE '2026-12-01', 'close', 'pitr-accountant', 'Fechamento sintético');
INSERT INTO erp_production_route_step_event (order_id, step_sequence, action, actor_id, reason, occurred_at)
VALUES ('57dd3be5-0ddb-4099-88eb-3539df71bc1a', 1, 'start', 'pitr-production',
    'Início sintético', TIMESTAMPTZ '2026-12-15 10:00:00-03');
COMMIT;
BEFORE_TARGET
target_lsn=$(query 5443 -c "SELECT pg_create_restore_point('erp_pitr_target');")

query 5443 <<'AFTER_TARGET'
BEGIN;
UPDATE erp_accounting_period SET status = 'OPEN' WHERE company_id = 'pitr' AND period = DATE '2026-12-01';
INSERT INTO erp_accounting_period_action (company_id, period, action, actor_id, reason)
VALUES ('pitr', DATE '2026-12-01', 'reopen', 'pitr-accountant', 'Reabertura para estorno sintético');
UPDATE erp_purchase SET snapshot = '{"status":"REVERSED"}';
UPDATE erp_stock_position SET on_hand = 0;
INSERT INTO erp_stock_movement (company_id, branch_id, sku, source_type, source_id, on_hand_delta, reserved_delta)
VALUES ('pitr', 'pitr-sp', 'PITR-001', 'purchase', 'a65cad3b-9031-4844-8bf7-321b5101b7ed', -5, 0);
INSERT INTO erp_purchase_action (purchase_id, actor_id, action, request_key)
VALUES ('a65cad3b-9031-4844-8bf7-321b5101b7ed', 'pitr-operator', 'reverse', 'after-target');
INSERT INTO erp_action_request VALUES ('pitr', 'pitr-sp', 'pitr-operator', 'after-target', 'synthetic-2', '{"onHand":0}');
WITH posted AS (
    INSERT INTO erp_ledger_entry (company_id, branch_id, period, module, document_id, source_entry_id,
        source_type, source_reference, reversal_of, currency, occurred_at)
    SELECT company_id, branch_id, period, module, document_id, 'J-2', source_type, source_reference,
        source_entry_id, currency, TIMESTAMPTZ '2026-12-15 11:00:00-03'
    FROM erp_ledger_entry WHERE source_entry_id = 'J-1'
    RETURNING id, reversal_of
)
INSERT INTO erp_ledger_line (entry_id, line_number, account, debit_minor, credit_minor)
SELECT posted.id, line.line_number, line.account, line.credit_minor, line.debit_minor
FROM posted
JOIN erp_ledger_entry original ON original.source_entry_id = posted.reversal_of
JOIN erp_ledger_line line ON line.entry_id = original.id;
INSERT INTO erp_production_route_step_event (order_id, step_sequence, action, actor_id, reason, occurred_at)
VALUES ('57dd3be5-0ddb-4099-88eb-3539df71bc1a', 1, 'finish', 'pitr-production',
    'Encerramento sintético', TIMESTAMPTZ '2026-12-15 10:30:00-03');
COMMIT;
AFTER_TARGET
archived_wal=$(query 5443 -c 'SELECT pg_walfile_name(pg_current_wal_insert_lsn());')
query 5443 -c 'SELECT pg_switch_wal();' >/dev/null
attempt=0
until [ -s "$archive/$archived_wal" ]; do
    if [ "$attempt" -ge 45 ]; then
        printf 'O WAL posterior ao alvo não chegou ao arquivo.\n' >&2
        exit 1
    fi
    attempt=$((attempt + 1))
    sleep 1
done

cat >> "$restored/postgresql.conf" <<'RECOVERY'
port = 5444
archive_mode = off
hot_standby = off
restore_command = 'test -f /tmp/pitr-wal/%f && cp /tmp/pitr-wal/%f %p'
recovery_target_name = 'erp_pitr_target'
recovery_target_action = promote
RECOVERY
touch "$restored/recovery.signal"
pg_ctl -D "$restored" -l /tmp/pitr-restored.log -w -t 60 start >/dev/null
attempt=0
until [ "$(query 5444 -c 'SELECT NOT pg_is_in_recovery();' 2>/dev/null)" = t ]; do
    if [ "$attempt" -ge 30 ]; then
        printf 'A instância restaurada não concluiu a promoção.\n' >&2
        exit 1
    fi
    attempt=$((attempt + 1))
    sleep 1
done

state_sql="SELECT (SELECT snapshot->>'status' FROM erp_purchase) || '|' ||
    (SELECT on_hand FROM erp_stock_position) || '|' ||
    (SELECT count(*) FROM erp_stock_movement) || '|' ||
    (SELECT sum(on_hand_delta) FROM erp_stock_movement) || '|' ||
    (SELECT string_agg(request_key, ',' ORDER BY id) FROM erp_purchase_action) || '|' ||
    (SELECT string_agg(request_key, ',' ORDER BY request_key) FROM erp_action_request)"
source_state=$(query 5443 -c "$state_sql")
restored_state=$(query 5444 -c "$state_sql")

accounting_state() {
    query "$1" <<'ACCOUNTING'
SELECT period || '|' || status FROM erp_accounting_period ORDER BY period;
SELECT string_agg(action, ',' ORDER BY id) FROM erp_accounting_period_action;
SELECT entry.source_entry_id || '|' || entry.source_type || '|' || entry.source_reference || '|' ||
    coalesce(entry.reversal_of, '-') || '|' || entry.currency || '|' || count(line.entry_id) || '|' ||
    coalesce(sum(line.debit_minor), 0) || '|' || coalesce(sum(line.credit_minor), 0)
FROM erp_ledger_entry entry
JOIN erp_purchase purchase ON purchase.id = entry.document_id AND purchase.company_id = entry.company_id
    AND purchase.branch_id = entry.branch_id
LEFT JOIN erp_ledger_line line ON line.entry_id = entry.id
WHERE entry.module = 'purchase' AND entry.period = DATE '2026-12-01'
GROUP BY entry.id
ORDER BY entry.id;
SELECT account || '|' || sum(debit_minor - credit_minor)
FROM erp_ledger_line GROUP BY account ORDER BY account;
ACCOUNTING
}
source_accounting=$(accounting_state 5443)
restored_accounting=$(accounting_state 5444)

production_state() {
    query "$1" <<'PRODUCTION'
SELECT production.sku || '|' || production.status || '|' || event.step_sequence || '|' || event.action || '|' || event.actor_id || '|' ||
    event.reason || '|' || to_char(event.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
FROM erp_production_route_step_event event JOIN erp_production_order production ON production.id = event.order_id
WHERE production.company_id = 'pitr' AND production.branch_id = 'pitr-sp'
ORDER BY event.occurred_at, event.action;
PRODUCTION
}
source_production=$(production_state 5443)
restored_production=$(production_state 5444)

printf 'Origem (compra|estoque|movimentos|saldo dos movimentos|auditoria|idempotência): %s\n' "$source_state"
printf 'Recuperado (compra|estoque|movimentos|saldo dos movimentos|auditoria|idempotência): %s\n' "$restored_state"
printf 'Contabilidade na origem (competência, trilha, lançamentos e saldos em centavos)\n%s\n' "$source_accounting"
printf 'Contabilidade recuperada (competência, trilha, lançamentos e saldos em centavos)\n%s\n' "$restored_accounting"
printf 'Etapa de produção na origem\n%s\n' "$source_production"
printf 'Etapa de produção recuperada\n%s\n' "$restored_production"

if [ "$source_state" != 'REVERSED|0|2|0|before-target,after-target|after-target,before-target' ] ||
   [ "$restored_state" != 'RECEIVED|5|1|5|before-target|before-target' ] ||
   [ "$source_accounting" != '2026-12-01|OPEN
close,reopen
J-1|receipt|R-1|-|BRL|2|5000|5000
J-2|receipt|R-1|J-1|BRL|2|5000|5000
INVENTORY|0
RECEIPT_CLEARING|0' ] ||
   [ "$restored_accounting" != '2026-12-01|CLOSED
close
J-1|receipt|R-1|-|BRL|2|5000|5000
INVENTORY|5000
RECEIPT_CLEARING|-5000' ] ||
   [ "$source_production" != 'PITR-STEP|RELEASED|1|start|pitr-production|Início sintético|2026-12-15T13:00:00Z
PITR-STEP|RELEASED|1|finish|pitr-production|Encerramento sintético|2026-12-15T13:30:00Z' ] ||
   [ "$restored_production" != 'PITR-STEP|RELEASED|1|start|pitr-production|Início sintético|2026-12-15T13:00:00Z' ]; then
    printf 'O estado do ERP diverge do resultado esperado da recuperação.\n' >&2
    exit 1
fi

printf 'Estado: recuperado e conferido no alvo erp_pitr_target\n'
printf 'Migrações SQL aplicadas: __ERP_MIGRATION_COUNT__\n'
printf 'LSN do alvo: %s\nSegmento arquivado após o alvo: %s\n' "$target_lsn" "$archived_wal"

state_json() {
    query "$1" <<'EVIDENCE'
SELECT json_build_object(
  'purchaseStatus', (SELECT snapshot->>'status' FROM erp_purchase),
  'unitsOnHand', (SELECT on_hand FROM erp_stock_position),
  'stockMovementCount', (SELECT count(*) FROM erp_stock_movement),
  'stockMovementBalance', (SELECT sum(on_hand_delta) FROM erp_stock_movement),
  'accountingPeriod', (SELECT period FROM erp_accounting_period),
  'accountingPeriodStatus', (SELECT status FROM erp_accounting_period),
  'ledgerEntryCount', (SELECT count(*) FROM erp_ledger_entry),
  'productionStepEvents', (
    SELECT json_agg(json_build_object('orderId', event.order_id, 'sku', production.sku, 'orderStatus', production.status,
      'stepSequence', event.step_sequence, 'action', event.action, 'actorId', event.actor_id, 'reason', event.reason,
      'occurredAt', event.occurred_at) ORDER BY event.occurred_at, event.action)
    FROM erp_production_route_step_event event JOIN erp_production_order production ON production.id = event.order_id
    WHERE production.company_id = 'pitr' AND production.branch_id = 'pitr-sp'
  ),
  'accountBalancesMinor', (
    SELECT json_agg(json_build_object('account', account, 'currency', currency, 'amountMinor', balance::text)
      ORDER BY account, currency)
    FROM (
      SELECT line.account, entry.currency, sum(line.debit_minor - line.credit_minor) AS balance
      FROM erp_ledger_line line JOIN erp_ledger_entry entry ON entry.id = line.entry_id
      GROUP BY line.account, entry.currency
    ) balances
  )
);
EVIDENCE
}

if [ "${ERP_PITR_REPORT:-0}" = 1 ]; then
    source_json=$(state_json 5443)
    restored_json=$(state_json 5444)
    printf 'ERP_PITR_REPORT {"target":{"name":"erp_pitr_target","lsn":"%s","archivedWalAfterTarget":"%s"},"source":%s,"restored":%s}\n' \
        "$target_lsn" "$archived_wal" "$source_json" "$restored_json"
fi
'@

$rehearsal = $rehearsal.Replace('__ERP_SCHEMA__', $schema)
# O PowerShell no Windows acrescenta CRLF ao enviar a última linha ao Docker.
$rehearsal = $rehearsal.Replace('__ERP_MIGRATION_COUNT__', [string]$migrationFiles.Count).Replace("`r`n", "`n") + "`n# EOF"
$dockerArgs = @('run', '--rm', '--interactive', '--pull', 'never', '--network', 'none', '--user', 'postgres', '--entrypoint', 'sh')
if ($ReportPath) { $dockerArgs += @('--env', 'ERP_PITR_REPORT=1') }
$dockerArgs += @('postgres:17-alpine', '-s')
$prefix = 'ERP_PITR_REPORT '
$evidence = $null
$rehearsal | & docker @dockerArgs | ForEach-Object {
    if ($ReportPath -and $_.StartsWith($prefix)) {
        $evidence = $_.Substring($prefix.Length)
    } else {
        $_
    }
}
if ($LASTEXITCODE -ne 0) { throw "O ensaio PITR retornou código $LASTEXITCODE." }
$stopwatch.Stop()

if ($ReportPath) {
    if (-not $evidence) { throw 'O ensaio PITR não retornou a evidência estruturada.' }
    $verified = $evidence | ConvertFrom-Json
    $report = [ordered]@{
        schemaVersion = 1
        outcome = 'verified'
        startedAtUtc = $startedAt.ToString('o')
        durationMs = $stopwatch.ElapsedMilliseconds
        migrationCount = $migrationFiles.Count
        target = $verified.target
        source = $verified.source
        restored = $verified.restored
    }
    $pendingPath = Join-Path $reportDirectory ('.erp-pitr-' + [guid]::NewGuid().ToString('N') + '.tmp')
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
