#!/usr/bin/env bash
# ==============================================================================
# 02-setup-budget-and-uptime.sh — Cloud Billing Budget + HTTPS Uptime Alerting
#
# Creates / reconciles:
#   1. Cloud Monitoring Email Notification Channel
#   2. Cloud Billing Budget ($MONTHLY_BUDGET_USD) with 50% / 90% / 100% actual &
#      forecasted spend alerts
#   3. HTTPS Uptime Check on https://$DOMAIN/health (HTTP 2xx + `"status":"ok"`)
#   4. Alerting Policy firing when >= 2 global probe regions fail
# ==============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=deploy/gcp/lib.sh
source "${SCRIPT_DIR}/lib.sh"

CONFIG_PATH=""

usage() {
  cat <<'EOF'
Usage: deploy/gcp/02-setup-budget-and-uptime.sh [options]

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
  BILLING_ACCOUNT_ID \
  DOMAIN \
  MONTHLY_BUDGET_USD \
  ALERT_EMAIL

CHANNEL_DISPLAY_NAME="Flash Studio Ops Email (${ALERT_EMAIL})"
BUDGET_DISPLAY_NAME="Flash Studio Monthly Budget (\$${MONTHLY_BUDGET_USD})"
UPTIME_DISPLAY_NAME="Flash Studio Health (${DOMAIN})"
POLICY_DISPLAY_NAME="Flash Studio Uptime Alert (${DOMAIN})"

POLICY_FILE="$(mktemp)"
trap 'rm -f "$POLICY_FILE"' EXIT

log_info "=== Step 1/4: Resolve project number & create Email Notification Channel ==="
PROJECT_NUMBER="<PROJECT_NUMBER>"
if [[ "$DRY_RUN" != "true" ]]; then
  PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
fi

CHANNEL_NAME="projects/${PROJECT_ID}/notificationChannels/<EMAIL_CHANNEL_ID>"
EXISTING_CHANNEL=""
if [[ "$DRY_RUN" != "true" ]]; then
  EXISTING_CHANNEL="$(gcloud monitoring channels list \
    --project="$PROJECT_ID" \
    --filter="type=\"email\" AND labels.email_address=\"${ALERT_EMAIL}\"" \
    --format="value(name)" \
    --limit=1 || true)"
fi

if [[ -n "$EXISTING_CHANNEL" ]]; then
  CHANNEL_NAME="$EXISTING_CHANNEL"
  log_info "Reusing existing email notification channel: ${CHANNEL_NAME}"
else
  if [[ "$DRY_RUN" == "true" ]]; then
    run_cmd gcloud monitoring channels create \
      --project="$PROJECT_ID" \
      --display-name="$CHANNEL_DISPLAY_NAME" \
      --type=email \
      --channel-labels="email_address=${ALERT_EMAIL}"
  else
    CHANNEL_NAME="$(gcloud monitoring channels create \
      --project="$PROJECT_ID" \
      --display-name="$CHANNEL_DISPLAY_NAME" \
      --type=email \
      --channel-labels="email_address=${ALERT_EMAIL}" \
      --format='value(name)')"
    log_info "Created email notification channel: ${CHANNEL_NAME}"
  fi
fi

log_info "=== Step 2/4: Create \$${MONTHLY_BUDGET_USD}/mo Cloud Billing Budget (50% / 90% / 100%) ==="
EXISTING_BUDGET=""
if [[ "$DRY_RUN" != "true" ]]; then
  EXISTING_BUDGET="$(gcloud billing budgets list \
    --billing-account="$BILLING_ACCOUNT_ID" \
    --filter="displayName=\"${BUDGET_DISPLAY_NAME}\"" \
    --format="value(name)" \
    --limit=1 || true)"
fi

if [[ -n "$EXISTING_BUDGET" ]]; then
  log_info "Billing budget already exists: ${EXISTING_BUDGET}"
else
  run_cmd gcloud billing budgets create \
    --billing-account="$BILLING_ACCOUNT_ID" \
    --display-name="$BUDGET_DISPLAY_NAME" \
    --budget-amount="${MONTHLY_BUDGET_USD}USD" \
    --filter-projects="projects/${PROJECT_NUMBER}" \
    --credit-types-treatment="include-all-credits" \
    --threshold-rule="percent=0.5,basis=current-spend" \
    --threshold-rule="percent=0.9,basis=current-spend" \
    --threshold-rule="percent=1.0,basis=current-spend" \
    --threshold-rule="percent=0.5,basis=forecasted-spend" \
    --threshold-rule="percent=0.9,basis=forecasted-spend" \
    --threshold-rule="percent=1.0,basis=forecasted-spend" \
    --notifications-rule-monitoring-notification-channels="$CHANNEL_NAME" \
    --notifications-rule-disable-default-iam-recipients=false
fi

log_info "=== Step 3/4: Create Cloud Monitoring HTTPS Uptime Check (https://${DOMAIN}/health) ==="
UPTIME_FULL_NAME="projects/${PROJECT_ID}/uptimeCheckConfigs/<UPTIME_CHECK_ID>"
UPTIME_CHECK_ID="<UPTIME_CHECK_ID>"
EXISTING_UPTIME=""
if [[ "$DRY_RUN" != "true" ]]; then
  EXISTING_UPTIME="$(gcloud monitoring uptime list-configs \
    --project="$PROJECT_ID" \
    --filter="displayName=\"${UPTIME_DISPLAY_NAME}\"" \
    --format="value(name)" \
    --limit=1 || true)"
fi

if [[ -n "$EXISTING_UPTIME" ]]; then
  UPTIME_FULL_NAME="$EXISTING_UPTIME"
  UPTIME_CHECK_ID="${UPTIME_FULL_NAME##*/}"
  log_info "Reusing existing uptime check: ${UPTIME_FULL_NAME}"
else
  if [[ "$DRY_RUN" == "true" ]]; then
    run_cmd gcloud monitoring uptime create "$UPTIME_DISPLAY_NAME" \
      --project="$PROJECT_ID" \
      --resource-type="uptime-url" \
      --resource-labels="host=${DOMAIN},project_id=${PROJECT_ID}" \
      --protocol="https" \
      --port=443 \
      --path="/health" \
      --period=1 \
      --timeout=10 \
      --validate-ssl=true \
      --status-classes="2xx" \
      --matcher-content='"status":"ok"' \
      --matcher-type="contains-string"
  else
    UPTIME_FULL_NAME="$(gcloud monitoring uptime create "$UPTIME_DISPLAY_NAME" \
      --project="$PROJECT_ID" \
      --resource-type="uptime-url" \
      --resource-labels="host=${DOMAIN},project_id=${PROJECT_ID}" \
      --protocol="https" \
      --port=443 \
      --path="/health" \
      --period=1 \
      --timeout=10 \
      --validate-ssl=true \
      --status-classes="2xx" \
      --matcher-content='"status":"ok"' \
      --matcher-type="contains-string" \
      --format='value(name)')"
    UPTIME_CHECK_ID="${UPTIME_FULL_NAME##*/}"
    log_info "Created uptime check: ${UPTIME_FULL_NAME} (check_id=${UPTIME_CHECK_ID})"
  fi
fi

log_info "=== Step 4/4: Create Uptime Alerting Policy (>= 2 failed probe regions) ==="
cat >"$POLICY_FILE" <<EOF
{
  "displayName": "${POLICY_DISPLAY_NAME}",
  "combiner": "OR",
  "enabled": true,
  "documentation": {
    "content": "Flash Studio HTTPS /health check failed from 2 or more Google Cloud monitoring regions. Run deploy/gcp/04-latency-probe.sh and inspect docker logs on ${DOMAIN}.",
    "mimeType": "text/markdown"
  },
  "notificationChannels": [
    "${CHANNEL_NAME}"
  ],
  "conditions": [
    {
      "displayName": "Uptime check failed in >= 2 regions",
      "conditionThreshold": {
        "filter": "metric.type=\"monitoring.googleapis.com/uptime_check/check_passed\" AND resource.type=\"uptime_url\" AND metric.label.check_id=\"${UPTIME_CHECK_ID}\"",
        "aggregations": [
          {
            "alignmentPeriod": "300s",
            "perSeriesAligner": "ALIGN_NEXT_OLDER",
            "crossSeriesReducer": "REDUCE_COUNT_FALSE",
            "groupByFields": [
              "resource.label.project_id",
              "resource.label.host"
            ]
          }
        ],
        "comparison": "COMPARISON_GT",
        "thresholdValue": 1,
        "duration": "60s",
        "trigger": {
          "count": 1
        }
      }
    }
  ]
}
EOF

EXISTING_POLICY=""
if [[ "$DRY_RUN" != "true" ]]; then
  EXISTING_POLICY="$(gcloud monitoring policies list \
    --project="$PROJECT_ID" \
    --filter="displayName=\"${POLICY_DISPLAY_NAME}\"" \
    --format="value(name)" \
    --limit=1 || true)"
fi

if [[ -n "$EXISTING_POLICY" ]]; then
  log_info "Alerting policy already exists: ${EXISTING_POLICY}"
else
  run_cmd gcloud monitoring policies create \
    --project="$PROJECT_ID" \
    --policy-from-file="$POLICY_FILE"
fi

log_info "Budget (\$${MONTHLY_BUDGET_USD} @ 50%/90%/100%) and HTTPS uptime alerting configured!"
