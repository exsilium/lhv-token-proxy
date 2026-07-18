# lhv-token-proxy

A small self-hosted service that sits between [Odysseus](https://odysseus.io) and the LHV Bank REST
API (`https://api.lhv.ai`). It holds one long-lived **refresh token per account**, silently
exchanges it for short-lived access tokens, and injects a fresh `Authorization: Bearer` on every
upstream call — so your Odysseus integrations never expire mid-session.

Designed to run as a service inside your existing Odysseus Docker Compose stack, reachable by other
containers over the internal Docker network.

Built on **Deno** using the native `Deno.serve` HTTP server (no web framework), so the whole proxy
is a couple of small, dependency-light files that are trivially unit-tested.

## Why this exists

- LHV access tokens live ~15 minutes (`expires_in: 899`), so a direct Odysseus REST integration dies
  every 15 minutes and needs a manual re-paste.
- LHV **rotates the refresh token on every refresh** — a new `refresh_token` is returned each time.
  The proxy **persists** the rotated token so the chain continues on its own.
- Odysseus stores a stable, never-expiring **proxy key** you invent. The real refresh token lives
  only in the proxy's config, so rotation is transparent to every integration.

## How it works

Each account context gets a **proxy key** — a long random string you invent (NOT the LHV token). The
proxy holds a config map: `proxy_key → { refresh_token, label }`. On each request it reads the
caller's key, looks up the matching context, and uses that context's refresh token to mint/serve an
access token. Each context keeps its own cached access token + expiry and its own rotating refresh
token, persisted back to `accounts.json` on every refresh.

```
Odysseus integration "LHV - Personal"  --X-Proxy-Key: key_AAA-->  ┐
Odysseus integration "LHV - Business"  --X-Proxy-Key: key_BBB-->  ├─ proxy
Odysseus integration "LHV - Family"    --X-Proxy-Key: key_CCC-->  ┘

key_AAA → refresh_token_A → access_token_A ─┐
key_BBB → refresh_token_B → access_token_B  ├──►  api.lhv.ai (per-context bearer)
key_CCC → refresh_token_C → access_token_C ─┘
```

Odysseus can pass the key two interchangeable ways (both supported):

1. `X-Proxy-Key: <key>` header (recommended).
2. `Authorization: Bearer <key>` — if the integration UI only lets you set a bearer token. The proxy
   treats the incoming bearer as a lookup key and replaces it with the real LHV access token before
   forwarding upstream.

## Repository layout

```
lhv-token-proxy/
├─ main.ts                # thin wrapper: env, load/persist accounts, Deno.serve
├─ handler.ts             # pure request-handling logic, split out for unit tests
├─ main_test.ts           # deno test suite (no live tokens)
├─ deno.json              # tasks + pinned imports + fmt/lint config
├─ accounts.example.json  # sample account-context config (committed)
├─ config/                # GIT-IGNORED dir holding your real, writable accounts.json
│  └─ accounts.json       # your real config (GIT-IGNORED — holds rotating refresh tokens)
├─ Dockerfile
├─ compose.yaml           # standalone; or paste the service into your Odysseus stack
├─ .env.example           # committed sample
├─ .env                   # your real env (GIT-IGNORED)
├─ .gitignore
├─ .dockerignore
├─ .github/workflows/ci.yml  # CI: fmt + lint + type-check + tests
├─ .github/workflows/publish.yml  # builds + pushes the public GHCR image
└─ README.md
```

Low-risk, non-secret settings (port, host names) live in `.env`; the **secret refresh tokens** live
in `config/accounts.json`. Because LHV rotates the refresh token on every refresh, that file must be
**writable** so the proxy can persist the new token. It is mounted as a writable directory
(`./config` → `/config`) so the proxy can write atomically (temp file + rename).

## Configuration

### `config/accounts.json`

Copy `accounts.example.json` to `config/accounts.json` and fill in the real refresh tokens:

```bash
mkdir -p config
cp accounts.example.json config/accounts.json
```

The **top-level keys** are your invented proxy keys (what Odysseus sends). Generate strong ones,
e.g. `openssl rand -hex 24`. The proxy overwrites each `refresh_token` in place as LHV rotates it —
that's expected.

### `.env`

```bash
cp .env.example .env
```

| Variable                 | Default                            | Purpose                                                                                                                                 |
| ------------------------ | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                   | `8080`                             | Port the proxy listens on.                                                                                                              |
| `LHV_AUTH_URL`           | `https://auth.lhv.ai/oauth2/token` | OAuth token endpoint.                                                                                                                   |
| `LHV_API_BASE`           | `https://api.lhv.ai`               | Upstream data host.                                                                                                                     |
| `LHV_CLIENT_ID`          | `api-access`                       | Required `client_id` on the token call.                                                                                                 |
| `ACCOUNTS_PATH`          | `/config/accounts.json`            | Path to the accounts config.                                                                                                            |
| `NTFY_URL`               | _(empty)_                          | Optional [ntfy](https://ntfy.sh) topic URL for re-login alerts.                                                                         |
| `KEEPALIVE_INTERVAL_SEC` | `432000` (5 days)                  | Proactively refresh a context idle this long so its refresh token never lapses. `0` disables.                                           |
| `DEBUG`                  | _(empty)_                          | Set to `1` (or `LOG_LEVEL=debug`) to log one structured line per request/response/token event to the container console. Off by default. |

## Running

### Local (Deno)

```bash
deno task dev
```

### Docker (standalone)

```bash
docker build -t lhv-token-proxy:local .
docker compose up
```

The standalone `compose.yaml` publishes `127.0.0.1:8080` for local `curl` testing.

### Inside the Odysseus stack (production)

The proxy is published as a **public container image** on the GitHub Container Registry, so you do
**not** need to clone this repository into your Odysseus tree. Pulling a prebuilt image keeps the
Odysseus repository clean — nothing new shows up in its `git status`:

```bash
docker pull ghcr.io/exsilium/lhv-token-proxy:latest
```

> Pin a specific version tag (e.g. `ghcr.io/exsilium/lhv-token-proxy:v1.0.0`) instead of `latest`
> for reproducible deploys. Images are multi-arch (`linux/amd64` + `linux/arm64`).

#### 1. Add the service to Odysseus `docker-compose.yml`

Add this block to your existing Odysseus `docker-compose.yml` under `services:` and **drop any
`ports:` block** — Odysseus reaches the proxy by service name over the internal network, so nothing
needs to be published to the host:

```yaml
lhv-token-proxy:
  image: ghcr.io/exsilium/lhv-token-proxy:latest
  environment:
    - ACCOUNTS_PATH=/config/accounts.json
    # Optional overrides (see .env.example for all of them):
    # - NTFY_URL=https://ntfy.sh/your-topic
    # - KEEPALIVE_INTERVAL_SEC=432000
  volumes:
    # Host dir OUTSIDE the Odysseus repo tree → keeps Odysseus git status clean.
    - ../lhv-token-proxy-config:/config
  restart: unless-stopped
  networks:
    - default # same network Odysseus containers share
```

The Odysseus app container then reaches it at `http://lhv-token-proxy:8080`. The proxy must be on
the **same Docker network** as the container that runs `api_call`; if your stack uses a named
network, add the proxy to that network instead of `default`.

Because the published image already bakes in sensible defaults (auth/API hosts, `client_id`, port),
the only thing you must supply is the account config below. There is no `.env` file to manage on the
Odysseus side — pass any overrides inline via `environment:`.

#### 2. Place `accounts.json` so it does NOT touch the Odysseus repo

`accounts.json` holds your live, rotating refresh tokens and must be **writable** by the proxy. Keep
it **outside** the Odysseus repository so it never appears as an untracked/modified file there. The
compose block above bind-mounts `../lhv-token-proxy-config`, a directory **beside** the Odysseus
repo (compose bind paths are relative to the compose file's directory, so `../` lands one level up,
outside the tree). Create and seed it once:

```bash
# Run from the Odysseus repo root (where docker-compose.yml lives):
mkdir -p ../lhv-token-proxy-config
cat > ../lhv-token-proxy-config/accounts.json <<'JSON'
{
  "REPLACE_WITH_A_STRONG_KEY": {
    "refresh_token": "PASTE_REFRESH_TOKEN_HERE",
    "label": "Account A"
  }
}
JSON
chmod 600 ../lhv-token-proxy-config/accounts.json
```

The top-level keys are the proxy keys **you invent** (generate strong ones, e.g.
`openssl rand -hex 24`) and paste into each Odysseus integration. The proxy overwrites each
`refresh_token` in place as LHV rotates it — that's expected, which is why the mount is writable.

**Two alternative placements** if a sibling directory doesn't suit your host:

- **Named Docker volume** — fully outside any repo, managed by Docker. Swap the `volumes:` entry for
  `lhv-token-proxy-config:/config` and declare it under a top-level `volumes:` key. Editing tokens
  later means `docker cp` or `docker exec` rather than a plain text edit, so this is best when the
  chain rarely breaks.
- **Absolute host path** — e.g. `/srv/lhv-token-proxy/config:/config` or
  `${HOME}/lhv-token-proxy/config:/config`. Clean and easy to edit, but the path is
  machine-specific.

> Avoid putting the config **inside** the Odysseus repo. If you must, add its path to the Odysseus
> `.gitignore` — but that edits a tracked file, which the placements above avoid.

#### Alternative: build from source

If you prefer to build locally instead of pulling the image, clone this repo next to your Odysseus
stack and swap `image:` for a build context — see the standalone `compose.yaml` for the `build:` /
`env_file:` form.

## Wiring the Odysseus integrations

For each LHV account, create one REST integration in Odysseus:

| Field                        | Value                                                         |
| ---------------------------- | ------------------------------------------------------------- |
| Base URL                     | `http://lhv-token-proxy:8080`                                 |
| Auth header                  | `X-Proxy-Key: <that account's key from accounts.json>`        |
| (or) `Authorization: Bearer` | `<that account's key>` — if the UI only offers a bearer field |
| Existing LHV bearer          | **remove it** — the proxy owns upstream auth now              |

Then call endpoints exactly as before; path and query pass through untouched:

```
GET http://lhv-token-proxy:8080/api/v1/accounts
GET http://lhv-token-proxy:8080/api/v1/accounts/{iban}/transactions?dateFrom=...&dateTo=...&page=0&size=100
```

## Endpoints

- `GET /health` — unauthenticated; reports context labels and token freshness (no tokens, no keys).
- Everything else — authenticated by proxy key, forwarded to `api.lhv.ai` with a fresh bearer.

## Debugging

By default the proxy is quiet: it only logs startup, account loads, and errors. When something looks
wrong (e.g. a client reports a truncated or empty body), enable structured request logging:

```yaml
environment:
  - DEBUG=1
```

Or locally: `DEBUG=1 deno task dev`. With it on, every request emits compact, greppable lines to the
container console (`docker logs -f lhv-token-proxy`):

```
2026-07-18T13:26:00.000Z [debug] request method=GET path=/api/v1/accounts/EE.../statement query=?dateFrom=2026-07-01&dateTo=2026-07-15 label=Personal
2026-07-18T13:26:00.412Z [debug] response label=Personal path=/api/v1/accounts/EE.../statement status=200 contentType=application/json upstreamContentLength=48213 bytes=48213 durationMs=412
2026-07-18T13:26:00.000Z [debug] token_refreshed label=Personal expiresInSec=899 rotated=true
```

The lines never contain proxy keys, refresh tokens, or access tokens — only non-secret metadata
(labels, paths, status, sizes, timings). The `bytes` field is the **exact size of the body the proxy
returns**, measured after buffering the full upstream response.

### "The response is truncated" — is it the proxy?

**Almost certainly not.** The proxy is a pure passthrough: it forwards the upstream body
**unchanged** and does **no** pagination, filtering, or size-capping of its own. It has no
`_truncated` flag and no response-size limit anywhere in its code. If a client (e.g. an Odysseus
tool/integration) reports a truncated body or invents a `_truncated: true` marker, that limit is
being applied **on the caller side**, not here.

To confirm, turn on `DEBUG=1` and compare the `bytes=` value the proxy logs against what the caller
received:

- If the proxy logged the full `bytes` (e.g. `bytes=48213`) but the caller only saw the header/first
  lines, the truncation is in the caller's tool layer — raise its response-size limit, request a
  narrower date range, or use server-side paging (`page`/`size`) on the LHV endpoint.
- If the proxy's `bytes` itself is small, the upstream (`api.lhv.ai`) returned a short body — check
  the endpoint, the required `dateFrom`/`dateTo` params, and the `status`.

You can also reproduce the raw upstream size directly, bypassing the client, to see the true
payload:

```bash
curl -s -H "X-Proxy-Key: <key>" \
  "http://lhv-token-proxy:8080/api/v1/accounts/<iban>/statement?dateFrom=2026-07-01&dateTo=2026-07-15" \
  | wc -c
```

## Refresh-token chain & recovery

Because LHV rotates the refresh token on every refresh, the proxy persists each new RT back to
`accounts.json`. As long as the proxy refreshes at least once within a refresh token's lifetime, the
chain continues on its own — no routine manual step.

### Proactive keep-alive

LHV expires an **unused** refresh token after a fixed window (~30 days). A proxy that sees little or
no traffic could let that window lapse and break the chain. To prevent this, the proxy runs a
background keep-alive that refreshes any context which has been **idle longer than
`KEEPALIVE_INTERVAL_SEC`** (default 5 days) — rotating and persisting its refresh token so the chain
stays alive with zero inbound requests. Live traffic counts as activity, so a busy account is never
refreshed redundantly. The sweep also surfaces an already-broken chain promptly (it fires the
`invalid_grant` alert without waiting for the next real query). Set `KEEPALIVE_INTERVAL_SEC=0` to
disable it and fall back to purely on-demand refreshing.

A browser re-login becomes necessary only when the chain breaks (proxy down longer than an RT's
lifetime, an absolute session cap, or an otherwise invalidated RT). The proxy then returns
`502 upstream_auth_failed` with `invalid_grant` for that account. Recovery:

1. Log in to that account via the browser and copy the new `refresh_token`.
2. Edit `config/accounts.json` → replace that context's `refresh_token`.
3. Reload without downtime: `docker kill --signal=HUP lhv-token-proxy` (the SIGHUP handler re-reads
   `accounts.json`). Or `docker compose restart lhv-token-proxy`.

### Optional push alert

Set `NTFY_URL` in `.env` to your topic URL; the proxy POSTs an alert there when it sees
`invalid_grant` or when a token persist fails.

## Development

```bash
deno task test    # hermetic: no network, no fs, no secrets
deno task check   # fmt --check + lint + type-check + tests
```

The whole request/branching logic lives in `handler.ts` as pure-ish functions with injected `fetch`,
`now()`, `persist()` and `alert()`, so tests use fakes and need no network, clock, or files. CI
(`.github/workflows/ci.yml`) runs fmt, lint, type-check, tests, and a Docker build sanity check on
every push/PR — with zero secrets and zero network access.

### Published image

`.github/workflows/publish.yml` builds a multi-arch (`amd64` + `arm64`) image and pushes it to
`ghcr.io/exsilium/lhv-token-proxy` on every push to `master` (tagged `latest`) and on `v*` git tags
(tagged with the matching semver). This is the public image the Odysseus stack pulls — see
[Inside the Odysseus stack](#inside-the-odysseus-stack-production).

## Security notes

- `config/accounts.json` holds live, rotating refresh tokens — git-ignored; keep it `chmod 600` and
  the `config/` dir owned/writable by the proxy user. Never commit it.
- The mount is writable (required for RT rotation) — a deliberate trade-off. Keep the dir
  permissions tight and the proxy internal.
- The proxy is read-only scoped (`accounts:read transactions:read`) — a leak can read
  balances/transactions but cannot move money.
- `Deno.serve` binds `0.0.0.0` inside the container; isolation comes from publishing no host port in
  production (or binding only `127.0.0.1` in local testing).
- `/health` is unauthenticated by design and exposes only non-secret labels + token freshness.
- Proxy keys are bearer-equivalent — treat them like passwords.
