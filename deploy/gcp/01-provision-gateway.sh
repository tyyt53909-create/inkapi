#!/usr/bin/env bash
# ==============================================================================
# 01-provision-gateway.sh — Idempotent GCP Hong Kong (asia-east2) Gateway Provisioner
#
# Creates / reconciles:
#   1. Required GCP APIs
#   2. Static regional IP in asia-east2
#   3. Strict VPC firewall rules (80/443 public; SSH ONLY from ADMIN_SSH_CIDRS)
#   4. Least-privilege Service Account + scoped IAM bindings
#   5. Secret Manager secrets (written via stdin, NEVER CLI args)
#   6. Private GCS backup bucket (asia-east2, uniform access, 30-day lifecycle)
#   7. Daily persistent-disk snapshot schedule (14-day retention)
#   8. e2-medium Ubuntu 24.04 Gateway VM with vm-startup.sh
# ==============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=deploy/gcp/lib.sh
source "${SCRIPT_DIR}/lib.sh"

CONFIG_PATH=""
ROTATE_SECRETS="false"

usage() {
  cat <<'EOF'
Usage: deploy/gcp/01-provision-gateway.sh [options]

Options:
  --config <path>    Path to config.env (default: deploy/gcp/config.env)
  --dry-run          Print every gcloud command without executing it
  --rotate-secrets   Force adding new Secret Manager versions for admin password & encryption key
  -h, --help         Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --config)
      CONFIG_PATH="${2:-}"
      shift 2
      ;;
    --dry-run)
      DRY_RUN="true"
      shift
      ;;
    --rotate-secrets)
      ROTATE_SECRETS="true"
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
require_cmd openssl

require_vars \
  PROJECT_ID \
  REGION \
  ZONE \
  GATEWAY_INSTANCE \
  GATEWAY_MACHINE_TYPE \
  GATEWAY_DISK_GB \
  STATIC_IP_NAME \
  DOMAIN \
  ACME_EMAIL \
  ADMIN_SSH_CIDRS \
  BACKUP_BUCKET \
  BACKUP_RETENTION_DAYS

validate_ssh_cidrs "$ADMIN_SSH_CIDRS"

GATEWAY_DISK_TYPE="${GATEWAY_DISK_TYPE:-pd-ssd}"
GATEWAY_SA_NAME="${GATEWAY_SA_NAME:-flash-studio-gw-sa}"
NETWORK_TIER="${NETWORK_TIER:-PREMIUM}"
SNAPSHOT_SCHEDULE_NAME="${SNAPSHOT_SCHEDULE_NAME:-flash-studio-daily-snap}"
SNAPSHOT_RETENTION_DAYS="${SNAPSHOT_RETENTION_DAYS:-14}"
REPO_URL="${REPO_URL:-https://github.com/your-org/flash-studio.git}"
REPO_BRANCH="${REPO_BRANCH:-main}"
SA_EMAIL="${GATEWAY_SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"

log_info "=== Step 1/8: Configure gcloud project & enable required APIs ==="
run_cmd gcloud config set project "$PROJECT_ID"
run_cmd gcloud services enable \
  compute.googleapis.com \
  secretmanager.googleapis.com \
  storage.googleapis.com \
  billingbudgets.googleapis.com \
  monitoring.googleapis.com \
  logging.googleapis.com \
  iap.googleapis.com \
  --project="$PROJECT_ID"

log_info "=== Step 2/8: Reserve static regional IP (${STATIC_IP_NAME} in ${REGION}) ==="
if gcloud_exists compute addresses describe "$STATIC_IP_NAME" --region="$REGION" --project="$PROJECT_ID"; then
  log_info "Static IP ${STATIC_IP_NAME} already exists."
else
  run_cmd gcloud compute addresses create "$STATIC_IP_NAME" \
    --project="$PROJECT_ID" \
    --region="$REGION" \
    --network-tier="$NETWORK_TIER"
fi

STATIC_IP="<STATIC_IP_FROM_GCP>"
if [[ "$DRY_RUN" != "true" ]]; then
  STATIC_IP="$(gcloud compute addresses describe "$STATIC_IP_NAME" \
    --region="$REGION" \
    --project="$PROJECT_ID" \
    --format='value(address)')"
fi
log_info "Gateway static IP (${STATIC_IP_NAME}): ${STATIC_IP}"

log_info "=== Step 3/8: Configure VPC firewall rules (Web 80/443 + restricted SSH) ==="
if gcloud_exists compute firewall-rules describe flash-studio-allow-web --project="$PROJECT_ID"; then
  run_cmd gcloud compute firewall-rules update flash-studio-allow-web \
    --project="$PROJECT_ID" \
    --allow="tcp:80,tcp:443,udp:443" \
    --source-ranges="0.0.0.0/0" \
    --target-tags="flash-studio-gw"
else
  run_cmd gcloud compute firewall-rules create flash-studio-allow-web \
    --project="$PROJECT_ID" \
    --direction=INGRESS \
    --priority=1000 \
    --network=default \
    --action=ALLOW \
    --rules="tcp:80,tcp:443,udp:443" \
    --source-ranges="0.0.0.0/0" \
    --target-tags="flash-studio-gw" \
    --description="Allow HTTPS/HTTP/HTTP3 to Flash Studio Caddy reverse proxy"
fi

if gcloud_exists compute firewall-rules describe flash-studio-allow-ssh --project="$PROJECT_ID"; then
  run_cmd gcloud compute firewall-rules update flash-studio-allow-ssh \
    --project="$PROJECT_ID" \
    --allow="tcp:22" \
    --source-ranges="$ADMIN_SSH_CIDRS" \
    --target-tags="flash-studio-gw"
else
  run_cmd gcloud compute firewall-rules create flash-studio-allow-ssh \
    --project="$PROJECT_ID" \
    --direction=INGRESS \
    --priority=1000 \
    --network=default \
    --action=ALLOW \
    --rules="tcp:22" \
    --source-ranges="$ADMIN_SSH_CIDRS" \
    --target-tags="flash-studio-gw" \
    --description="Allow SSH to Flash Studio gateway ONLY from approved admin/IAP CIDRs"
fi

log_info "=== Step 4/8: Create least-privilege Service Account (${SA_EMAIL}) ==="
if gcloud_exists iam service-accounts describe "$SA_EMAIL" --project="$PROJECT_ID"; then
  log_info "Service Account ${SA_EMAIL} already exists."
else
  run_cmd gcloud iam service-accounts create "$GATEWAY_SA_NAME" \
    --project="$PROJECT_ID" \
    --display-name="Flash Studio Gateway Runtime SA"
fi

run_cmd gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/logging.logWriter" \
  --condition=None
run_cmd gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/monitoring.metricWriter" \
  --condition=None

log_info "=== Step 5/8: Provision Secret Manager secrets (via stdin only) ==="
ensure_secret() {
  local secret_name="$1"
  local env_override_var="$2"
  local gen_bytes="$3"
  local has_version="false"

  if gcloud_exists secrets describe "$secret_name" --project="$PROJECT_ID"; then
    log_info "Secret ${secret_name} already exists."
    if [[ "$DRY_RUN" != "true" ]]; then
      local latest_state=""
      latest_state="$(gcloud secrets versions list "$secret_name" \
        --project="$PROJECT_ID" \
        --filter="state=ENABLED" \
        --format="value(name)" \
        --limit=1 || true)"
      if [[ -n "$latest_state" ]]; then
        has_version="true"
      fi
    fi
  else
    run_cmd gcloud secrets create "$secret_name" \
      --project="$PROJECT_ID" \
      --replication-policy="user-managed" \
      --locations="$REGION"
  fi

  if [[ "$has_version" == "false" || "$ROTATE_SECRETS" == "true" ]]; then
    local secret_val="${!env_override_var:-}"
    if [[ -z "$secret_val" ]]; then
      if [[ "$DRY_RUN" == "true" ]]; then
        secret_val="dry-run-placeholder"
      else
        secret_val="$(openssl rand -hex "$gen_bytes")"
        log_info "Generated cryptographically random value for ${secret_name}."
      fi
    fi
    run_secret_pipe "$secret_val" \
      gcloud secrets versions add "$secret_name" \
      --project="$PROJECT_ID" \
      --data-file=-
    unset secret_val
  else
    log_info "Secret ${secret_name} already has an enabled version (pass --rotate-secrets to rotate)."
  fi

  run_cmd gcloud secrets add-iam-policy-binding "$secret_name" \
    --project="$PROJECT_ID" \
    --member="serviceAccount:${SA_EMAIL}" \
    --role="roles/secretmanager.secretAccessor"
}

ensure_secret "flash-studio-admin-password" "FLASH_STUDIO_ADMIN_PASSWORD_INIT" 18
ensure_secret "flash-studio-secret" "FLASH_STUDIO_SECRET_INIT" 32

log_info "=== Step 6/8: Create private GCS backup bucket (gs://${BACKUP_BUCKET}) ==="
if gcloud_exists storage buckets describe "gs://${BACKUP_BUCKET}" --project="$PROJECT_ID"; then
  log_info "Bucket gs://${BACKUP_BUCKET} already exists."
else
  run_cmd gcloud storage buckets create "gs://${BACKUP_BUCKET}" \
    --project="$PROJECT_ID" \
    --location="$REGION" \
    --default-storage-class="STANDARD" \
    --uniform-bucket-level-access \
    --public-access-prevention
fi

LIFECYCLE_FILE="$(mktemp)"
trap 'rm -f "$LIFECYCLE_FILE"' EXIT
cat >"$LIFECYCLE_FILE" <<EOF
{
  "lifecycle": {
    "rule": [
      {
        "action": { "type": "Delete" },
        "condition": { "age": ${BACKUP_RETENTION_DAYS} }
      }
    ]
  }
}
EOF

run_cmd gcloud storage buckets update "gs://${BACKUP_BUCKET}" \
  --project="$PROJECT_ID" \
  --uniform-bucket-level-access \
  --public-access-prevention \
  --lifecycle-file="$LIFECYCLE_FILE"

run_cmd gcloud storage buckets add-iam-policy-binding "gs://${BACKUP_BUCKET}" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/storage.objectAdmin"

log_info "=== Step 7/8: Create daily persistent-disk snapshot schedule (${SNAPSHOT_SCHEDULE_NAME}) ==="
if gcloud_exists compute resource-policies describe "$SNAPSHOT_SCHEDULE_NAME" \
  --region="$REGION" \
  --project="$PROJECT_ID"; then
  log_info "Snapshot schedule ${SNAPSHOT_SCHEDULE_NAME} already exists."
else
  # 19:30 UTC == 03:30 Asia/Hong_Kong
  run_cmd gcloud compute resource-policies create snapshot-schedule "$SNAPSHOT_SCHEDULE_NAME" \
    --project="$PROJECT_ID" \
    --region="$REGION" \
    --description="Flash Studio daily persistent-disk snapshot (03:30 HKT)" \
    --max-retention-days="$SNAPSHOT_RETENTION_DAYS" \
    --on-source-disk-delete=keep-auto-snapshots \
    --daily-schedule \
    --start-time="19:30" \
    --storage-location="$REGION"
fi

log_info "=== Step 8/8: Create or reconcile Gateway VM (${GATEWAY_INSTANCE} in ${ZONE}) ==="
METADATA_STRING="flash-domain=${DOMAIN},flash-acme-email=${ACME_EMAIL},flash-backup-bucket=${BACKUP_BUCKET},flash-repo-url=${REPO_URL},flash-repo-branch=${REPO_BRANCH}"

if gcloud_exists compute instances describe "$GATEWAY_INSTANCE" --zone="$ZONE" --project="$PROJECT_ID"; then
  log_info "VM ${GATEWAY_INSTANCE} already exists; updating metadata and startup-script."
  run_cmd gcloud compute instances add-metadata "$GATEWAY_INSTANCE" \
    --project="$PROJECT_ID" \
    --zone="$ZONE" \
    --metadata="$METADATA_STRING" \
    --metadata-from-file="startup-script=${SCRIPT_DIR}/vm-startup.sh"
else
  run_cmd gcloud compute instances create "$GATEWAY_INSTANCE" \
    --project="$PROJECT_ID" \
    --zone="$ZONE" \
    --machine-type="$GATEWAY_MACHINE_TYPE" \
    --network-interface="network-tier=${NETWORK_TIER},subnet=default,address=${STATIC_IP_NAME}" \
    --service-account="$SA_EMAIL" \
    --scopes="https://www.googleapis.com/auth/cloud-platform" \
    --tags="flash-studio-gw" \
    --image-family="ubuntu-2404-lts-amd64" \
    --image-project="ubuntu-os-cloud" \
    --boot-disk-size="${GATEWAY_DISK_GB}GB" \
    --boot-disk-type="$GATEWAY_DISK_TYPE" \
    --boot-disk-device-name="$GATEWAY_INSTANCE" \
    --metadata="$METADATA_STRING" \
    --metadata-from-file="startup-script=${SCRIPT_DIR}/vm-startup.sh" \
    --shielded-secure-boot \
    --shielded-vtpm \
    --shielded-integrity-monitoring
fi

# Attach daily snapshot schedule to the gateway persistent disk (idempotent check)
DISK_HAS_POLICY="false"
if [[ "$DRY_RUN" != "true" ]]; then
  DISK_POLICIES="$(gcloud compute disks describe "$GATEWAY_INSTANCE" \
    --zone="$ZONE" \
    --project="$PROJECT_ID" \
    --format="value(resourcePolicies)" || true)"
  if [[ "$DISK_POLICIES" == *"$SNAPSHOT_SCHEDULE_NAME"* ]]; then
    DISK_HAS_POLICY="true"
  fi
fi

if [[ "$DISK_HAS_POLICY" == "true" ]]; then
  log_info "Snapshot schedule ${SNAPSHOT_SCHEDULE_NAME} is already attached to disk ${GATEWAY_INSTANCE}."
else
  run_cmd gcloud compute disks add-resource-policies "$GATEWAY_INSTANCE" \
    --project="$PROJECT_ID" \
    --zone="$ZONE" \
    --resource-policies="$SNAPSHOT_SCHEDULE_NAME"
fi

log_info "=========================================================================="
log_info "Provisioning complete for Flash Studio Gateway (${GATEWAY_INSTANCE})!"
log_info "Next steps:"
log_info "  1. Point DNS A record: ${DOMAIN} -> ${STATIC_IP} (DNS-only / gray cloud if using Cloudflare)"
log_info "  2. Wait 2-3 minutes for Ubuntu bootstrap & Caddy TLS issuance, then verify:"
log_info "       curl -fsS https://${DOMAIN}/health"
log_info "  3. Retrieve generated admin password (never logged in plaintext):"
log_info "       gcloud secrets versions access latest --secret=flash-studio-admin-password --project=${PROJECT_ID}"
log_info "  4. Configure budget & uptime alerts:"
log_info "       deploy/gcp/02-setup-budget-and-uptime.sh"
log_info "=========================================================================="
