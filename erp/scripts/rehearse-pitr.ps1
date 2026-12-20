[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$erpRoot = Split-Path -Parent $PSScriptRoot
$baseSchema = Get-Content -LiteralPath (Join-Path $erpRoot 'src/platform/001-initial.sql') -Raw
$stockSchema = Get-Content -LiteralPath (Join-Path $erpRoot 'src/platform/002-stock-and-sales.sql') -Raw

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
__ERP_SCHEMA__
SCHEMA

query 5443 <<'BEFORE_BACKUP'
BEGIN;
INSERT INTO erp_company VALUES ('pitr', 'Empresa sintética');
INSERT INTO erp_branch VALUES ('pitr', 'pitr-sp', 'Filial sintética', 'BR-SP');
INSERT INTO erp_purchase (id, company_id, branch_id, snapshot)
VALUES ('a65cad3b-9031-4844-8bf7-321b5101b7ed', 'pitr', 'pitr-sp', '{"status":"APPROVED"}');
INSERT INTO erp_stock_position (company_id, branch_id, sku) VALUES ('pitr', 'pitr-sp', 'PITR-001');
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
COMMIT;
BEFORE_TARGET
target_lsn=$(query 5443 -c "SELECT pg_create_restore_point('erp_pitr_target');")

query 5443 <<'AFTER_TARGET'
BEGIN;
UPDATE erp_purchase SET snapshot = '{"status":"REVERSED"}';
UPDATE erp_stock_position SET on_hand = 0;
INSERT INTO erp_stock_movement (company_id, branch_id, sku, source_type, source_id, on_hand_delta, reserved_delta)
VALUES ('pitr', 'pitr-sp', 'PITR-001', 'purchase', 'a65cad3b-9031-4844-8bf7-321b5101b7ed', -5, 0);
INSERT INTO erp_purchase_action (purchase_id, actor_id, action, request_key)
VALUES ('a65cad3b-9031-4844-8bf7-321b5101b7ed', 'pitr-operator', 'reverse', 'after-target');
INSERT INTO erp_action_request VALUES ('pitr', 'pitr-sp', 'pitr-operator', 'after-target', 'synthetic-2', '{"onHand":0}');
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
    (SELECT string_agg(request_key, ',' ORDER BY id) FROM erp_purchase_action) || '|' ||
    (SELECT string_agg(request_key, ',' ORDER BY request_key) FROM erp_action_request)"
source_state=$(query 5443 -c "$state_sql")
restored_state=$(query 5444 -c "$state_sql")
if [ "$source_state" != 'REVERSED|0|2|before-target,after-target|after-target,before-target' ] ||
   [ "$restored_state" != 'RECEIVED|5|1|before-target|before-target' ]; then
    printf 'O estado do ERP diverge do resultado esperado da recuperação.\n' >&2
    exit 1
fi

printf 'Estado: recuperado e conferido no alvo erp_pitr_target\n'
printf 'LSN do alvo: %s\nSegmento arquivado após o alvo: %s\n' "$target_lsn" "$archived_wal"
printf 'Origem (compra|estoque|movimentos|auditoria|idempotência): %s\n' "$source_state"
printf 'Recuperado (compra|estoque|movimentos|auditoria|idempotência): %s\n' "$restored_state"
'@

$rehearsal = $rehearsal.Replace('__ERP_SCHEMA__', "$baseSchema`n$stockSchema").Replace("`r`n", "`n")
$rehearsal | & docker run --rm --interactive --network none --user postgres --entrypoint sh postgres:17-alpine -s
if ($LASTEXITCODE -ne 0) { throw "O ensaio PITR retornou código $LASTEXITCODE." }
