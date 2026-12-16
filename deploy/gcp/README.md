# Flash Studio — GCP Hong Kong (`asia-east2`) Deployment & Ops Suite

Production deployment scripts, Caddy SSE-safe reverse proxy configuration, WAL-consistent SQLite backup/restore automation, budget & uptime alerting, and optional Spot NVIDIA L4 self-hosted worker automation for Google Cloud Hong Kong (`asia-east2`).

For the step-by-step Chinese handbook tailored to non-technical operators / PMs, see [`docs/deploy/上线部署指南.md`](../../docs/deploy/上线部署指南.md).

## Architecture Overview

```
Client (CN / HK / TW / Global)
  │ HTTPS (443 / HTTP3 UDP 443)
  ▼
Caddy 2 (TLS Auto-ACME, flush_interval -1, 15m read/write timeout, 50MB max body)
  │ Internal Docker Bridge (flash-studio:3456 — NEVER published to 0.0.0.0)
  ▼
Flash Studio Gateway (Node 24 + SQLite WAL on /var/lib/flash-studio/data)
  ├── Upstream APIs (DeepSeek / OpenAI / Anthropic / Relays)
  ├── Optional Internal VPC (tcp:8000, tag flash-studio-gw → flash-studio-gpu)
  │     └── Spot g2-standard-8 (1× NVIDIA L4 24GB, llama-server / vLLM)
  └── Nightly WAL Backup (03:30 HKT) → gs://$BACKUP_BUCKET/sqlite/YYYY/MM/DD/
```

## Directory Inventory

| File | Purpose |
| :--- | :--- |
| `config.env.example` | Central configuration template (copy to git-ignored `config.env`) |
| `lib.sh` | Shared logging, `--dry-run`, idempotency, and CIDR safety helpers |
| `Caddyfile` | Production HTTPS Caddy config (SSE `flush_interval -1`, 50MB body, HSTS, log rotation) |
| `Caddyfile.local` | HTTP-only `:8080` Caddy config for local Docker Compose smoke tests |
| `docker-compose.prod.yml` | Production Compose stack (Caddy + internal-only `flash-studio:3456`) |
| `docker-compose.local-caddy.yml` | Local validation stack (`127.0.0.1:18080` → internal `flash-studio:3456`) |
| `01-provision-gateway.sh` | Idempotent GCP provisioner (APIs, static IP, firewall, SA, Secret Manager, GCS, daily snapshots, VM) |
| `vm-startup.sh` | Idempotent Ubuntu 24.04 VM bootstrap (Docker, logrotate, secrets `.env` `0600`, Compose, backup cron) |
| `nightly-backup.sh` | Runs WAL-safe `scripts/backup-db.mjs --gzip` in container and uploads + verifies in GCS |
| `restore-from-gcs.sh` | Downloads latest/specified backup from GCS; supports `--drill` (non-destructive) and live restore |
| `02-setup-budget-and-uptime.sh` | Creates `$100/mo` billing budget (50%/90%/100% alerts) + HTTPS `/health` uptime check & policy |
| `03-provision-spot-l4-worker.sh` | Provisions optional Spot `g2-standard-8` L4 worker + internal-only firewall + optional schedule |
| `l4-worker-agent.sh` | Systemd agent launching `llama-server`/`vLLM`, auto-registering channel, and draining on preemption |
| `04-latency-probe.sh` | Probes DNS / TCP / TLS / `/health` TTFB and optional `/v1/chat/completions` streaming TTFT |
| `99-teardown.sh` | Safe `--confirm-project` teardown (preserves GCS backups & final disk snapshot by default) |

## Quick Start

```bash
# 1. Copy and edit configuration (never commit config.env)
cp deploy/gcp/config.env.example deploy/gcp/config.env

# 2. Dry-run preview before touching GCP
deploy/gcp/01-provision-gateway.sh --dry-run
deploy/gcp/02-setup-budget-and-uptime.sh --dry-run

# 3. Provision Gateway in asia-east2 (Hong Kong)
deploy/gcp/01-provision-gateway.sh

# 4. Point your DNS A record to the reserved static IP, then set up budget & uptime alerts
deploy/gcp/02-setup-budget-and-uptime.sh

# 5. Probe end-to-end latency & /health
deploy/gcp/04-latency-probe.sh

# 6. (Optional) Provision internal Spot NVIDIA L4 Qwen worker
deploy/gcp/03-provision-spot-l4-worker.sh --dry-run
deploy/gcp/03-provision-spot-l4-worker.sh
```

## Local Caddy + Flash Studio Smoke Test

```bash
docker compose -f deploy/gcp/docker-compose.local-caddy.yml up -d --build
curl -fsS http://127.0.0.1:18080/health
docker compose -f deploy/gcp/docker-compose.local-caddy.yml down -v
```

## Local WAL-Safe Backup & Restore Commands

```bash
# Online WAL-consistent snapshot (safe while Flash Studio is serving traffic)
npm run backup -- --gzip --keep-days 30

# Verified restore (verifies SHA-256, integrity_check, user_version, and ledger zero-sum)
npm run restore -- --from ./backups/<file>.db.gz --db ./data/flash-studio.db
```
