#!/usr/bin/env bash
# ==============================================================================
# restore-from-gcs.sh — Download & Restore Flash Studio SQLite Backup from GCS
#
# Modes:
#   --drill   Safe non-destructive drill: downloads backup + .sha256 from GCS,
#             restores into /tmp/flash-restore-drill.db, verifies integrity +
#             ledger zero-sum, and NEVER touches production!
#   (default) Full live restore: stops flash-studio container -> runs verified
#             restore-db.mjs into /var/lib/flash-studio/data/flash-studio.db ->
#             starts container -> waits for /health HTTP 200.
# ==============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=deploy/gcp/lib.sh
source "${SCRIPT_DIR}/lib.sh"

APP_DIR="${APP_DIR:-/opt/flash-studio}"
CONTAINER_NAME="${CONTAINER_NAME:-flash-studio}"
HOST_DATA_DIR="${HOST_DATA_DIR:-/var/lib/flash-studio/data}"
TARGET_DB="${HOST_DATA_DIR}/flash-studio.db"
DRILL_MODE="false"
GCS_OBJECT=""

usage() {
  cat <<'EOF'
Usage: deploy/gcp/restore-from-gcs.sh [options]

Options:
  --bucket <name>      GCS backup bucket name (defaults to BACKUP_BUCKET env / .env)
  --object <gs://...>  Specific .db.gz backup URI to restore (default: latest in bucket)
  --drill              Non-destructive restore drill into /tmp/flash-restore-drill.db
  --dry-run            Preview commands without modifying anything
  -h, --help           Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --bucket)
      BACKUP_BUCKET="${2:-}"
      shift 2
      ;;
    --object)
      GCS_OBJECT="${2:-}"
      shift 2
      ;;
    --drill)
      DRILL_MODE="true"
      shift
      ;;
    --dry-run)
      DRY_RUN="true"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      log_err "Unknown option: $1"
      usage
      exit 1
      ;;
  esac
done

if [[ -z "${BACKUP_BUCKET:-}" && -f "${APP_DIR}/.env" ]]; then
  RAW_BUCKET="$(grep -E '^BACKUP_BUCKET=' "${APP_DIR}/.env" | tail -n 1 | cut -d'=' -f2- || true)"
  RAW_BUCKET="${RAW_BUCKET#\"}"
  RAW_BUCKET="${RAW_BUCKET%\"}"
  RAW_BUCKET="${RAW_BUCKET#\'}"
  BACKUP_BUCKET="${RAW_BUCKET%\'}"
fi

if [[ -z "$GCS_OBJECT" && -z "${BACKUP_BUCKET:-}" ]]; then
  if [[ "$DRY_RUN" == "true" ]]; then
    BACKUP_BUCKET="flash-studio-backups-dry-run"
  else
    log_err "Specify --bucket <name> (or set BACKUP_BUCKET) or pass --object gs://..."
    exit 1
  fi
fi

require_cmd gcloud
require_cmd docker

if [[ -z "$GCS_OBJECT" ]]; then
  if [[ "$DRY_RUN" == "true" ]]; then
    GCS_OBJECT="gs://${BACKUP_BUCKET}/sqlite/YYYY/MM/DD/flash-studio-latest.db.gz"
    log_info "Dry-run: would locate latest *.db.gz under gs://${BACKUP_BUCKET}/sqlite/**"
  else
    log_info "Finding latest backup under gs://${BACKUP_BUCKET}/sqlite/**"
    GCS_OBJECT="$(gcloud storage ls "gs://${BACKUP_BUCKET}/sqlite/**/*.db.gz" | sort | tail -n 1 || true)"
    if [[ -z "$GCS_OBJECT" ]]; then
      log_err "No .db.gz backups found under gs://${BACKUP_BUCKET}/sqlite/"
      exit 1
    fi
  fi
fi

WORK_DIR="$(mktemp -d /tmp/flash-gcs-restore.XXXXXX)"
trap 'rm -rf "$WORK_DIR"' EXIT

ARCHIVE_NAME="$(basename "$GCS_OBJECT")"
LOCAL_ARCHIVE="${WORK_DIR}/${ARCHIVE_NAME}"
LOCAL_SHA="${LOCAL_ARCHIVE}.sha256"

log_info "Downloading backup and checksum: ${GCS_OBJECT}"
run_cmd gcloud storage cp "$GCS_OBJECT" "$LOCAL_ARCHIVE"
run_cmd gcloud storage cp "${GCS_OBJECT}.sha256" "$LOCAL_SHA"

if [[ "$DRILL_MODE" == "true" ]]; then
  DRILL_DB="/tmp/flash-restore-drill.db"
  log_info "Running NON-DESTRUCTIVE restore drill into ${DRILL_DB}"
  run_cmd rm -f "$DRILL_DB" "${DRILL_DB}-wal" "${DRILL_DB}-shm"
  if [[ "$DRY_RUN" == "true" ]]; then
    run_cmd docker run --rm \
      -v "${WORK_DIR}:/restore-src:ro" \
      -v "/tmp:/restore-dst" \
      -v "${APP_DIR}/scripts:/scripts:ro" \
      node:24-slim \
      node /scripts/restore-db.mjs \
      --from "/restore-src/${ARCHIVE_NAME}" \
      --db "/restore-dst/flash-restore-drill.db" \
      --verify-sha256 \
      --json
  elif command -v node >/dev/null 2>&1; then
    run_cmd node "${APP_DIR}/scripts/restore-db.mjs" \
      --from "$LOCAL_ARCHIVE" \
      --db "$DRILL_DB" \
      --verify-sha256 \
      --json
  else
    run_cmd docker run --rm \
      -v "${WORK_DIR}:/restore-src:ro" \
      -v "/tmp:/restore-dst" \
      -v "${APP_DIR}/scripts:/scripts:ro" \
      node:24-slim \
      node /scripts/restore-db.mjs \
      --from "/restore-src/${ARCHIVE_NAME}" \
      --db "/restore-dst/flash-restore-drill.db" \
      --verify-sha256 \
      --json
  fi
  log_info "Restore drill PASSED! Production database was NOT modified."
  exit 0
fi

log_warn "Starting LIVE production restore into ${TARGET_DB} from ${GCS_OBJECT}"
if [[ "$DRY_RUN" == "true" ]] || docker inspect "$CONTAINER_NAME" >/dev/null 2>&1; then
  run_cmd docker stop "$CONTAINER_NAME"
fi

if [[ "$DRY_RUN" == "true" ]]; then
  run_cmd docker run --rm \
    -v "${WORK_DIR}:/restore-src:ro" \
    -v "${HOST_DATA_DIR}:/app/data" \
    -v "${APP_DIR}/scripts:/scripts:ro" \
    node:24-slim \
    node /scripts/restore-db.mjs \
    --from "/restore-src/${ARCHIVE_NAME}" \
    --db /app/data/flash-studio.db \
    --verify-sha256 \
    --allow-live \
    --json
else
  run_cmd docker run --rm \
    -v "${WORK_DIR}:/restore-src:ro" \
    -v "${HOST_DATA_DIR}:/app/data" \
    -v "${APP_DIR}/scripts:/scripts:ro" \
    node:24-slim \
    node /scripts/restore-db.mjs \
    --from "/restore-src/${ARCHIVE_NAME}" \
    --db /app/data/flash-studio.db \
    --verify-sha256 \
    --allow-live \
    --json
  chown -R 1000:1000 "$HOST_DATA_DIR"
fi

run_cmd docker start "$CONTAINER_NAME"

log_info "Waiting for container ${CONTAINER_NAME} /health to report HTTP 200..."
if [[ "$DRY_RUN" == "true" ]]; then
  run_cmd docker exec "$CONTAINER_NAME" node -e "fetch('http://127.0.0.1:3456/health').then(r => process.exit(r.ok ? 0 : 1))"
else
  HEALTH_OK="false"
  for _ in $(seq 1 30); do
    if docker exec "$CONTAINER_NAME" node -e "fetch('http://127.0.0.1:3456/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))" >/dev/null 2>&1; then
      HEALTH_OK="true"
      break
    fi
    sleep 1
  done
  if [[ "$HEALTH_OK" != "true" ]]; then
    log_err "Container ${CONTAINER_NAME} did not become healthy within 30 seconds after restore!"
    exit 1
  fi
fi

log_info "Live restore complete and /health verified OK."
