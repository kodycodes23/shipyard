# Brimble Deployment Playground

Brimble is a local deployment orchestrator with 3 services:

- brimble-frontend: React/Vite dashboard
- brimble-backend: Express + Prisma (SQLite) deployment API
- caddy: single ingress/proxy for dashboard, API, and deployed apps

This guide is the exact "clone and run" flow.

## 1. Download And Install

Required:

1. Git
2. Docker Desktop (with Docker Compose)

Optional (only if you want to run backend outside Docker):

1. Node.js 20+
2. npm 10+

## 2. Clone

```bash
git clone <your-repo-url>
cd Brimble
```

## 3. Create Root .env (Compose Values)

Create a file named `.env` in the repository root (`Brimble/.env`) with:

```dotenv
# Public base URL used by backend for liveUrl generation
PUBLIC_BASE_URL=http://localhost

# Shared docker network name for brimble services + deployed app containers
DEPLOYMENT_DOCKER_NETWORK=brimble-compose-net
```

These values match the current project defaults and runtime assumptions.

## 4. (Optional) Create Backend .env

Only needed if you want to tune backend behavior.

Copy:

```bash
cp brimble-backend/.env.example brimble-backend/.env
```

Or on PowerShell:

```powershell
Copy-Item brimble-backend/.env.example brimble-backend/.env
```

Recommended values inside `brimble-backend/.env`:

```dotenv
PORT=4000
PUBLIC_BASE_URL=http://localhost
CADDY_ADMIN_URL=http://caddy:2019
APP_ROUTE_PREFIX=/app
DEPLOYMENT_DOCKER_NETWORK=brimble-compose-net

# Prefer host-style live URLs: http://<deployment-id>.localhost
DEPLOYMENT_PREFERRED_INGRESS=host
DEPLOYMENT_HOST_SUFFIX=.localhost

# Keep local state clean automatically
DEPLOYMENT_AUTOCLEANUP_ENABLED=true
DEPLOYMENT_AUTOCLEANUP_KEEP_COUNT=8

# Build guardrails
BUILD_TIMEOUT_MS=1200000
BUILD_HEARTBEAT_MS=30000
RAILPACK_BUILD_RETRIES=3
RAILPACK_BUILD_RETRY_DELAY_MS=15000
```

Notes:

- In Docker mode, backend uses `/usr/local/bin/railpack` from the image; no Windows `RAILPACK_BIN` path is required.
- If your network has strict TLS inspection and GHCR pulls fail, Brimble automatically falls back to static-site image build.

## 5. Run The Stack

From repo root:

```bash
docker compose up --build -d
```

Check containers:

```bash
docker compose ps
```

## 6. Open The App

Dashboard:

- http://localhost

Deployments API list:

- http://localhost/api/deployments

## 7. Deploy A Repo

In the dashboard, submit a Git URL (for example):

- https://github.com/kodycodes23/kody-portfolio.git

When status is running, open the `liveUrl` returned by API/UI.

Current preferred live URL format:

- http://<deployment-id>.localhost

Path route is still available for compatibility:

- http://localhost/app/<deployment-id>

If an app uses BrowserRouter without basename, the host-style URL is the correct one to avoid NotFound.

## 8. Useful Commands

Start/rebuild:

```bash
docker compose up --build -d
```

Tail backend logs:

```bash
docker compose logs -f backend
```

Stop stack:

```bash
docker compose down
```

Reset stack + volumes:

```bash
docker compose down -v
```

## 9. Troubleshooting

If `localhost` URLs do not open:

1. Confirm Docker Desktop is running.
2. Run `docker compose ps` and verify backend/frontend/caddy are all Up.
3. Re-run `docker compose up --build -d` from repo root.

If deployment reaches running but page is blank/NotFound:

1. Open the host-style live URL (`http://<id>.localhost`) instead of path-style URL.
2. Inspect deployment logs from dashboard or `/api/deployments/:id/logs`.

If you see TLS/certificate errors while pulling build images:

1. This environment is expected to hit GHCR TLS failures occasionally.
2. Brimble now falls back automatically to local static-site Docker build.

## 10. Architecture Summary

- Caddy is the single ingress on ports 80/443.
- Backend updates Caddy dynamically for deployment routes.
- Deployment state transitions: pending -> building -> deploying -> running/failed.
- Auto-cleanup prunes old deployment records/containers/images after each run.
