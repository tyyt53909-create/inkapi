#!/usr/bin/env bash
# ==============================================================================
# 04-latency-probe.sh — DNS / TCP / TLS / /health TTFB & Optional Chat TTFT Probe
#
# Probes https://$DOMAIN from your local network (Mainland China, HK, Macau, TW,
# or overseas) and prints a structured latency breakdown + network tier guidance.
# ==============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=deploy/gcp/lib.sh
source "${SCRIPT_DIR}/lib.sh"

CONFIG_PATH=""
TARGET_URL=""
SAMPLES=5
API_KEY="${FLASH_API_KEY:-}"
CHAT_MODEL="${FLASH_PROBE_MODEL:-deepseek-v4.1-flash}"
RUN_CHAT_PROBE="false"

usage() {
  cat <<'EOF'
Usage: deploy/gcp/04-latency-probe.sh [options]

Options:
  --config <path>    Path to config.env (default: deploy/gcp/config.env)
  --url <https://..> Override target base URL (default: https://$DOMAIN)
  --samples <N>      Number of /health probe samples (default: 5)
  --chat             Also measure /v1/chat/completions streaming TTFT (requires --api-key or FLASH_API_KEY)
  --api-key <key>    Flash Studio API key for optional --chat streaming TTFT probe
  --model <name>     Model name for --chat probe (default: deepseek-v4.1-flash)
  --dry-run          Preview probe targets without issuing network requests
  -h, --help         Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --config)
      CONFIG_PATH="${2:-}"
      shift 2
      ;;
    --url)
      TARGET_URL="${2:-}"
      shift 2
      ;;
    --samples)
      SAMPLES="${2:-5}"
      shift 2
      ;;
    --chat)
      RUN_CHAT_PROBE="true"
      shift
      ;;
    --api-key)
      API_KEY="${2:-}"
      RUN_CHAT_PROBE="true"
      shift 2
      ;;
    --model)
      CHAT_MODEL="${2:-}"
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

if [[ -z "$TARGET_URL" ]]; then
  load_config "$CONFIG_PATH"
  require_vars DOMAIN
  TARGET_URL="https://${DOMAIN}"
fi
TARGET_URL="${TARGET_URL%/}"
HOST_ONLY="$(printf '%s\n' "$TARGET_URL" | sed -E 's#^https?://([^/:]+).*#\1#')"

require_cmd curl

if [[ "$DRY_RUN" == "true" ]]; then
  log_info "Dry-run latency probe target: ${TARGET_URL}/health (${SAMPLES} samples, host=${HOST_ONLY})"
  run_cmd curl -sS -o /dev/null \
    -w 'http=%{http_code} dns=%{time_namelookup}s tcp=%{time_connect}s tls=%{time_appconnect}s ttfb=%{time_starttransfer}s total=%{time_total}s\n' \
    "${TARGET_URL}/health"
  if [[ "$RUN_CHAT_PROBE" == "true" ]]; then
    log_info "Dry-run would also probe streaming TTFT at ${TARGET_URL}/v1/chat/completions (model=${CHAT_MODEL})"
  fi
  exit 0
fi

log_info "Probing ${TARGET_URL}/health (${SAMPLES} samples)..."
RESOLVED_IP="unresolved"
if command -v dig >/dev/null 2>&1; then
  DIG_OUT="$(dig +short A "$HOST_ONLY" || true)"
  RESOLVED_IP="${DIG_OUT%%$'\n'*}"
elif command -v python3 >/dev/null 2>&1; then
  RESOLVED_IP="$(python3 -c 'import socket,sys; print(socket.gethostbyname(sys.argv[1]))' "$HOST_ONLY" 2>/dev/null || true)"
fi
printf '\nTarget: %s (Resolved IP: %s)\n' "$TARGET_URL" "${RESOLVED_IP:-unresolved}"
printf '%-8s %-6s %-10s %-10s %-10s %-10s %-10s\n' "Sample" "HTTP" "DNS(ms)" "TCP(ms)" "TLS(ms)" "TTFB(ms)" "Total(ms)"
printf '%-8s %-6s %-10s %-10s %-10s %-10s %-10s\n' "------" "----" "-------" "-------" "-------" "--------" "---------"

TTFB_LIST=()
FAIL_COUNT=0

for i in $(seq 1 "$SAMPLES"); do
  METRICS="$(curl -sS --max-time 15 -o /dev/null \
    -w '%{http_code} %{time_namelookup} %{time_connect} %{time_appconnect} %{time_starttransfer} %{time_total}' \
    "${TARGET_URL}/health" || printf '000 0 0 0 0 0')"
  read -r HTTP_CODE T_DNS T_TCP T_TLS T_TTFB T_TOTAL <<< "$METRICS"

  DNS_MS="$(awk -v v="$T_DNS" 'BEGIN { printf "%.1f", v*1000 }')"
  TCP_MS="$(awk -v a="$T_TCP" -v b="$T_DNS" 'BEGIN { printf "%.1f", (a-b)*1000 }')"
  TLS_MS="$(awk -v a="$T_TLS" -v b="$T_TCP" 'BEGIN { d=(a-b)*1000; printf "%.1f", (d<0?0:d) }')"
  TTFB_MS="$(awk -v v="$T_TTFB" 'BEGIN { printf "%.1f", v*1000 }')"
  TOTAL_MS="$(awk -v v="$T_TOTAL" 'BEGIN { printf "%.1f", v*1000 }')"

  printf '%-8s %-6s %-10s %-10s %-10s %-10s %-10s\n' "#${i}" "$HTTP_CODE" "$DNS_MS" "$TCP_MS" "$TLS_MS" "$TTFB_MS" "$TOTAL_MS"

  if [[ "$HTTP_CODE" == "200" ]]; then
    TTFB_LIST+=("$TTFB_MS")
  else
    FAIL_COUNT=$((FAIL_COUNT + 1))
  fi
done

if [[ "${#TTFB_LIST[@]}" -gt 0 ]]; then
  SORTED_TTFB="$(printf '%s\n' "${TTFB_LIST[@]}" | sort -n)"
  COUNT="${#TTFB_LIST[@]}"
  P50_IDX=$(( (COUNT + 1) / 2 ))
  P95_IDX=$(( (COUNT * 95 + 99) / 100 ))
  P50_MS="$(printf '%s\n' "$SORTED_TTFB" | sed -n "${P50_IDX}p")"
  P95_MS="$(printf '%s\n' "$SORTED_TTFB" | sed -n "${P95_IDX}p")"
  printf '\nSummary: %d/%d succeeded | /health TTFB P50 = %s ms | P95 = %s ms\n' \
    "$COUNT" "$SAMPLES" "$P50_MS" "$P95_MS"
else
  log_err "All ${SAMPLES} /health probes failed!"
fi

if [[ "$RUN_CHAT_PROBE" == "true" ]]; then
  if [[ -z "$API_KEY" ]]; then
    log_warn "--chat requested without --api-key or FLASH_API_KEY; skipping /v1/chat/completions probe."
  else
    log_info "Running optional streaming TTFT probe on ${TARGET_URL}/v1/chat/completions (model=${CHAT_MODEL})..."
    CURL_CFG="$(umask 077 && mktemp)"
    chmod 600 "$CURL_CFG"
    trap 'rm -f "$CURL_CFG"' EXIT
    ESCAPED_KEY="${API_KEY//\\/\\\\}"
    ESCAPED_KEY="${ESCAPED_KEY//\"/\\\"}"
    printf 'header = "Authorization: Bearer %s"\n' "$ESCAPED_KEY" > "$CURL_CFG"
    unset ESCAPED_KEY API_KEY

    CHAT_PAYLOAD="{\"model\":\"${CHAT_MODEL}\",\"stream\":true,\"max_tokens\":16,\"messages\":[{\"role\":\"user\",\"content\":\"Reply OK\"}]}"
    CHAT_METRICS="$(printf '%s' "$CHAT_PAYLOAD" | curl -sS --no-buffer --max-time 30 -o /dev/null \
      -X POST "${TARGET_URL}/v1/chat/completions" \
      -K "$CURL_CFG" \
      -H "Content-Type: application/json" \
      -w '%{http_code} %{time_starttransfer} %{time_total}' \
      --data-binary @- || printf '000 0 0')"
    rm -f "$CURL_CFG"
    read -r CHAT_HTTP CHAT_TTFB CHAT_TOTAL <<< "$CHAT_METRICS"
    CHAT_TTFB_MS="$(awk -v v="$CHAT_TTFB" 'BEGIN { printf "%.1f", v*1000 }')"
    CHAT_TOTAL_MS="$(awk -v v="$CHAT_TOTAL" 'BEGIN { printf "%.1f", v*1000 }')"
    printf 'Streaming Chat Probe: HTTP %s | First-byte TTFT = %s ms | Total = %s ms\n' \
      "$CHAT_HTTP" "$CHAT_TTFB_MS" "$CHAT_TOTAL_MS"
  fi
fi

cat <<'EOF'

=== Network Tier & Regional Latency Guidance (Asia-East2 Hong Kong) ===
- HK / Macau / Shenzhen / Guangzhou : Typical /health TTFB 15–60 ms (GCP Premium Tier).
- East / North Mainland China       : Typical /health TTFB 60–160 ms; keep GCP Network Tier = PREMIUM
                                      to reduce evening peak packet loss vs Standard Tier.
- Taiwan / Singapore / Japan        : Typical /health TTFB 30–90 ms.
- DNS / CDN reminder                : If using Cloudflare DNS, keep the record on "DNS only" (gray cloud)
                                      so Cloudflare does not buffer SSE streams or add extra mainland hops.
EOF

if [[ "$FAIL_COUNT" -gt 0 ]]; then
  exit 1
fi
