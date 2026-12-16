#!/usr/bin/env bash
# ==============================================================================
# vm-startup.sh — Idempotent Ubuntu 24.04 Bootstrap for Flash Studio Gateway VM
#
# Runs automatically via GCE startup-script metadata (or manually as root).
# Supports `--dry-run` for local verification without modifying the host.
# ==============================================================================

set -euo pipefail

DRY_RUN="${DRY_RUN:-false}"
APP_DIR="/opt/flash-studio"
DATA_DIR="/var/lib/flash-studio/data"
CADDY_LOG_DIR="/var/log/caddy"
SEPARATE_DATA_DEV="/dev/disk/by-id/google-flash-studio-data"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      DRY_RUN="true"
      shift
      ;;
    -h|--help)
      printf 'Usage: vm-startup.sh [--dry-run]\n'
      exit 0
      ;;
    *)
      printf '[ERROR] Unknown option: %s\n' "$1" >&2
      exit 1
      ;;
  esac
done

log_info() {
  printf '[vm-startup] %s %s\n' "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" "$*"
}

exec_cmd() {
  if [[ "$DRY_RUN" == "true" ]]; then
    local rendered=""
    local arg
    for arg in "$@"; do
      rendered+="$(printf '%q ' "$arg")"
    done
    printf '[DRY-RUN] %s\n' "${rendered% }"
    return 0
  fi
  "$@"
}

get_metadata() {
  local key="$1"
  local fallback="${2:-}"
  if [[ "$DRY_RUN" == "true" ]]; then
    printf '%s\n' "$fallback"
    return 0
  fi
  local value=""
  value="$(curl -fsS -H "Metadata-Flavor: Google" \
    "http://metadata.google.internal/computeMetadata/v1/instance/attributes/${key}" 2>/dev/null || true)"
  if [[ -n "$value" ]]; then
    printf '%s\n' "$value"
  else
    printf '%s\n' "$fallback"
  fi
}

get_project_id() {
  if [[ "$DRY_RUN" == "true" ]]; then
    printf '%s\n' "${PROJECT_ID:-dry-run-project}"
    return 0
  fi
  curl -fsS -H "Metadata-Flavor: Google" \
    "http://metadata.google.internal/computeMetadata/v1/project/project-id"
}

PROJECT_ID="$(get_project_id)"
DOMAIN="$(get_metadata "flash-domain" "${DOMAIN:-api.example.com}")"
ACME_EMAIL="$(get_metadata "flash-acme-email" "${ACME_EMAIL:-ops@example.com}")"
BACKUP_BUCKET="$(get_metadata "flash-backup-bucket" "${BACKUP_BUCKET:-flash-studio-backups}")"
REPO_URL="$(get_metadata "flash-repo-url" "${REPO_URL:-https://github.com/your-org/flash-studio.git}")"
REPO_BRANCH="$(get_metadata "flash-repo-branch" "${REPO_BRANCH:-main}")"

log_info "Starting Flash Studio Gateway bootstrap (project=${PROJECT_ID}, domain=${DOMAIN})"

# 1. Mount optional separate data disk if attached, and ensure data dir owned by uid 1000 (node)
exec_cmd mkdir -p "$DATA_DIR" "$CADDY_LOG_DIR"
if [[ "$DRY_RUN" != "true" && -b "$SEPARATE_DATA_DEV" ]]; then
  if ! blkid "$SEPARATE_DATA_DEV" >/dev/null 2>&1; then
    log_info "Formatting separate data disk ${SEPARATE_DATA_DEV} as ext4"
    mkfs.ext4 -m 0 -E lazy_itable_init=0,lazy_journal_init=0,discard "$SEPARATE_DATA_DEV"
  fi
  if ! mountpoint -q "$DATA_DIR"; then
    mount -o discard,defaults "$SEPARATE_DATA_DEV" "$DATA_DIR"
  fi
  if ! grep -q "$SEPARATE_DATA_DEV" /etc/fstab; then
    printf '%s %s ext4 discard,defaults,nofail 0 2\n' "$SEPARATE_DATA_DEV" "$DATA_DIR" >> /etc/fstab
  fi
fi
exec_cmd chown -R 1000:1000 "$DATA_DIR"
exec_cmd chmod 750 "$DATA_DIR"

# 2. Install base packages, Docker Engine + Compose plugin, and Google Cloud CLI (idempotent)
if [[ "$DRY_RUN" == "true" ]] || ! command -v docker >/dev/null 2>&1; then
  log_info "Installing Docker Engine and Compose plugin"
  exec_cmd apt-get update -y
  exec_cmd apt-get install -y ca-certificates curl gnupg git jq logrotate cron
  if [[ "$DRY_RUN" != "true" ]]; then
    install -m 0755 -d /etc/apt/keyrings
    if [[ ! -f /etc/apt/keyrings/docker.asc ]]; then
      curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
      chmod a+r /etc/apt/keyrings/docker.asc
    fi
    # shellcheck disable=SC1091
    source /etc/os-release
    printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu %s stable\n' \
      "$(dpkg --print-architecture)" "${VERSION_CODENAME}" \
      > /etc/apt/sources.list.d/docker.list
    apt-get update -y
    apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
    systemctl enable --now docker
  fi
else
  log_info "Docker is already installed."
  if [[ "$DRY_RUN" != "true" ]] && { ! command -v jq >/dev/null 2>&1 || ! command -v git >/dev/null 2>&1; }; then
    apt-get update -y
    apt-get install -y ca-certificates curl gnupg git jq logrotate cron
  fi
fi

# 3. Configure logrotate for Flash Studio & Caddy logs
log_info "Writing /etc/logrotate.d/flash-studio"
if [[ "$DRY_RUN" == "true" ]]; then
  printf '[DRY-RUN] write /etc/logrotate.d/flash-studio\n'
else
  cat > /etc/logrotate.d/flash-studio <<'EOF'
/var/log/flash-studio/*.log /var/log/caddy/*.log {
    daily
    rotate 14
    compress
    delaycompress
    missingok
    notifempty
    copytruncate
}
EOF
  mkdir -p /var/log/flash-studio
fi

# 4. Clone or fast-forward repository into /opt/flash-studio
if [[ "$DRY_RUN" == "true" ]]; then
  exec_cmd git clone --branch "$REPO_BRANCH" "$REPO_URL" "$APP_DIR"
elif [[ -d "${APP_DIR}/.git" ]]; then
  log_info "Updating existing repository in ${APP_DIR}"
  git -C "$APP_DIR" fetch origin "$REPO_BRANCH"
  git -C "$APP_DIR" checkout "$REPO_BRANCH"
  git -C "$APP_DIR" pull --ff-only origin "$REPO_BRANCH"
else
  log_info "Cloning ${REPO_URL} (${REPO_BRANCH}) into ${APP_DIR}"
  git clone --branch "$REPO_BRANCH" "$REPO_URL" "$APP_DIR"
fi

# 5. Fetch secrets from Secret Manager and write /opt/flash-studio/.env with 0600 BEFORE writing secrets
log_info "Fetching secrets from Secret Manager into ${APP_DIR}/.env"
if [[ "$DRY_RUN" == "true" ]]; then
  printf '[DRY-RUN] gcloud secrets versions access latest --secret=flash-studio-admin-password --project=%s\n' "$PROJECT_ID"
  printf '[DRY-RUN] gcloud secrets versions access latest --secret=flash-studio-secret --project=%s\n' "$PROJECT_ID"
  printf '[DRY-RUN] install -m 600 /dev/null %s/.env && write secrets\n' "$APP_DIR"
else
  ADMIN_PASSWORD="$(gcloud secrets versions access latest \
    --secret=flash-studio-admin-password \
    --project="$PROJECT_ID")"
  APP_SECRET="$(gcloud secrets versions access latest \
    --secret=flash-studio-secret \
    --project="$PROJECT_ID")"

  (
    umask 077
    env_tmp="$(mktemp "${APP_DIR}/.env.tmp.XXXXXX")"
    chmod 600 "$env_tmp"
    cat > "$env_tmp" <<EOF
NODE_ENV=production
HOST=0.0.0.0
PORT=3456
DATA_DIR=/app/data
TRUST_PROXY=true
MAX_BODY_MB=50
DOMAIN=${DOMAIN}
ACME_EMAIL=${ACME_EMAIL}
BACKUP_BUCKET=${BACKUP_BUCKET}
FLASH_STUDIO_ADMIN_PASSWORD=${ADMIN_PASSWORD}
FLASH_STUDIO_SECRET=${APP_SECRET}
EOF
    mv -f "$env_tmp" "${APP_DIR}/.env"
    chmod 600 "${APP_DIR}/.env"
  )
  unset ADMIN_PASSWORD APP_SECRET
fi

# 6. Build and launch production Docker Compose stack (Flash Studio + Caddy)
log_info "Starting Docker Compose production stack"
exec_cmd docker compose -f "${APP_DIR}/deploy/gcp/docker-compose.prod.yml" up -d --build --remove-orphans

# 7. Install nightly WAL-consistent SQLite backup cron job (03:30 HKT = 19:30 UTC)
log_info "Installing /etc/cron.d/flash-studio-backup (03:30 Asia/Hong_Kong)"
if [[ "$DRY_RUN" == "true" ]]; then
  printf '[DRY-RUN] write /etc/cron.d/flash-studio-backup\n'
else
  chmod +x "${APP_DIR}/deploy/gcp/nightly-backup.sh" "${APP_DIR}/deploy/gcp/restore-from-gcs.sh"
  cat > /etc/cron.d/flash-studio-backup <<EOF
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/sbin:/bin:/usr/sbin:/usr/bin
CRON_TZ=Asia/Hong_Kong
30 3 * * * root BACKUP_BUCKET=${BACKUP_BUCKET} ${APP_DIR}/deploy/gcp/nightly-backup.sh >> /var/log/flash-studio/backup.log 2>&1
EOF
  chmod 644 /etc/cron.d/flash-studio-backup
fi

log_info "Flash Studio Gateway bootstrap finished successfully."
