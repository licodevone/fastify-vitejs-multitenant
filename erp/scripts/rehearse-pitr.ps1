[CmdletBinding()]
param(
    [ValidateNotNullOrEmpty()]
    [string] $ReportPath,
    [ValidateRange(0, 100000)]
    [int] $SyntheticProductCount = 1000,
    [ValidateRange(1, 86400000)]
    [int] $MaxRestoreMilliseconds,
    [ValidatePattern('^[A-Za-z0-9][A-Za-z0-9_.-]{1,127}$')]
    [string] $ArtifactVolume,
    [ValidatePattern('\Aerp-pitr-[0-9a-f]{32}\z')]
    [string] $ReplayRunId
)

$ErrorActionPreference = 'Stop'
$replay = $PSBoundParameters.ContainsKey('ReplayRunId')
if ($replay -and -not $ArtifactVolume) { throw 'Informe o volume retido em -ArtifactVolume com -ReplayRunId.' }
if ($replay -and $PSBoundParameters.ContainsKey('SyntheticProductCount')) {
    throw 'Na reexecução, o volume sintético é obtido dos artefatos retidos.'
}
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
$schema = ''
$migrationCount = 0
if (-not $replay) {
    $erpRoot = Split-Path -Parent $PSScriptRoot
    $migrationFiles = Get-ChildItem -LiteralPath (Join-Path $erpRoot 'src') -Recurse -File -Filter '*.sql' |
        Where-Object Name -Match '^\d{3}-.*\.sql$' | Sort-Object Name
    if (-not $migrationFiles -or $migrationFiles[0].Name -ne '001-initial.sql') {
        throw 'As migrações esperadas do ERP não foram encontradas.'
    }
    $schema = ($migrationFiles | ForEach-Object { Get-Content -LiteralPath $_.FullName -Raw }) -join "`n"
    $migrationCount = $migrationFiles.Count
}

$rehearsal = @'
set -eu
source=/tmp/pitr-source
restored=/tmp/pitr-restored
artifact=/var/lib/postgresql/data/$ERP_PITR_RUN_ID
archive=$artifact/wal
backup=$artifact/backup
fixture_size=$ERP_PITR_SYNTHETIC_PRODUCT_COUNT
migration_count=__ERP_MIGRATION_COUNT__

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

prepare_source() {
mkdir -m 700 "$artifact"
mkdir -m 700 "$archive"
initdb --no-locale --auth=trust -D "$source" >/tmp/pitr-init.log 2>&1
cat >> "$source/postgresql.conf" <<CONFIG
listen_addresses = ''
unix_socket_directories = '/tmp'
port = 5443
wal_level = replica
archive_mode = on
archive_command = 'if test -f "$archive/%f"; then cmp "$archive/%f" "%p"; else cp "%p" "$archive/%f.tmp" && mv "$archive/%f.tmp" "$archive/%f"; fi'
CONFIG
pg_ctl -D "$source" -l /tmp/pitr-source.log -w -t 60 start >/dev/null
query 5443 <<'SCHEMA'
BEGIN;
__ERP_SCHEMA__
COMMIT;
SCHEMA

query 5443 -v fixture_size="$fixture_size" <<'BEFORE_BACKUP'
BEGIN;
INSERT INTO erp_company VALUES ('pitr', 'Empresa sintética');
INSERT INTO erp_branch VALUES ('pitr', 'pitr-sp', 'Filial sintética', 'BR-SP');
INSERT INTO erp_accounting_policy (company_id, time_zone) VALUES ('pitr', 'America/Sao_Paulo');
INSERT INTO erp_accounting_period (company_id, period) VALUES ('pitr', DATE '2026-12-01');
INSERT INTO erp_purchase (id, company_id, branch_id, snapshot)
VALUES ('a65cad3b-9031-4844-8bf7-321b5101b7ed', 'pitr', 'pitr-sp', '{"status":"APPROVED"}');
INSERT INTO erp_stock_position (company_id, branch_id, sku) VALUES ('pitr', 'pitr-sp', 'PITR-001');
INSERT INTO erp_product (company_id, sku, name, unit)
VALUES ('pitr', 'PITR-STEP', 'Produto sintético de fabricação', 'UN'),
    ('pitr', 'PITR-OUT', 'Produto sintético para estorno', 'UN'),
    ('pitr', 'PITR-INPUT', 'Insumo sintético para estorno', 'UN');
INSERT INTO erp_stock_position (company_id, branch_id, sku, on_hand)
VALUES ('pitr', 'pitr-sp', 'PITR-OUT', 0), ('pitr', 'pitr-sp', 'PITR-INPUT', 7);
INSERT INTO erp_bill_of_materials (id, company_id, sku, revision, status, created_by,
    activated_by, activated_at, activation_reason)
VALUES ('3a0aa93c-7f42-4b6c-99b3-f3d7ff9599a2', 'pitr', 'PITR-STEP', 1, 'ACTIVE', 'pitr-planner',
    'pitr-release', TIMESTAMPTZ '2026-12-15 09:00:00-03', 'Estrutura sintética conferida'),
    ('3a0aa93c-7f42-4b6c-99b3-f3d7ff9599a3', 'pitr', 'PITR-OUT', 1, 'ACTIVE', 'pitr-planner',
     'pitr-release', TIMESTAMPTZ '2026-12-15 09:00:00-03', 'Estrutura sintética conferida');
INSERT INTO erp_bill_of_materials_component (company_id, bill_id, sku, quantity)
VALUES ('pitr', '3a0aa93c-7f42-4b6c-99b3-f3d7ff9599a3', 'PITR-INPUT', 3);
INSERT INTO erp_production_order (id, company_id, branch_id, sku, bill_id, bill_revision, quantity, status,
    created_by, released_by, released_at, release_reason, routing_snapshot)
VALUES ('57dd3be5-0ddb-4099-88eb-3539df71bc1a', 'pitr', 'pitr-sp', 'PITR-STEP',
    '3a0aa93c-7f42-4b6c-99b3-f3d7ff9599a2', 1, 1, 'RELEASED', 'pitr-planner', 'pitr-release',
    TIMESTAMPTZ '2026-12-15 09:15:00-03', 'Ordem sintética conferida',
    '{"revision":1,"steps":[{"sequence":1,"description":"Montagem","durationMinutes":30}]}');
INSERT INTO erp_production_order (id, company_id, branch_id, sku, bill_id, bill_revision, quantity, status,
    created_by, released_by, released_at, release_reason)
VALUES ('57dd3be5-0ddb-4099-88eb-3539df71bc1b', 'pitr', 'pitr-sp', 'PITR-OUT',
    '3a0aa93c-7f42-4b6c-99b3-f3d7ff9599a3', 1, 2, 'RELEASED', 'pitr-planner', 'pitr-release',
    TIMESTAMPTZ '2026-12-15 09:15:00-03', 'Ordem sintética para estorno');
INSERT INTO erp_production_order_component (company_id, order_id, sku, quantity)
VALUES ('pitr', '57dd3be5-0ddb-4099-88eb-3539df71bc1b', 'PITR-INPUT', 3);
INSERT INTO erp_company VALUES ('pitr-scale', 'Empresa sintética de volume');
INSERT INTO erp_branch VALUES ('pitr-scale', 'pitr-scale-sp', 'Filial sintética de volume', 'BR-SP');
INSERT INTO erp_product (company_id, sku, name, unit)
SELECT 'pitr-scale', 'PITR-SCALE-' || product, 'Produto sintético ' || product, 'UN'
FROM generate_series(1, :fixture_size) AS products(product);
INSERT INTO erp_stock_position (company_id, branch_id, sku, on_hand)
SELECT company_id, 'pitr-scale-sp', sku, 1 FROM erp_product WHERE company_id = 'pitr-scale';
INSERT INTO erp_stock_movement (company_id, branch_id, sku, source_type, source_id, on_hand_delta, reserved_delta)
SELECT company_id, branch_id, sku, 'pitr_scale_backup', gen_random_uuid(), 1, 0
FROM erp_stock_position WHERE company_id = 'pitr-scale' AND branch_id = 'pitr-scale-sp';
COMMIT;
BEFORE_BACKUP

pg_basebackup -h /tmp -p 5443 -U postgres --no-password -D "$backup" --wal-method=stream --checkpoint=fast
query 5443 <<'BEFORE_TARGET'
BEGIN;
UPDATE erp_purchase SET snapshot = '{"status":"RECEIVED"}';
UPDATE erp_stock_position SET on_hand = 5 WHERE company_id = 'pitr' AND branch_id = 'pitr-sp' AND sku = 'PITR-001';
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
UPDATE erp_production_order SET produced_quantity = 2, status = 'COMPLETED', completed_by = 'pitr-production',
    completed_at = TIMESTAMPTZ '2026-12-15 10:05:00-03', completion_reason = 'Produção sintética concluída'
WHERE id = '57dd3be5-0ddb-4099-88eb-3539df71bc1b';
INSERT INTO erp_production_report (id, company_id, order_id, quantity, reported_by, reported_at, reason,
    kind, lot_code, lot_branch_id, lot_sku)
VALUES ('57dd3be5-0ddb-4099-88eb-3539df71bc1b', 'pitr', '57dd3be5-0ddb-4099-88eb-3539df71bc1b',
    2, 'pitr-production', TIMESTAMPTZ '2026-12-15 10:05:00-03', 'Produção sintética concluída',
    'OUTPUT', 'PITR-LOT', 'pitr-sp', 'PITR-OUT');
UPDATE erp_stock_position SET on_hand = 2 WHERE company_id = 'pitr' AND branch_id = 'pitr-sp' AND sku = 'PITR-OUT';
UPDATE erp_stock_position SET on_hand = 4 WHERE company_id = 'pitr' AND branch_id = 'pitr-sp' AND sku = 'PITR-INPUT';
INSERT INTO erp_stock_movement (company_id, branch_id, sku, source_type, source_id, on_hand_delta, reserved_delta)
VALUES ('pitr', 'pitr-sp', 'PITR-OUT', 'production_order', '57dd3be5-0ddb-4099-88eb-3539df71bc1b', 2, 0),
    ('pitr', 'pitr-sp', 'PITR-INPUT', 'production_order', '57dd3be5-0ddb-4099-88eb-3539df71bc1b', -3, 0);
INSERT INTO erp_production_lot_stock (report_id, company_id, branch_id, sku, quantity)
VALUES ('57dd3be5-0ddb-4099-88eb-3539df71bc1b', 'pitr', 'pitr-sp', 'PITR-OUT', 2);
INSERT INTO erp_production_lot_stock_event (id, report_id, action, quantity, actor_id, reason, occurred_at)
VALUES ('b2e43738-b643-40a0-b24a-23ab691fa31a', '57dd3be5-0ddb-4099-88eb-3539df71bc1b',
    'initialize', 2, 'pitr-stock', 'Contagem sintética inicial', TIMESTAMPTZ '2026-12-15 10:06:00-03');
UPDATE erp_stock_position SET on_hand = on_hand + 2 WHERE company_id = 'pitr-scale' AND branch_id = 'pitr-scale-sp';
INSERT INTO erp_stock_movement (company_id, branch_id, sku, source_type, source_id, on_hand_delta, reserved_delta)
SELECT company_id, branch_id, sku, 'pitr_scale_before_target', gen_random_uuid(), 2, 0
FROM erp_stock_position WHERE company_id = 'pitr-scale' AND branch_id = 'pitr-scale-sp';
COMMIT;
BEFORE_TARGET
target_lsn=$(query 5443 -c "SELECT pg_create_restore_point('erp_pitr_target');")

query 5443 <<'AFTER_TARGET'
BEGIN;
UPDATE erp_accounting_period SET status = 'OPEN' WHERE company_id = 'pitr' AND period = DATE '2026-12-01';
INSERT INTO erp_accounting_period_action (company_id, period, action, actor_id, reason)
VALUES ('pitr', DATE '2026-12-01', 'reopen', 'pitr-accountant', 'Reabertura para estorno sintético');
UPDATE erp_purchase SET snapshot = '{"status":"REVERSED"}';
UPDATE erp_stock_position SET on_hand = 0 WHERE company_id = 'pitr' AND branch_id = 'pitr-sp' AND sku = 'PITR-001';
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
INSERT INTO erp_production_output_reversal (id, report_id, reversed_by, reversed_at, reason)
VALUES ('b2e43738-b643-40a0-b24a-23ab691fa31b', '57dd3be5-0ddb-4099-88eb-3539df71bc1b',
    'pitr-release', TIMESTAMPTZ '2026-12-15 11:05:00-03', 'Estorno sintético da produção');
UPDATE erp_production_lot_stock SET quantity = 0 WHERE report_id = '57dd3be5-0ddb-4099-88eb-3539df71bc1b';
INSERT INTO erp_production_lot_stock_event (id, report_id, action, quantity, actor_id, reason, occurred_at)
VALUES ('b2e43738-b643-40a0-b24a-23ab691fa31b', '57dd3be5-0ddb-4099-88eb-3539df71bc1b',
    'production_output_reversal', 2, 'pitr-release', 'Estorno sintético da produção', TIMESTAMPTZ '2026-12-15 11:05:00-03');
UPDATE erp_stock_position SET on_hand = 0 WHERE company_id = 'pitr' AND branch_id = 'pitr-sp' AND sku = 'PITR-OUT';
UPDATE erp_stock_position SET on_hand = 7 WHERE company_id = 'pitr' AND branch_id = 'pitr-sp' AND sku = 'PITR-INPUT';
INSERT INTO erp_stock_movement (company_id, branch_id, sku, source_type, source_id, on_hand_delta, reserved_delta)
VALUES ('pitr', 'pitr-sp', 'PITR-OUT', 'production_output_reversal', 'b2e43738-b643-40a0-b24a-23ab691fa31b', -2, 0),
    ('pitr', 'pitr-sp', 'PITR-INPUT', 'production_output_reversal', 'b2e43738-b643-40a0-b24a-23ab691fa31b', 3, 0);
UPDATE erp_production_order SET produced_quantity = 0, status = 'RELEASED',
    completed_by = NULL, completed_at = NULL, completion_reason = NULL
WHERE id = '57dd3be5-0ddb-4099-88eb-3539df71bc1b';
UPDATE erp_stock_position SET on_hand = on_hand - 1 WHERE company_id = 'pitr-scale' AND branch_id = 'pitr-scale-sp';
INSERT INTO erp_stock_movement (company_id, branch_id, sku, source_type, source_id, on_hand_delta, reserved_delta)
SELECT company_id, branch_id, sku, 'pitr_scale_after_target', gen_random_uuid(), -1, 0
FROM erp_stock_position WHERE company_id = 'pitr-scale' AND branch_id = 'pitr-scale-sp';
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
printf '%s\n' "$target_lsn" > "$artifact/target-lsn"
printf '%s\n' "$archived_wal" > "$artifact/archived-wal"
}

restore_backup() {
pg_verifybackup "$backup"
cp -a "$backup" "$restored"
cat >> "$restored/postgresql.conf" <<RECOVERY
port = 5444
archive_mode = off
hot_standby = off
restore_command = 'test -f "$archive/%f" && cp "$archive/%f" "%p"'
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
}

state_sql="SELECT (SELECT snapshot->>'status' FROM erp_purchase) || '|' ||
    (SELECT on_hand FROM erp_stock_position WHERE sku = 'PITR-001') || '|' ||
    (SELECT count(*) FROM erp_stock_movement WHERE sku = 'PITR-001') || '|' ||
    (SELECT sum(on_hand_delta) FROM erp_stock_movement WHERE sku = 'PITR-001') || '|' ||
    (SELECT string_agg(request_key, ',' ORDER BY id) FROM erp_purchase_action) || '|' ||
    (SELECT string_agg(request_key, ',' ORDER BY request_key) FROM erp_action_request)"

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

production_state() {
    query "$1" <<'PRODUCTION'
SELECT production.sku || '|' || production.status || '|' || event.step_sequence || '|' || event.action || '|' || event.actor_id || '|' ||
    event.reason || '|' || to_char(event.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
FROM erp_production_route_step_event event JOIN erp_production_order production ON production.id = event.order_id
WHERE production.company_id = 'pitr' AND production.branch_id = 'pitr-sp'
ORDER BY event.occurred_at, event.action;
PRODUCTION
}

production_output_state() {
    query "$1" -v json="$2" <<'OUTPUT_STATE'
WITH output AS (
    SELECT orders.status AS "orderStatus", orders.produced_quantity AS "producedQuantity",
        report.id AS "reportId", report.quantity AS "originalQuantity", report.lot_code AS "lotCode",
        lot.quantity AS "lotQuantity", lot.reserved AS "lotReserved",
        product.on_hand AS "productOnHand", component.on_hand AS "inputOnHand",
        reversal.id AS "reversalId", reversal.reversed_by AS "reversedBy", reversal.reason AS "reversalReason",
        to_char(reversal.reversed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "reversedAt",
        (SELECT json_agg(json_build_object('action', event.action, 'quantity', event.quantity, 'actorId', event.actor_id)
            ORDER BY event.occurred_at, event.id)
         FROM erp_production_lot_stock_event event WHERE event.report_id = report.id) AS "lotEvents",
        (SELECT json_agg(json_build_object('sourceType', movement.source_type, 'sourceId', movement.source_id,
             'sku', movement.sku, 'onHandDelta', movement.on_hand_delta, 'reservedDelta', movement.reserved_delta)
             ORDER BY movement.id)
         FROM erp_stock_movement movement WHERE movement.company_id = orders.company_id AND movement.branch_id = orders.branch_id
           AND movement.source_id IN (report.id, reversal.id)) AS movements
    FROM erp_production_report report
    JOIN erp_production_order orders ON orders.id = report.order_id
    JOIN erp_production_lot_stock lot ON lot.report_id = report.id
    JOIN erp_stock_position product ON product.company_id = orders.company_id AND product.branch_id = orders.branch_id
        AND product.sku = report.lot_sku
    JOIN erp_stock_position component ON component.company_id = orders.company_id AND component.branch_id = orders.branch_id
        AND component.sku = 'PITR-INPUT'
    LEFT JOIN erp_production_output_reversal reversal ON reversal.report_id = report.id
    WHERE orders.company_id = 'pitr' AND orders.branch_id = 'pitr-sp' AND report.lot_code = 'PITR-LOT'
)
SELECT CASE WHEN :'json' = 'true' THEN row_to_json(output)::text ELSE
    concat_ws('|', "orderStatus", "producedQuantity", "reportId", "originalQuantity", "lotCode",
        "lotQuantity", "lotReserved", "productOnHand", "inputOnHand",
        coalesce("reversalId"::text, '-'), coalesce("reversedBy", '-'), coalesce("reversalReason", '-'), coalesce("reversedAt", '-'),
        (SELECT string_agg(concat_ws(':', event->>'action', event->>'quantity', event->>'actorId'), ',' ORDER BY ordinal)
         FROM json_array_elements("lotEvents") WITH ORDINALITY AS events(event, ordinal)),
        (SELECT string_agg(concat_ws(':', movement->>'sourceType', movement->>'sku', movement->>'onHandDelta',
             movement->>'reservedDelta'), ',' ORDER BY ordinal)
         FROM json_array_elements(movements) WITH ORDINALITY AS entries(movement, ordinal)))
    END
FROM output;
OUTPUT_STATE
}

scale_state() {
    query "$1" <<'SCALE_STATE'
WITH movements AS (
    SELECT sku, sum(on_hand_delta) AS balance, count(*) AS total,
        count(*) FILTER (WHERE source_type = 'pitr_scale_backup' AND on_hand_delta = 1) AS backup_count,
        count(*) FILTER (WHERE source_type = 'pitr_scale_before_target' AND on_hand_delta = 2) AS before_count,
        count(*) FILTER (WHERE source_type = 'pitr_scale_after_target' AND on_hand_delta = -1) AS after_count
    FROM erp_stock_movement WHERE company_id = 'pitr-scale' AND branch_id = 'pitr-scale-sp'
    GROUP BY sku
), positions AS (
    SELECT sku, on_hand, reserved FROM erp_stock_position
    WHERE company_id = 'pitr-scale' AND branch_id = 'pitr-scale-sp'
), summary AS (
    SELECT (SELECT count(*) FROM erp_product WHERE company_id = 'pitr-scale') AS "productCount",
        count(positions.sku) AS "positionCount", coalesce(sum(total), 0) AS "movementCount",
        coalesce(sum(backup_count), 0) AS "backupMovements", coalesce(sum(before_count), 0) AS "beforeTargetMovements",
        coalesce(sum(after_count), 0) AS "afterTargetMovements", coalesce(sum(positions.on_hand), 0) AS "unitsOnHand",
        count(*) FILTER (WHERE positions.sku IS NULL OR positions.reserved <> 0
            OR positions.on_hand IS DISTINCT FROM balance OR backup_count IS DISTINCT FROM 1
            OR before_count IS DISTINCT FROM 1 OR after_count NOT IN (0, 1) OR total <> backup_count + before_count + after_count)
            AS "inconsistentPositions"
    FROM positions FULL JOIN movements ON movements.sku = positions.sku
)
SELECT row_to_json(summary) FROM summary;
SCALE_STATE
}

expected_scale_state() {
    expected_movement_count=$1
    expected_after_count=$2
    expected_units=$3
    printf '{"productCount":%s,"positionCount":%s,"movementCount":%s,"backupMovements":%s,"beforeTargetMovements":%s,' \
        "$fixture_size" "$fixture_size" "$expected_movement_count" "$fixture_size" "$fixture_size"
    printf '"afterTargetMovements":%s,"unitsOnHand":%s,"inconsistentPositions":0}' "$expected_after_count" "$expected_units"
}

compare_states() {
printf 'Origem (compra|estoque|movimentos|saldo dos movimentos|auditoria|idempotência): %s\n' "$source_state"
printf 'Recuperado (compra|estoque|movimentos|saldo dos movimentos|auditoria|idempotência): %s\n' "$restored_state"
printf 'Contabilidade na origem (competência, trilha, lançamentos e saldos em centavos)\n%s\n' "$source_accounting"
printf 'Contabilidade recuperada (competência, trilha, lançamentos e saldos em centavos)\n%s\n' "$restored_accounting"
printf 'Etapa de produção na origem\n%s\n' "$source_production"
printf 'Etapa de produção recuperada\n%s\n' "$restored_production"
printf 'Lote produzido na origem\n%s\n' "$source_output"
printf 'Lote produzido recuperado\n%s\n' "$restored_output"
printf 'Volume sintético na origem: %s\nVolume sintético recuperado: %s\n' "$source_scale" "$restored_scale"

expected_source_scale=$(expected_scale_state "$((fixture_size * 3))" "$fixture_size" "$((fixture_size * 2))")
expected_restored_scale=$(expected_scale_state "$((fixture_size * 2))" 0 "$((fixture_size * 3))")
if [ "$source_scale" != "$expected_source_scale" ] || [ "$restored_scale" != "$expected_restored_scale" ]; then
    printf 'O volume sintético diverge das contagens ou saldos esperados da recuperação.\n' >&2
    exit 1
fi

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
   [ "$restored_production" != 'PITR-STEP|RELEASED|1|start|pitr-production|Início sintético|2026-12-15T13:00:00Z' ] ||
   [ "$source_output" != 'RELEASED|0|57dd3be5-0ddb-4099-88eb-3539df71bc1b|2|PITR-LOT|0|0|0|7|b2e43738-b643-40a0-b24a-23ab691fa31b|pitr-release|Estorno sintético da produção|2026-12-15T14:05:00Z|initialize:2:pitr-stock,production_output_reversal:2:pitr-release|production_order:PITR-OUT:2:0,production_order:PITR-INPUT:-3:0,production_output_reversal:PITR-OUT:-2:0,production_output_reversal:PITR-INPUT:3:0' ] ||
   [ "$restored_output" != 'COMPLETED|2|57dd3be5-0ddb-4099-88eb-3539df71bc1b|2|PITR-LOT|2|0|2|4|-|-|-|-|initialize:2:pitr-stock|production_order:PITR-OUT:2:0,production_order:PITR-INPUT:-3:0' ]; then
    printf 'O estado do ERP diverge do resultado esperado da recuperação.\n' >&2
    exit 1
fi

printf 'Estado: recuperado e conferido no alvo erp_pitr_target\n'
printf 'Migrações SQL aplicadas na origem: %s\n' "$migration_count"
printf 'LSN do alvo: %s\nSegmento arquivado após o alvo: %s\n' "$target_lsn" "$archived_wal"
}

state_json() {
    query "$1" -v production_output="$(production_output_state "$1" true)" <<'EVIDENCE'
SELECT json_build_object(
  'purchaseStatus', (SELECT snapshot->>'status' FROM erp_purchase),
  'unitsOnHand', (SELECT on_hand FROM erp_stock_position WHERE sku = 'PITR-001'),
  'stockMovementCount', (SELECT count(*) FROM erp_stock_movement WHERE sku = 'PITR-001'),
  'stockMovementBalance', (SELECT sum(on_hand_delta) FROM erp_stock_movement WHERE sku = 'PITR-001'),
  'accountingPeriod', (SELECT period FROM erp_accounting_period),
  'accountingPeriodStatus', (SELECT status FROM erp_accounting_period),
  'ledgerEntryCount', (SELECT count(*) FROM erp_ledger_entry),
  'productionOutput', :'production_output'::json,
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

artifact_inventory() (
    set -o pipefail
    find "$1" -type f -exec stat -c '%s' {} + | awk '
        /^[0-9]+$/ { files++; bytes += $1; next }
        { invalid = 1 }
        END {
            if (invalid || files < 1 || bytes < 1) exit 1
            printf "{\"files\":%.0f,\"logicalBytes\":%.0f}", files, bytes
        }'
)

if [ "$ERP_PITR_PHASE" = source ]; then
    prepare_source
    query 5443 -c "$state_sql" > "$artifact/source-state"
    accounting_state 5443 > "$artifact/source-accounting"
    production_state 5443 > "$artifact/source-production"
    production_output_state 5443 false > "$artifact/source-output"
    scale_state 5443 > "$artifact/source-scale"
    if [ "${ERP_PITR_REPORT:-0}" = 1 ] || [ "${ERP_PITR_RETAINED:-0}" = 1 ]; then
        state_json 5443 > "$artifact/source.json"
    fi
    printf '%s\n' "$fixture_size" > "$artifact/fixture-size"
    printf '%s\n' "$migration_count" > "$artifact/migration-count"
    pg_ctl -D "$source" -m fast -w -t 60 stop >/dev/null
    exit 0
fi

if [ "$ERP_PITR_PHASE" = replay ]; then
    if [ ! -d "$artifact" ]; then
        printf 'Diretório do ensaio retido não encontrado no volume.\n' >&2
        exit 1
    fi
    if [ ! -s "$artifact/fixture-size" ] || [ ! -s "$artifact/migration-count" ]; then
        printf 'Os artefatos retidos não incluem os metadados necessários para reexecução.\n' >&2
        exit 1
    fi
    fixture_size=$(cat "$artifact/fixture-size")
    migration_count=$(cat "$artifact/migration-count")
    case "$fixture_size:$migration_count" in
        *[!0-9:]*)
            printf 'Os metadados retidos devem conter apenas valores decimais.\n' >&2
            exit 1
            ;;
    esac
    if ! printf '%s\n' "$fixture_size" | grep -Eq '^(0|[1-9][0-9]{0,4}|100000)$' ||
       ! printf '%s\n' "$migration_count" | grep -Eq '^[1-9][0-9]{0,5}$'; then
        printf 'Os metadados retidos do volume sintético ou das migrações são inválidos.\n' >&2
        exit 1
    fi
fi

restore_backup
target_lsn=$(cat "$artifact/target-lsn")
archived_wal=$(cat "$artifact/archived-wal")
source_state=$(cat "$artifact/source-state")
source_accounting=$(cat "$artifact/source-accounting")
source_production=$(cat "$artifact/source-production")
source_output=$(cat "$artifact/source-output")
source_scale=$(cat "$artifact/source-scale")
restored_state=$(query 5444 -c "$state_sql")
restored_accounting=$(accounting_state 5444)
restored_production=$(production_state 5444)
restored_output=$(production_output_state 5444 false)
restored_scale=$(scale_state 5444)
compare_states

if [ "${ERP_PITR_REPORT:-0}" = 1 ]; then
    source_json=$(cat "$artifact/source.json")
    restored_json=$(state_json 5444)
    backup_inventory=$(artifact_inventory "$backup") || { printf 'Não foi possível inventariar os arquivos de backup.\n' >&2; exit 1; }
    wal_inventory=$(artifact_inventory "$archive") || { printf 'Não foi possível inventariar os arquivos de WAL.\n' >&2; exit 1; }
    printf 'ERP_PITR_REPORT {"migrationCount":%s,"target":{"name":"erp_pitr_target","lsn":"%s","archivedWalAfterTarget":"%s"},"source":%s,"restored":%s,"syntheticScale":{"requestedProducts":%s,"source":%s,"restored":%s},"files":{"backup":%s,"wal":%s}}\n' \
        "$migration_count" "$target_lsn" "$archived_wal" "$source_json" "$restored_json" "$fixture_size" "$source_scale" "$restored_scale" \
        "$backup_inventory" "$wal_inventory"
fi
'@

$rehearsal = $rehearsal.Replace('__ERP_SCHEMA__', $schema)
# O PowerShell no Windows acrescenta CRLF ao enviar a última linha ao Docker.
$rehearsal = $rehearsal.Replace('__ERP_MIGRATION_COUNT__', [string]$migrationCount).Replace("`r`n", "`n") + "`n# EOF"
$dockerArgs = @('run', '--rm', '--interactive', '--pull', 'never', '--network', 'none', '--user', 'postgres', '--entrypoint', 'sh')
$dockerArgs += @('--env', "ERP_PITR_SYNTHETIC_PRODUCT_COUNT=$SyntheticProductCount")
if ($ReportPath) { $dockerArgs += @('--env', 'ERP_PITR_REPORT=1') }
$prefix = 'ERP_PITR_REPORT '
$evidence = $null
$runId = if ($replay) { $ReplayRunId } else { 'erp-pitr-' + [guid]::NewGuid().ToString('N') }
$dockerArgs += @('--env', "ERP_PITR_RUN_ID=$runId")
$temporaryVolume = -not $PSBoundParameters.ContainsKey('ArtifactVolume')
$volume = $runId
$driver = 'local'
if ($temporaryVolume) {
    & docker volume create $volume | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Não foi possível criar o volume de contingência do ensaio PITR.' }
} else {
    $volume = $ArtifactVolume
    $driver = & docker volume inspect --format '{{.Driver}}' $volume
    if ($LASTEXITCODE -ne 0 -or -not $driver) { throw 'Informe um volume de artefatos já provisionado no Docker.' }
    $dockerArgs += @('--env', 'ERP_PITR_RETAINED=1')
    Write-Output "Artefatos do ensaio em $volume/$runId"
}
try {
    $mount = "type=volume,source=$volume,target=/var/lib/postgresql/data"
    if (-not $temporaryVolume) { $mount += ',volume-nocopy' }
    if (-not $replay) {
        $sourceTimer = [Diagnostics.Stopwatch]::StartNew()
        $rehearsal | & docker @dockerArgs --env ERP_PITR_PHASE=source --mount $mount postgres:17-alpine -s
        if ($LASTEXITCODE -ne 0) { throw "A preparação do backup PITR retornou código $LASTEXITCODE." }
        $sourceTimer.Stop()
        Write-Output "Preparação e backup em $($sourceTimer.ElapsedMilliseconds) ms"
    }

    $restorePhase = if ($replay) { 'replay' } else { 'restore' }
    $restoreTimer = [Diagnostics.Stopwatch]::StartNew()
    $rehearsal | & docker @dockerArgs --env "ERP_PITR_PHASE=$restorePhase" --mount "$mount,readonly" postgres:17-alpine -s | ForEach-Object {
        if ($ReportPath -and $_.StartsWith($prefix)) {
            $evidence = $_.Substring($prefix.Length)
        } else {
            $_
        }
    }
    if ($LASTEXITCODE -ne 0) { throw "A recuperação PITR retornou código $LASTEXITCODE." }
    $restoreTimer.Stop()
    Write-Output "Restauração e conferência em $($restoreTimer.ElapsedMilliseconds) ms"
    if ($PSBoundParameters.ContainsKey('MaxRestoreMilliseconds') -and $restoreTimer.ElapsedMilliseconds -gt $MaxRestoreMilliseconds) {
        throw "A restauração e a conferência excederam o limite de $MaxRestoreMilliseconds ms."
    }
} finally {
    if ($temporaryVolume) {
        & docker volume rm $volume | Out-Null
        if ($LASTEXITCODE -ne 0) { Write-Warning "O volume temporário $volume não pôde ser removido." }
    }
}
$stopwatch.Stop()

if ($ReportPath) {
    if (-not $evidence) { throw 'O ensaio PITR não retornou a evidência estruturada.' }
    $verified = $evidence | ConvertFrom-Json
    $report = [ordered]@{
        schemaVersion = 1
        outcome = 'verified'
        runMode = if ($replay) { 'replay-retained' } else { 'fresh-rehearsal' }
        startedAtUtc = $startedAt.ToString('o')
        durationMs = $stopwatch.ElapsedMilliseconds
        sourcePhaseMs = if ($replay) { $null } else { $sourceTimer.ElapsedMilliseconds }
        restorePhaseMs = $restoreTimer.ElapsedMilliseconds
        maxRestoreMs = if ($PSBoundParameters.ContainsKey('MaxRestoreMilliseconds')) { $MaxRestoreMilliseconds } else { $null }
        migrationCount = $verified.migrationCount
        backupVerified = $true
        restoreEnvironment = 'separate-container-read-only-volume'
        artifactStorage = [ordered]@{
            mode = if ($temporaryVolume) { 'temporary-volume' } else { 'preprovisioned-volume' }
            driver = $driver
            retainedVolume = if ($temporaryVolume) { $null } else { $volume }
            directory = $runId
            retention = if ($temporaryVolume) { 'temporary' } else { 'operator-managed' }
            physicalIndependence = 'not-verified'
            files = $verified.files
        }
        target = $verified.target
        source = $verified.source
        restored = $verified.restored
        syntheticScale = $verified.syntheticScale
    }
    $pendingPath = Join-Path $reportDirectory ('.erp-pitr-' + [guid]::NewGuid().ToString('N') + '.tmp')
    $pendingStream = [IO.File]::Open($pendingPath, [IO.FileMode]::CreateNew)
    try {
        try {
            $reportBytes = [Text.Encoding]::UTF8.GetBytes(($report | ConvertTo-Json -Depth 10) + [Environment]::NewLine)
            $pendingStream.Write($reportBytes, 0, $reportBytes.Length)
        } finally {
            $pendingStream.Dispose()
        }
        [IO.File]::Move($pendingPath, $reportFullPath, $false)
    } finally {
        if ([IO.File]::Exists($pendingPath)) { [IO.File]::Delete($pendingPath) }
    }
}
