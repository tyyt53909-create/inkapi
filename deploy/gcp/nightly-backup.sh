#!/usr/bin/env bash
# ==============================================================================
# nightly-backup.sh — WAL-Safe Online SQLite Snapshot & Offsite GCS Upload
#
# Runs inside the Gateway VM (cron at 03:30 HKT or manually):
#   1. Executes `scripts/backup-db.mjs --gzip --keep-days 7` inside `flash-studio`
#   2. Uploads `.db.gz`, `.sha256`, and `.meta.json` to gs://$BACKUP_BUCKET/sqlite/YYYY/MM/DD/
#   3. Verifies the uploaded object exists in GCS
# ==============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=deploy/gcp/lib.sh
source "${SCRIPT_DIR}/lib.sh"

CONTAINER_NAME="${CONTAINER_NAME:-flash-studio}"
HOST_BACKUP_DIR="${HOST_BACKUP_DIR:-/var/lib/flash-studio/data/backups}"
CONTAINER_DB_PATH="${CONTAINER_DB_PATH:-/app/data/flash-studio.db}"
CONTAINER_BACKUP_DIR="${CONTAINER_BACKUP_DIR:-/app/data/backups}"
LOCAL_KEEP_DAYS="${LOCAL_KEEP_DAYS:-7}"

usage() {
  cat <<'EOF'
Usage: deploy/gcp/nightly-backup.sh [options]

Options:
  --bucket <name>   Override BACKUP_BUCKET
  --dry-run         Print commands without running backup or upload
  -h, --help        Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --bucket)
      BACKUP_BUCKET="${2:-}"
      shift 2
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

# Load BACKUP_BUCKET from /opt/flash-studio/.env if not already set
if [[ -z "${BACKUP_BUCKET:-}" && -f "/opt/flash-studio/.env" ]]; then
  RAW_BUCKET="$(grep -E '^BACKUP_BUCKET=' /opt/flash-studio/.env | tail -n 1 | cut -d'=' -f2- || true)"
  RAW_BUCKET="${RAW_BUCKET#\"}"
  RAW_BUCKET="${RAW_BUCKET%\"}"
  RAW_BUCKET="${RAW_BUCKET#\'}"
  BACKUP_BUCKET="${RAW_BUCKET%\'}"
fi

if [[ -z "${BACKUP_BUCKET:-}" ]]; then
  if [[ "$DRY_RUN" == "true" ]]; then
    BACKUP_BUCKET="flash-studio-backups-dry-run"
  else
    log_err "BACKUP_BUCKET is required (set env BACKUP_BUCKET or pass --bucket)."
    exit 1
  fi
fi

require_cmd docker
require_cmd gcloud

DATE_PREFIX="$(date -u +'%Y/%m/%d')"
GCS_DEST="gs://${BACKUP_BUCKET}/sqlite/${DATE_PREFIX}/"

log_info "Starting WAL-consistent SQLite backup inside container ${CONTAINER_NAME}"

if [[ "$DRY_RUN" == "true" ]]; then
  run_cmd docker exec "$CONTAINER_NAME" \
    node scripts/backup-db.mjs \
    --db "$CONTAINER_DB_PATH" \
    --out-dir "$CONTAINER_BACKUP_DIR" \
    --gzip \
    --keep-days "$LOCAL_KEEP_DAYS" \
    --json
  run_cmd gcloud storage cp \
    "${HOST_BACKUP_DIR}/flash-studio-<timestamp>.db.gz" \
    "${HOST_BACKUP_DIR}/flash-studio-<timestamp>.db.gz.sha256" \
    "${HOST_BACKUP_DIR}/flash-studio-<timestamp>.db.gz.meta.json" \
    "$GCS_DEST"
  run_cmd gcloud storage ls "${GCS_DEST}flash-studio-<timestamp>.db.gz"
  log_info "Dry-run nightly backup complete."
  exit 0
fi

BACKUP_JSON="$(docker exec "$CONTAINER_NAME" \
  node scripts/backup-db.mjs \
  --db "$CONTAINER_DB_PATH" \
  --out-dir "$CONTAINER_BACKUP_DIR" \
  --gzip \
  --keep-days "$LOCAL_KEEP_DAYS" \
  --json)"

if command -v jq >/dev/null 2>&1; then
  BACKUP_FILE="$(jq -r '.backupFile // empty' <<< "$BACKUP_JSON")"
else
  BACKUP_FILE="$(printf '%s' "$BACKUP_JSON" | node -e 'const d = JSON.parse(require("fs").readFileSync(0, "utf8")); process.stdout.write(d.backupFile || "");')"
fi
if [[ -z "$BACKUP_FILE" ]]; then
  log_err "Failed to parse backupFile from backup-db.mjs JSON output."
  exit 1
fi

HOST_ARCHIVE="${HOST_BACKUP_DIR}/${BACKUP_FILE}"
HOST_SHA="${HOST_ARCHIVE}.sha256"
HOST_META="${HOST_ARCHIVE}.meta.json"

for artifact in "$HOST_ARCHIVE" "$HOST_SHA" "$HOST_META"; do
  if [[ ! -f "$artifact" ]]; then
    log_err "Expected backup artifact missing on host: ${artifact}"
    exit 1
  fi
done

log_info "Uploading ${BACKUP_FILE} (+ .sha256 + .meta.json) to ${GCS_DEST}"
run_cmd gcloud storage cp "$HOST_ARCHIVE" "$HOST_SHA" "$HOST_META" "$GCS_DEST"

log_info "Verifying uploaded object in GCS"
run_cmd gcloud storage ls -l "${GCS_DEST}${BACKUP_FILE}"
log_info "Nightly backup & GCS upload succeeded: ${GCS_DEST}${BACKUP_FILE}"
