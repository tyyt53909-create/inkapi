#!/usr/bin/env bash
# ==============================================================================
# l4-worker-agent.sh — Spot NVIDIA L4 Inference Runner + Auto-Register / Drain
#
# Modes:
#   install-systemd  Installs & starts flash-studio-l4.service (with ExecStop drain)
#   run              Starts llama-server or vLLM on :8000, waits for /v1/models,
#                    registers/enables self_hosted channel in Flash Studio Gateway,
#                    and drains gracefully on SIGTERM / Spot preemption
#   register         Registers/updates the channel in Gateway without launching engine
#   drain            Calls PATCH /api/channels/:id {"enabled":false} for zero-drop drain
#
# Supports `--dry-run` for local verification without network or GPU access.
# ==============================================================================

set -euo pipefail

DRY_RUN="${DRY_RUN:-false}"
ACTION="run"
STATE_DIR="/var/lib/flash-studio-l4"
CHANNEL_ID_FILE="${STATE_DIR}/channel.id"
_CLEANUP_FILES=()

cleanup_temp_files() {
  local f
  for f in "${_CLEANUP_FILES[@]:-}"; do
    if [[ -n "$f" && -f "$f" ]]; then
      rm -f "$f"
    fi
  done
}
trap cleanup_temp_files EXIT

make_cookie_jar() {
  local jar=""
  jar="$(umask 077 && mktemp)"
  chmod 600 "$jar"
  _CLEANUP_FILES+=("$jar")
  printf '%s\n' "$jar"
}

usage() {
  cat <<'EOF'
Usage: deploy/gcp/l4-worker-agent.sh [install-systemd|run|register|drain] [--dry-run]

Options:
  --dry-run   Print planned actions without starting models or calling Gateway API
  -h, --help  Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    install-systemd|run|register|drain)
      ACTION="$1"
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
      printf '[l4-agent] ERROR: Unknown argument: %s\n' "$1" >&2
      usage
      exit 1
      ;;
  esac
done

log_info() {
  printf '[l4-agent] %s %s\n' "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" "$*"
}

log_err() {
  printf '[l4-agent] ERROR %s %s\n' "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" "$*" >&2
}

get_meta() {
  local path="$1"
  local fallback="${2:-}"
  if [[ "$DRY_RUN" == "true" ]]; then
    printf '%s\n' "$fallback"
    return 0
  fi
  local value=""
  value="$(curl -fsS -H "Metadata-Flavor: Google" \
    "http://metadata.google.internal/computeMetadata/v1/${path}" 2>/dev/null || true)"
  if [[ -n "$value" ]]; then
    printf '%s\n' "$value"
  else
    printf '%s\n' "$fallback"
  fi
}

PROJECT_ID="${PROJECT_ID:-$(get_meta "project/project-id" "dry-run-project")}"
INTERNAL_IP="${INTERNAL_IP:-$(get_meta "instance/network-interfaces/0/ip" "10.170.0.20")}"
GATEWAY_URL="${GATEWAY_URL:-$(get_meta "instance/attributes/flash-gateway-url" "https://api.example.com")}"
GATEWAY_URL="${GATEWAY_URL%/}"
GPU_ENGINE="${GPU_ENGINE:-$(get_meta "instance/attributes/flash-gpu-engine" "llamacpp")}"
GPU_MODEL_ID="${GPU_MODEL_ID:-$(get_meta "instance/attributes/flash-gpu-model-id" "qwen4-35b-a3b")}"
GPU_MODEL_SOURCE="${GPU_MODEL_SOURCE:-$(get_meta "instance/attributes/flash-gpu-model-source" "Qwen/Qwen3-30B-A3B-GGUF")}"
GPU_PORT="${GPU_PORT:-$(get_meta "instance/attributes/flash-gpu-port" "8000")}"
GPU_CHANNEL_NAME="${GPU_CHANNEL_NAME:-$(get_meta "instance/attributes/flash-gpu-channel-name" "HK Spot L4 Qwen")}"

# Extract scheme://host[:port] as Origin header for Flash Studio CSRF guard
extract_origin() {
  local url="$1"
  printf '%s\n' "$url" | sed -E 's#^(https?://[^/]+).*#\1#'
}
GATEWAY_ORIGIN="$(extract_origin "$GATEWAY_URL")"
WORKER_BASE_URL="http://${INTERNAL_IP}:${GPU_PORT}/v1"

fetch_admin_password() {
  if [[ -n "${FLASH_STUDIO_ADMIN_PASSWORD:-}" ]]; then
    printf '%s' "$FLASH_STUDIO_ADMIN_PASSWORD"
    return 0
  fi
  if [[ "$DRY_RUN" == "true" ]]; then
    printf '%s' "<REDACTED_ADMIN_PASSWORD>"
    return 0
  fi
  gcloud secrets versions access latest \
    --secret="flash-studio-admin-password" \
    --project="$PROJECT_ID"
}

gateway_login() {
  local cookie_jar="$1"
  local admin_pw=""
  admin_pw="$(fetch_admin_password)"
  if [[ "$DRY_RUN" == "true" ]]; then
    unset admin_pw
    printf '[DRY-RUN] POST %s/api/auth/login (Origin: %s, username=admin)\n' "$GATEWAY_URL" "$GATEWAY_ORIGIN"
    return 0
  fi
  # Pipe JSON via stdin (--data-binary @-) and feed secret via printf builtin so password NEVER appears in ps aux
  printf '%s' "$admin_pw" \
    | jq -Rsc '{username: "admin", password: .}' \
    | curl -fsS -c "$cookie_jar" -X POST "${GATEWAY_URL}/api/auth/login" \
      -H "Content-Type: application/json" \
      -H "Origin: ${GATEWAY_ORIGIN}" \
      --data-binary @- >/dev/null
  unset admin_pw
}

register_channel() {
  log_info "Registering/updating self_hosted channel '${GPU_CHANNEL_NAME}' -> ${WORKER_BASE_URL}"
  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[DRY-RUN] POST %s/api/auth/login (Origin: %s)\n' "$GATEWAY_URL" "$GATEWAY_ORIGIN"
    printf '[DRY-RUN] GET  %s/api/channels -> find name=%s\n' "$GATEWAY_URL" "$GPU_CHANNEL_NAME"
    printf '[DRY-RUN] POST/PATCH %s/api/channels (sourceType=self_hosted, engineType=%s, concurrencyMode=auto, baseUrl=%s, enabled=true)\n' \
      "$GATEWAY_URL" "$GPU_ENGINE" "$WORKER_BASE_URL"
    return 0
  fi

  mkdir -p "$STATE_DIR"
  local cookie_jar=""
  cookie_jar="$(make_cookie_jar)"

  gateway_login "$cookie_jar"

  local channels_json=""
  channels_json="$(curl -fsS -b "$cookie_jar" "${GATEWAY_URL}/api/channels")"
  local existing_id=""
  existing_id="$(jq -r --arg name "$GPU_CHANNEL_NAME" '[.channels[]? | select(.name == $name) | .id][0] // empty' <<< "$channels_json")"

  local preset="$GPU_ENGINE"
  if [[ "$preset" != "llamacpp" && "$preset" != "vllm" ]]; then
    preset="custom"
  fi

  if [[ -n "$existing_id" ]]; then
    local patch_payload=""
    patch_payload="$(jq -nc \
      --arg baseUrl "$WORKER_BASE_URL" \
      --arg engine "$GPU_ENGINE" \
      --arg model "$GPU_MODEL_ID" \
      '{
        baseUrl: $baseUrl,
        sourceType: "self_hosted",
        engineType: $engine,
        concurrencyMode: "auto",
        upstreamModel: $model,
        modelPatterns: [$model],
        enabled: true
      }')"
    curl -fsS -b "$cookie_jar" -X PATCH "${GATEWAY_URL}/api/channels/${existing_id}" \
      -H "Content-Type: application/json" \
      -H "Origin: ${GATEWAY_ORIGIN}" \
      --data "$patch_payload" >/dev/null
    printf '%s\n' "$existing_id" > "$CHANNEL_ID_FILE"
    log_info "Updated existing channel ${existing_id} (enabled=true, baseUrl=${WORKER_BASE_URL})."
  else
    local create_payload=""
    create_payload="$(jq -nc \
      --arg name "$GPU_CHANNEL_NAME" \
      --arg preset "$preset" \
      --arg baseUrl "$WORKER_BASE_URL" \
      --arg engine "$GPU_ENGINE" \
      --arg model "$GPU_MODEL_ID" \
      '{
        name: $name,
        providerPreset: $preset,
        baseUrl: $baseUrl,
        authType: "none",
        apiKey: "",
        upstreamModel: $model,
        modelPatterns: [$model],
        protocols: ["openai-chat"],
        sourceType: "self_hosted",
        engineType: $engine,
        concurrencyMode: "auto",
        tier: 1,
        weight: 100,
        maxConcurrency: 8,
        enabled: true,
        notes: "Managed automatically by l4-worker-agent.sh on GCP Spot L4"
      }')"
    local create_resp=""
    create_resp="$(curl -fsS -b "$cookie_jar" -X POST "${GATEWAY_URL}/api/channels" \
      -H "Content-Type: application/json" \
      -H "Origin: ${GATEWAY_ORIGIN}" \
      --data-binary "$create_payload")"
    local created_id=""
    created_id="$(jq -r '.channel.id // .id // empty' <<< "$create_resp")"
    if [[ -n "$created_id" ]]; then
      printf '%s\n' "$created_id" > "$CHANNEL_ID_FILE"
      log_info "Created self_hosted channel ${created_id} (${GPU_CHANNEL_NAME})."
    else
      log_info "Created self_hosted channel '${GPU_CHANNEL_NAME}'."
    fi
  fi
  rm -f "$cookie_jar"
}

drain_channel() {
  log_info "Draining Spot L4 channel '${GPU_CHANNEL_NAME}' (enabled=false) before termination"
  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[DRY-RUN] POST  %s/api/auth/login (Origin: %s)\n' "$GATEWAY_URL" "$GATEWAY_ORIGIN"
    printf '[DRY-RUN] PATCH %s/api/channels/<channel-id> {"enabled":false}\n' "$GATEWAY_URL"
    return 0
  fi

  local cookie_jar=""
  cookie_jar="$(make_cookie_jar)"

  gateway_login "$cookie_jar"

  local channel_id=""
  if [[ -f "$CHANNEL_ID_FILE" ]]; then
    channel_id="$(cat "$CHANNEL_ID_FILE")"
  fi
  if [[ -z "$channel_id" ]]; then
    local channels_json=""
    channels_json="$(curl -fsS -b "$cookie_jar" "${GATEWAY_URL}/api/channels" || true)"
    if [[ -n "$channels_json" ]]; then
      channel_id="$(jq -r --arg name "$GPU_CHANNEL_NAME" '[.channels[]? | select(.name == $name) | .id][0] // empty' <<< "$channels_json" || true)"
    fi
  fi

  if [[ -z "$channel_id" ]]; then
    rm -f "$cookie_jar"
    log_info "No registered channel found for '${GPU_CHANNEL_NAME}'; skipping drain."
    return 0
  fi

  curl -fsS -b "$cookie_jar" -X PATCH "${GATEWAY_URL}/api/channels/${channel_id}" \
    -H "Content-Type: application/json" \
    -H "Origin: ${GATEWAY_ORIGIN}" \
    --data-binary '{"enabled":false}' >/dev/null || true
  rm -f "$cookie_jar"
  log_info "Channel ${channel_id} marked enabled=false for zero-drop drain."
}

install_systemd() {
  local unit_path="/etc/systemd/system/flash-studio-l4.service"
  log_info "Installing systemd unit ${unit_path}"
  if [[ "$DRY_RUN" == "true" ]]; then
    printf '[DRY-RUN] write %s (ExecStart=l4-worker-agent.sh run, ExecStop=l4-worker-agent.sh drain)\n' "$unit_path"
    printf '[DRY-RUN] systemctl daemon-reload && systemctl enable --now flash-studio-l4.service\n'
    return 0
  fi

  cat >"$unit_path" <<'EOF'
[Unit]
Description=Flash Studio Spot L4 Inference Worker & Auto-Registration Agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/opt/flash-studio-l4/l4-worker-agent.sh run
ExecStop=/opt/flash-studio-l4/l4-worker-agent.sh drain
TimeoutStopSec=25
Restart=on-failure
RestartSec=10

[Install]
WantedBy=multi-user.target
EOF

  systemctl daemon-reload
  systemctl enable --now flash-studio-l4.service
}

run_worker() {
  log_info "Starting inference engine=${GPU_ENGINE} model=${GPU_MODEL_ID} (${GPU_MODEL_SOURCE}) on 0.0.0.0:${GPU_PORT}"
  if [[ "$DRY_RUN" == "true" ]]; then
    if [[ "$GPU_ENGINE" == "vllm" ]]; then
      printf '[DRY-RUN] vllm serve %q --served-model-name %q --host 0.0.0.0 --port %q --enable-prefix-caching --gpu-memory-utilization 0.90\n' \
        "$GPU_MODEL_SOURCE" "$GPU_MODEL_ID" "$GPU_PORT"
    else
      printf '[DRY-RUN] llama-server -hf %q --alias %q --host 0.0.0.0 --port %q --n-gpu-layers 99 --ctx-size 32768 --parallel 4 --metrics\n' \
        "$GPU_MODEL_SOURCE" "$GPU_MODEL_ID" "$GPU_PORT"
    fi
    printf '[DRY-RUN] wait for http://127.0.0.1:%s/v1/models\n' "$GPU_PORT"
    register_channel
    return 0
  fi

  local engine_pid=""
  on_preempt() {
    log_info "Received termination/preemption signal; initiating graceful drain..."
    drain_channel || true
    if [[ -n "$engine_pid" ]] && kill -0 "$engine_pid" 2>/dev/null; then
      kill -TERM "$engine_pid" || true
      wait "$engine_pid" || true
    fi
    exit 0
  }
  trap on_preempt SIGTERM SIGINT

  if [[ "$GPU_ENGINE" == "vllm" ]]; then
    vllm serve "$GPU_MODEL_SOURCE" \
      --served-model-name "$GPU_MODEL_ID" \
      --host 0.0.0.0 \
      --port "$GPU_PORT" \
      --enable-prefix-caching \
      --gpu-memory-utilization 0.90 &
    engine_pid=$!
  else
    llama-server \
      -hf "$GPU_MODEL_SOURCE" \
      --alias "$GPU_MODEL_ID" \
      --host 0.0.0.0 \
      --port "$GPU_PORT" \
      --n-gpu-layers 99 \
      --ctx-size 32768 \
      --parallel 4 \
      --metrics &
    engine_pid=$!
  fi

  log_info "Waiting for local http://127.0.0.1:${GPU_PORT}/v1/models to become ready..."
  local ready="false"
  for _ in $(seq 1 180); do
    if ! kill -0 "$engine_pid" 2>/dev/null; then
      log_err "Inference engine exited prematurely during startup."
      exit 1
    fi
    if curl -fsS "http://127.0.0.1:${GPU_PORT}/v1/models" >/dev/null 2>&1; then
      ready="true"
      break
    fi
    sleep 2
  done

  if [[ "$ready" != "true" ]]; then
    log_err "Timed out waiting for inference engine /v1/models."
    kill -TERM "$engine_pid" || true
    exit 1
  fi

  register_channel
  wait "$engine_pid"
}

case "$ACTION" in
  install-systemd)
    install_systemd
    ;;
  register)
    register_channel
    ;;
  drain)
    drain_channel
    ;;
  run)
    run_worker
    ;;
esac
