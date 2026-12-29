# Self-Hosting Guide

This guide covers deploying TrafficPulse in production environments using Docker Compose, Kubernetes, or direct bare-metal / VM instances.

## Quickstart with Docker Compose

TrafficPulse provides a production-ready `docker-compose.yml` including the dashboard application, PostgreSQL 16 database, and optional Redis rate-limiting service.

### 1. Clone and Configure

```bash
git clone https://github.com/amalrn98/TrafficPulse.git
cd TrafficPulse

# Copy environment configuration
cp .env.example .env
```

### 2. Configure Environment Variables

Edit `.env` and set real values. The app refuses admin and metrics access while the example placeholders are in place.
```ini
POSTGRES_PASSWORD="<openssl rand -hex 24>"
REDIS_PASSWORD="<openssl rand -hex 24>"
ADMIN_API_KEY="<openssl rand -hex 32>"
METRICS_AUTH_TOKEN="<openssl rand -hex 32>"
API_KEY_SALT="<openssl rand -hex 32>"   # required in production (hex only for Compose URLs)
RETENTION_DAYS=90
```
`docker-compose.yml` builds `DATABASE_URL` and `REDIS_URL` from `POSTGRES_PASSWORD` and `REDIS_PASSWORD`, so you do not set them yourself.

**Proxy trust.** Compose binds the app to `127.0.0.1:3000`. Run a TLS reverse proxy in front of it and set
`TRUST_PROXY=true` only then (and `TRUSTED_PROXY_HOPS` if more than one proxy is in the chain).
Never set `TRUST_PROXY=true` while port 3000 is reachable directly. Clients could spoof their IP
and bypass per-IP rate limiting.

### 3. Launch Services

```bash
docker compose up -d
```

The `db-init` job creates the tables (`npm run db:push:postgres --workspace=@trafficpulse/dashboard`) before the app starts. Verify:
```bash
docker compose ps
curl http://localhost:3000/api/health
```

## Production Architecture Recommendations

For high-throughput deployments (>= 1,000 requests / sec):
1. **Reverse Proxy / Ingress**: Place Nginx, Traefik, or Cloudflare in front of the dashboard for SSL termination.
2. **Database**: Use managed PostgreSQL (AWS RDS, GCP Cloud SQL, or Neon) with `pgBouncer` connection pooling.
3. **Redis**: Enable `REDIS_URL` in `.env` for multi-instance distributed rate limiting.
4. **Data Retention**: The built-in retention job purges records older than `RETENTION_DAYS` (default 90). Schedule pruning via cron:
```bash
# Nightly retention cleanup at 02:00 UTC
0 2 * * * curl -X POST http://localhost:3000/api/v1/admin/retention/prune -H "Authorization: Bearer $ADMIN_API_KEY"
```

## Access: Roles, Tokens and SSO

`ADMIN_API_KEY` is the break-glass key. For daily use create tokens with a role (DEC-042):

```bash
curl -X POST https://dash.example.com/api/v1/admin/tokens -H "Authorization: Bearer $ADMIN_API_KEY" \
  -H "Content-Type: application/json" -d '{"name":"grafana","role":"viewer","siteIds":["<siteId>"],"expiresInDays":90}'
```

The response holds the token once. Revoke with `DELETE /api/v1/admin/tokens?id=...`. `GET /api/v1/admin/audit` lists changes made through the admin API. A token can be pasted into the dashboard's key box.

For SSO, put an identity-aware proxy in front of the dashboard and let it forward a signed JWT:

- **Cloudflare Access**: `SSO_JWKS_URL=https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`, `SSO_ISSUER=https://<team>.cloudflareaccess.com`, `SSO_AUDIENCE=<application AUD tag>`. The header is the default. Access tokens carry the email but not groups, so map by `email:` or `domain:`.
- **oauth2-proxy**: run it with `--pass-authorization-header`, then `SSO_JWT_HEADER=authorization`, `SSO_JWKS_URL` and `SSO_ISSUER` from your provider, `SSO_AUDIENCE=<client id>`.

Then set `SSO_ROLE_MAP`, for example `domain:corp.example=viewer,group:tp-analysts=analyst,email:ops@corp.example=admin`. Make sure the dashboard port is reachable only through the proxy. A forged JWT fails the signature check anyway, but the proxy is what makes people sign in.

## Queue Mode and ClickHouse (optional)

Both are off by default. Redis 6.2 or later is required for the shared nonce table and the queue.

- **Queue**: set `REDIS_URL`, `INGEST_MODE=queue` and `INGEST_WORKER=true` on at least one server process. A process with `INGEST_WORKER=true` reads jobs. Processes without it only add them. Run extra workers by starting more processes with the same Redis. Jobs wait in Redis with the visitor's unmasked IP, so protect Redis (password, `rediss://`, private network) and read the queue section of [PRIVACY.md](PRIVACY.md) first. Failed jobs end in the `tp:ingest:dead` stream.
- **ClickHouse**: set `CLICKHOUSE_URL` (and user and password). The table and its retention TTL are created and updated at startup. Dashboard reads still use the main database.

## Warehouse Exports (optional)

Off by default. Analysts can download events with `GET /api/v1/export/events`. For an hourly upload to S3, R2, GCS or MinIO, set `EXPORT_WORKER=true` and the `EXPORT_S3_*` settings on one process, give the key write access to the bucket prefix only, and add a lifecycle rule to the bucket. Run `db:push` once for the `ExportCursor` table. See [EXPORTS.md](EXPORTS.md).

## Alerts (optional)

Off by default. Set `ALERT_WORKER=true` on one process, optionally `ALERT_WEBHOOK_SECRET`, run `db:push` once for the `AlertRule` table, and create rules with `POST /api/v1/admin/alerts`. See [ALERTS.md](ALERTS.md).

## Kubernetes Deployment

Pre-configured Kubernetes manifests are provided in `deploy/kubernetes/trafficpulse.yaml` (it creates the `trafficpulse` namespace).
Create the `trafficpulse-env` secret first (DATABASE_URL, ADMIN_API_KEY, METRICS_AUTH_TOKEN, API_KEY_SALT, ...), and run
`prisma db push` once against the database (for example from a CI job using the image's builder stage).
The metrics endpoint requires `Authorization: Bearer $METRICS_AUTH_TOKEN`, so configure your Prometheus scrape job with it.

```bash
kubectl apply -f deploy/kubernetes/trafficpulse.yaml
```

The manifest configures:
- Horizontal Pod Autoscaler (HPA) targeting 70% CPU utilization.
- Distinct liveness (`/api/health/liveness`) and readiness (`/api/health`) probes.
- Read-only root filesystem with ephemeral `/tmp` volume.
- Non-root user (UID 1001) security context.

## Backups and Recovery

To back up your PostgreSQL analytics data:
```bash
docker compose exec postgres pg_dump -U trafficpulse trafficpulse > backup_$(date +%Y%m%d).sql
```

To restore from a backup:
```bash
cat backup.sql | docker compose exec -T postgres psql -U trafficpulse trafficpulse
```

