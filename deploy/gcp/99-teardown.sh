#!/usr/bin/env bash
# ==============================================================================
# 99-teardown.sh — Safe GCP Teardown (Preserves GCS Backups & Snapshots by Default)
#
# Requires `--confirm-project <PROJECT_ID>` matching config.env to prevent
# accidental deletion. Keeps GCS backup bucket and persistent-disk snapshots
# UNLESS `--purge-storage` is explicitly passed.
# ==============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=deploy/gcp/lib.sh
source "${SCRIPT_DIR}/lib.sh"

CONFIG_PATH=""
CONFIRM_PROJECT=""
PURGE_STORAGE="false"
SKIP_FINAL_SNAPSHOT="false"

usage() {
  cat <<'EOF'
Usage: deploy/gcp/99-teardown.sh --confirm-project <PROJECT_ID> [options]

Options:
  --config <path>                Path to config.env (default: deploy/gcp/config.env)
  --confirm-project <PROJECT_ID> Required safety confirmation matching PROJECT_ID
  --purge-storage                ALSO delete GCS backup bucket & snapshot schedule (DESTRUCTIVE!)
  --skip-final-snapshot          Skip taking a final persistent-disk snapshot before deleting VM
  --dry-run                      Print every teardown command without executing it
  -h, --help                     Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --config)
      CONFIG_PATH="${2:-}"
      shift 2
      ;;
    --confirm-project)
      CONFIRM_PROJECT="${2:-}"
      shift 2
      ;;
    --purge-storage)
      PURGE_STORAGE="true"
      shift
      ;;
    --skip-final-snapshot)
      SKIP_FINAL_SNAPSHOT="true"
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

load_config "$CONFIG_PATH"
require_cmd gcloud

require_vars \
  PROJECT_ID \
  REGION \
  ZONE \
  GATEWAY_INSTANCE \
  STATIC_IP_NAME \
  BACKUP_BUCKET

if [[ -z "$CONFIRM_PROJECT" || "$CONFIRM_PROJECT" != "$PROJECT_ID" ]]; then
  log_err "Safety guard: pass --confirm-project ${PROJECT_ID} to authorize teardown."
  exit 1
fi

GPU_INSTANCE="${GPU_INSTANCE:-flash-studio-l4-qwen}"
GPU_ZONE="${GPU_ZONE:-asia-east2-a}"
GPU_REGION="$(derive_region_from_zone "$GPU_ZONE")"
SNAPSHOT_SCHEDULE_NAME="${SNAPSHOT_SCHEDULE_NAME:-flash-studio-daily-snap}"
SCHEDULE_POLICY_NAME="flash-studio-l4-schedule"

log_warn "Starting teardown for project=${PROJECT_ID} (purge_storage=${PURGE_STORAGE}, dry_run=${DRY_RUN})"

log_info "=== Step 1/5: Remove optional Spot L4 VM, schedule & internal GPU firewall ==="
if [[ "$DRY_RUN" == "true" ]] || gcloud_exists compute instances describe "$GPU_INSTANCE" --zone="$GPU_ZONE" --project="$PROJECT_ID"; then
  run_cmd gcloud compute instances delete "$GPU_INSTANCE" \
    --project="$PROJECT_ID" \
    --zone="$GPU_ZONE" \
    --quiet
fi

if [[ "$DRY_RUN" == "true" ]] || gcloud_exists compute resource-policies describe "$SCHEDULE_POLICY_NAME" --region="$GPU_REGION" --project="$PROJECT_ID"; then
  run_cmd gcloud compute resource-policies delete "$SCHEDULE_POLICY_NAME" \
    --project="$PROJECT_ID" \
    --region="$GPU_REGION" \
    --quiet
fi

if [[ "$DRY_RUN" == "true" ]] || gcloud_exists compute firewall-rules describe flash-studio-allow-internal-gpu --project="$PROJECT_ID"; then
  run_cmd gcloud compute firewall-rules delete flash-studio-allow-internal-gpu \
    --project="$PROJECT_ID" \
    --quiet
fi

log_info "=== Step 2/5: Take final Gateway disk snapshot before deleting VM ==="
if [[ "$SKIP_FINAL_SNAPSHOT" != "true" ]]; then
  FINAL_SNAP="flash-studio-final-$(date -u +'%Y%m%d-%H%M%S')"
  if [[ "$DRY_RUN" == "true" ]] || gcloud_exists compute disks describe "$GATEWAY_INSTANCE" --zone="$ZONE" --project="$PROJECT_ID"; then
    run_cmd gcloud compute snapshots create "$FINAL_SNAP" \
      --project="$PROJECT_ID" \
      --source-disk="$GATEWAY_INSTANCE" \
      --source-disk-zone="$ZONE" \
      --storage-location="$REGION" \
      --description="Final safety snapshot before Flash Studio teardown"
  fi
else
  log_warn "--skip-final-snapshot passed; skipping final disk snapshot."
fi

log_info "=== Step 3/5: Delete Gateway VM ==="
if [[ "$DRY_RUN" == "true" ]] || gcloud_exists compute instances describe "$GATEWAY_INSTANCE" --zone="$ZONE" --project="$PROJECT_ID"; then
  run_cmd gcloud compute instances delete "$GATEWAY_INSTANCE" \
    --project="$PROJECT_ID" \
    --zone="$ZONE" \
    --quiet
fi

log_info "=== Step 4/5: Release static IP & delete Gateway firewall rules ==="
if [[ "$DRY_RUN" == "true" ]] || gcloud_exists compute addresses describe "$STATIC_IP_NAME" --region="$REGION" --project="$PROJECT_ID"; then
  run_cmd gcloud compute addresses delete "$STATIC_IP_NAME" \
    --project="$PROJECT_ID" \
    --region="$REGION" \
    --quiet
fi

for fw_rule in flash-studio-allow-web flash-studio-allow-ssh; do
  if [[ "$DRY_RUN" == "true" ]] || gcloud_exists compute firewall-rules describe "$fw_rule" --project="$PROJECT_ID"; then
    run_cmd gcloud compute firewall-rules delete "$fw_rule" \
      --project="$PROJECT_ID" \
      --quiet
  fi
done

log_info "=== Step 5/5: Storage & backup retention handling ==="
if [[ "$PURGE_STORAGE" == "true" ]]; then
  log_warn "--purge-storage enabled: removing snapshot schedule and GCS backup bucket gs://${BACKUP_BUCKET}!"
  if [[ "$DRY_RUN" == "true" ]] || gcloud_exists compute resource-policies describe "$SNAPSHOT_SCHEDULE_NAME" --region="$REGION" --project="$PROJECT_ID"; then
    run_cmd gcloud compute resource-policies delete "$SNAPSHOT_SCHEDULE_NAME" \
      --project="$PROJECT_ID" \
      --region="$REGION" \
      --quiet
  fi
  if [[ "$DRY_RUN" == "true" ]] || gcloud_exists storage buckets describe "gs://${BACKUP_BUCKET}" --project="$PROJECT_ID"; then
    run_cmd gcloud storage rm --recursive "gs://${BACKUP_BUCKET}"
  fi
else
  log_info "Preserved GCS backup bucket (gs://${BACKUP_BUCKET}), disk snapshots, and Secret Manager secrets."
  log_info "Pass --purge-storage if you also want to permanently erase backups."
fi

log_info "Teardown complete for project ${PROJECT_ID}."
