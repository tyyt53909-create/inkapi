#!/usr/bin/env bash
# ==============================================================================
# 03-provision-spot-l4-worker.sh — Optional Spot NVIDIA L4 Self-Hosted Worker
#
# Creates / reconciles:
#   1. Internal-only firewall rule `flash-studio-allow-internal-gpu` allowing
#      tcp:$GPU_PORT ONLY from source-tag `flash-studio-gw` -> `flash-studio-gpu`
#      (NO public inference port exposed!)
#   2. Optional Compute Engine Instance Schedule (Asia/Hong_Kong) to control
#      daily GPU hours
#   3. Spot g2-standard-8 (1x NVIDIA L4 24GB) VM running `l4-worker-agent.sh`
#      which auto-registers and gracefully drains on Spot preemption
# ==============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=deploy/gcp/lib.sh
source "${SCRIPT_DIR}/lib.sh"

CONFIG_PATH=""

usage() {
  cat <<'EOF'
Usage: deploy/gcp/03-provision-spot-l4-worker.sh [options]

Options:
  --config <path>   Path to config.env (default: deploy/gcp/config.env)
  --dry-run         Print every gcloud command without executing it
  -h, --help        Show this help message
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
  DOMAIN \
  GPU_INSTANCE \
  GPU_ZONE \
  GPU_MACHINE_TYPE \
  GPU_ENGINE \
  GPU_MODEL_ID

GPU_REGION="$(derive_region_from_zone "$GPU_ZONE")"
GPU_DISK_GB="${GPU_DISK_GB:-120}"
GPU_PORT="${GPU_PORT:-8000}"
GPU_MODEL_SOURCE="${GPU_MODEL_SOURCE:-Qwen/Qwen3-30B-A3B-GGUF}"
GPU_CHANNEL_NAME="${GPU_CHANNEL_NAME:-HK Spot L4 Qwen}"
GPU_ENABLE_SCHEDULE="${GPU_ENABLE_SCHEDULE:-true}"
GPU_START_CRON="${GPU_START_CRON:-0 9 * * *}"
GPU_STOP_CRON="${GPU_STOP_CRON:-0 1 * * *}"
GPU_SA_NAME="${GPU_SA_NAME:-flash-studio-gpu-sa}"
GPU_SA_EMAIL="${GPU_SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
SCHEDULE_POLICY_NAME="flash-studio-l4-schedule"
GATEWAY_URL="${GATEWAY_URL:-https://${DOMAIN}}"

if [[ ! "$GPU_PORT" =~ ^[0-9]+$ ]] || (( GPU_PORT < 1 || GPU_PORT > 65535 )); then
  log_err "Invalid GPU_PORT (${GPU_PORT}); expected 1-65535."
  exit 1
fi

if [[ "$GPU_ENGINE" != "llamacpp" && "$GPU_ENGINE" != "vllm" ]]; then
  log_err "Unsupported GPU_ENGINE (${GPU_ENGINE}); expected 'llamacpp' or 'vllm'."
  exit 1
fi

log_info "=== Step 1/5: Create dedicated least-privilege GPU Service Account (${GPU_SA_EMAIL}) ==="
if gcloud_exists iam service-accounts describe "$GPU_SA_EMAIL" --project="$PROJECT_ID"; then
  log_info "Service Account ${GPU_SA_EMAIL} already exists."
else
  run_cmd gcloud iam service-accounts create "$GPU_SA_NAME" \
    --project="$PROJECT_ID" \
    --display-name="Flash Studio Spot L4 Worker SA"
fi

run_cmd gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${GPU_SA_EMAIL}" \
  --role="roles/logging.logWriter" \
  --condition=None
run_cmd gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${GPU_SA_EMAIL}" \
  --role="roles/monitoring.metricWriter" \
  --condition=None
# Least privilege: GPU worker ONLY accesses flash-studio-admin-password (NOT flash-studio-secret or GCS backup bucket)
run_cmd gcloud secrets add-iam-policy-binding "flash-studio-admin-password" \
  --project="$PROJECT_ID" \
  --member="serviceAccount:${GPU_SA_EMAIL}" \
  --role="roles/secretmanager.secretAccessor"

log_info "=== Step 2/5: Configure internal-only VPC firewall (tcp:${GPU_PORT} from flash-studio-gw only) ==="
if gcloud_exists compute firewall-rules describe flash-studio-allow-internal-gpu --project="$PROJECT_ID"; then
  run_cmd gcloud compute firewall-rules update flash-studio-allow-internal-gpu \
    --project="$PROJECT_ID" \
    --allow="tcp:${GPU_PORT}" \
    --source-tags="flash-studio-gw" \
    --target-tags="flash-studio-gpu"
else
  run_cmd gcloud compute firewall-rules create flash-studio-allow-internal-gpu \
    --project="$PROJECT_ID" \
    --direction=INGRESS \
    --priority=1000 \
    --network=default \
    --action=ALLOW \
    --rules="tcp:${GPU_PORT}" \
    --source-tags="flash-studio-gw" \
    --target-tags="flash-studio-gpu" \
    --description="Allow Flash Studio Gateway ONLY to reach Spot L4 inference server on internal VPC"
fi

log_info "=== Step 3/5: Optional Compute Engine Instance Schedule (Asia/Hong_Kong) ==="
if [[ "$GPU_ENABLE_SCHEDULE" == "true" ]]; then
  if gcloud_exists compute resource-policies describe "$SCHEDULE_POLICY_NAME" \
    --region="$GPU_REGION" \
    --project="$PROJECT_ID"; then
    log_info "Instance schedule ${SCHEDULE_POLICY_NAME} already exists in ${GPU_REGION}."
  else
    run_cmd gcloud compute resource-policies create instance-schedule "$SCHEDULE_POLICY_NAME" \
      --project="$PROJECT_ID" \
      --region="$GPU_REGION" \
      --description="Flash Studio Spot L4 working-hours schedule (Asia/Hong_Kong)" \
      --vm-start-schedule="$GPU_START_CRON" \
      --vm-stop-schedule="$GPU_STOP_CRON" \
      --timezone="Asia/Hong_Kong"
  fi
else
  log_info "GPU_ENABLE_SCHEDULE=false; skipping Compute Engine Instance Schedule."
fi

log_info "=== Step 4/5: Provision Spot NVIDIA L4 VM (${GPU_INSTANCE} in ${GPU_ZONE}) ==="
AGENT_BOOTSTRAP="$(mktemp)"
trap 'rm -f "$AGENT_BOOTSTRAP"' EXIT
cat >"$AGENT_BOOTSTRAP" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
mkdir -p /opt/flash-studio-l4
curl -fsS -H "Metadata-Flavor: Google" \
  "http://metadata.google.internal/computeMetadata/v1/instance/attributes/flash-l4-agent-script" \
  -o /opt/flash-studio-l4/l4-worker-agent.sh
chmod 755 /opt/flash-studio-l4/l4-worker-agent.sh
/opt/flash-studio-l4/l4-worker-agent.sh install-systemd
EOF

GPU_METADATA="flash-gateway-url=${GATEWAY_URL},flash-gpu-engine=${GPU_ENGINE},flash-gpu-model-id=${GPU_MODEL_ID},flash-gpu-model-source=${GPU_MODEL_SOURCE},flash-gpu-port=${GPU_PORT},flash-gpu-channel-name=${GPU_CHANNEL_NAME},install-nvidia-driver=True"

if gcloud_exists compute instances describe "$GPU_INSTANCE" --zone="$GPU_ZONE" --project="$PROJECT_ID"; then
  log_info "Spot L4 VM ${GPU_INSTANCE} already exists; updating metadata."
  run_cmd gcloud compute instances add-metadata "$GPU_INSTANCE" \
    --project="$PROJECT_ID" \
    --zone="$GPU_ZONE" \
    --metadata="$GPU_METADATA" \
    --metadata-from-file="startup-script=${AGENT_BOOTSTRAP},flash-l4-agent-script=${SCRIPT_DIR}/l4-worker-agent.sh"
else
  CREATE_ARGS=(
    gcloud compute instances create "$GPU_INSTANCE"
    --project="$PROJECT_ID"
    --zone="$GPU_ZONE"
    # g2-standard-8 bundles 1x NVIDIA L4 (24GB VRAM) natively in GCP
    --machine-type="$GPU_MACHINE_TYPE"
    --provisioning-model=SPOT
    --instance-termination-action=STOP
    --maintenance-policy=TERMINATE
    --service-account="$GPU_SA_EMAIL"
    --scopes="https://www.googleapis.com/auth/cloud-platform"
    --tags="flash-studio-gpu"
    --image-family="pytorch-latest-gpu"
    --image-project="deeplearning-platform-release"
    --boot-disk-size="${GPU_DISK_GB}GB"
    --boot-disk-type="pd-balanced"
    --metadata="$GPU_METADATA"
    --metadata-from-file="startup-script=${AGENT_BOOTSTRAP},flash-l4-agent-script=${SCRIPT_DIR}/l4-worker-agent.sh"
  )
  if [[ "$GPU_ENABLE_SCHEDULE" == "true" ]]; then
    CREATE_ARGS+=(--resource-policies="$SCHEDULE_POLICY_NAME")
  fi
  run_cmd "${CREATE_ARGS[@]}"
fi

log_info "=== Step 5/5: Summary ==="
log_info "Spot L4 worker ${GPU_INSTANCE} (${GPU_MACHINE_TYPE}, engine=${GPU_ENGINE}, model=${GPU_MODEL_ID}) provisioned."
log_info "  - Port ${GPU_PORT} is reachable ONLY from VPC instances tagged 'flash-studio-gw'."
log_info "  - On boot, l4-worker-agent.sh starts ${GPU_ENGINE} and registers/enables channel '${GPU_CHANNEL_NAME}' in ${GATEWAY_URL}."
log_info "  - On Spot preemption (SIGTERM/shutdown), ExecStop disables the channel cleanly while Gateway first-byte failover covers abrupt drops."
