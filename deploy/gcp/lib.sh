#!/usr/bin/env bash
# Shared helper library for Flash Studio GCP deployment scripts.
# Sourced by scripts in deploy/gcp/*.sh.

set -euo pipefail

DRY_RUN="${DRY_RUN:-false}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

log_info() {
  printf '[INFO]  %s %s\n' "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" "$*"
}

log_warn() {
  printf '[WARN]  %s %s\n' "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" "$*" >&2
}

log_err() {
  printf '[ERROR] %s %s\n' "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" "$*" >&2
}

load_config() {
  local requested_path="${1:-}"
  local default_config="${SCRIPT_DIR}/config.env"
  local example_config="${SCRIPT_DIR}/config.env.example"
  local target=""

  if [[ -n "$requested_path" ]]; then
    target="$requested_path"
  elif [[ -f "$default_config" ]]; then
    target="$default_config"
  elif [[ "$DRY_RUN" == "true" && -f "$example_config" ]]; then
    log_warn "config.env not found; using config.env.example for --dry-run preview."
    target="$example_config"
  else
    log_err "Configuration file not found: ${default_config}"
    log_err "Copy deploy/gcp/config.env.example to deploy/gcp/config.env and fill in your values."
    return 1
  fi

  if [[ ! -f "$target" ]]; then
    log_err "Specified configuration file does not exist: ${target}"
    return 1
  fi

  # shellcheck disable=SC1090
  source "$target"
  log_info "Loaded config: ${target}"
}

require_vars() {
  local missing=0
  local var_name
  for var_name in "$@"; do
    if [[ -z "${!var_name:-}" ]]; then
      log_err "Required variable is unset or empty: ${var_name}"
      missing=1
    fi
  done
  if [[ "$missing" -ne 0 ]]; then
    return 1
  fi
}

require_cmd() {
  local cmd="$1"
  if [[ "$DRY_RUN" == "true" ]]; then
    return 0
  fi
  if ! command -v "$cmd" >/dev/null 2>&1; then
    log_err "Required command not found in PATH: ${cmd}"
    return 1
  fi
}

run_cmd() {
  local rendered=""
  local arg
  for arg in "$@"; do
    rendered+="$(printf '%q ' "$arg")"
  done
  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[DRY-RUN] %s\n' "${rendered% }"
    return 0
  fi
  log_info "Exec: ${rendered% }"
  "$@"
}

# Print a secret-piped command without ever echoing the secret value.
run_secret_pipe() {
  local secret_value="$1"
  shift
  local rendered=""
  local arg
  for arg in "$@"; do
    rendered+="$(printf '%q ' "$arg")"
  done
  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[DRY-RUN] printf "%%s" "<REDACTED_SECRET>" | %s\n' "${rendered% }"
    return 0
  fi
  log_info "Exec (stdin secret redacted): ${rendered% }"
  printf '%s' "$secret_value" | "$@"
}

# Check if a gcloud resource exists. In --dry-run mode, returns 1 so creation steps are previewed.
gcloud_exists() {
  if [[ "$DRY_RUN" == "true" ]]; then
    return 1
  fi
  gcloud "$@" >/dev/null 2>&1
}

validate_ssh_cidrs() {
  local cidrs="$1"
  local normalized="${cidrs//[[:space:]]/}"
  if [[ -z "$normalized" ]]; then
    log_err "ADMIN_SSH_CIDRS must not be empty. Use 35.235.240.0/20 (GCP IAP) or your static IP CIDR."
    return 1
  fi
  if [[ ",${normalized}," == *",0.0.0.0/0,"* || ",${normalized}," == *",::/0,"* ]]; then
    log_err "Refusing insecure ADMIN_SSH_CIDRS (${cidrs}): 0.0.0.0/0 and ::/0 are forbidden."
    return 1
  fi
}

derive_region_from_zone() {
  local target_zone="$1"
  printf '%s\n' "${target_zone%-*}"
}
