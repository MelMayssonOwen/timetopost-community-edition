# TimeToPost Community Edition

A self-hosted post scheduler. Connect your accounts, write a post, pick a time and a time zone, and the worker publishes it. You see what was sent, what failed and why.

It is the posting core of [TimeToPost](https://timetopost.co/?utm_source=github&utm_medium=selfhost&utm_campaign=community_edition&utm_content=readme_intro), packaged to run on your own server with Docker.

- Schedule posts to up to 5 accounts across 14 networks
- Post now, or schedule with a time zone
- Edit or cancel a post before it goes out
- Sent, failed and "check needed" status per account, with the network's error and a link to the live post
- Automatic retries with backoff for rate limits and outages
- One admin login, credentials encrypted at rest
- SQLite by default, Postgres optional

## Quick start

You need Docker with Compose.

```sh
git clone https://github.com/MelMayssonOwen/timetopost-community-edition.git timetopost-community
cd timetopost-community
./install.sh
```

`install.sh` creates `.env` with a random encryption key and admin password, prints the password once, builds the image and waits until the health check passes. Open http://localhost:3000 and sign in as `admin`.

Without the script:

```sh
cp .env.example .env
docker compose up -d
docker compose exec app cat /data/initial-admin-password
```

When `ADMIN_PASSWORD` or `ENCRYPTION_KEY` are empty, the app generates them on first start and keeps them in the data volume (`/data/secrets.json`). For production, set both in `.env` so the key lives apart from the data.

### Postgres

```sh
./install.sh --postgres
# or
docker compose -f docker-compose.yml -f docker-compose.postgres.yml up -d
```

`POSTGRES_PASSWORD` must be set in `.env` (`install.sh` sets it). To use an existing database, set `DATABASE_URL=postgres://<user>:<password>@<host>:5432/<database>` in `.env` and run the default compose file.

## Supported networks

| Network | How you connect | Text | Image | Tested live |
|---|---|---|---|---|
| Telegram | Bot token + channel or group ID | 4096 | Yes | No |
| Bluesky | Handle + app password | 300 | Yes | No |
| Mastodon | Instance + access token | 500 | Yes | No |
| Pixelfed | Instance + access token | 500 | Required | No |
| WordPress | Site URL + application password | Article | No | Yes |
| Ghost | Site URL + Admin API key | Article | No | No |
| DEV | API key | Article | No | No |
| Write.as / WriteFreely | Username + password (token stored) | Article | No | No |
| Buttondown | API key (sends the email to subscribers) | Newsletter | No | No |
| Whop | API key + forum experience ID | 20000 | No | No |
| X | Your own developer app (OAuth 2.0) | 280 | No | No |
| LinkedIn | Your own developer app (OAuth) | 3000 | No | No |
| Threads | Your own Meta app (OAuth) | 500 | No | No |
| Tumblr | Your own developer app (OAuth 2.0) | 10000 | No | No |

"Tested live" means a post was scheduled in the UI and published by the worker against the real service API during release testing. WordPress was tested against WordPress 6 (official Docker image) with an application password, on SQLite and on Postgres. The adapters are ported from the TimeToPost Cloud integrations, which run in production, and each one has the same request shapes and error handling.

For article networks (WordPress, Ghost, DEV, Write.as) the first line of the post is the title and the rest is the body. For Buttondown the first line is the subject. WordPress and Ghost connections can be set to publish or to save drafts.

### OAuth networks

X, LinkedIn, Threads and Tumblr need a developer app that you register with the network. Set its client ID and secret in `.env`, restart, and use this callback URL in the app settings:

```
<BASE_URL>/connect/<network>/callback      e.g. https://post.example.com/connect/x/callback
```

`BASE_URL` must be the address your browser uses to reach the install. Most networks require HTTPS for callbacks outside localhost, so put the app behind a reverse proxy with TLS (Caddy, nginx, Traefik) before connecting them.

## Configuration

All settings live in `.env`. See `.env.example` for the full list.

| Variable | Default | Purpose |
|---|---|---|
| `BASE_URL` | `http://localhost:3000` | Public address, used for OAuth callbacks and image links |
| `HOST_PORT` | `3000` | Port on the host |
| `ADMIN_USER` | `admin` | Login name |
| `ADMIN_PASSWORD` | generated | Login password, 12 characters or more |
| `ENCRYPTION_KEY` | generated | 32-byte base64 key for stored credentials |
| `DATABASE_URL` | `sqlite:/data/timetopost.db` | SQLite file or `postgres://` URL |
| `DEFAULT_TIMEZONE` | `UTC` | Composer time zone when the browser does not report one |
| `POLL_INTERVAL_SECONDS` | `10` | How often the worker checks for due posts |
| `MAX_LATENESS_HOURS` | `24` | Posts later than this (server was down) fail instead of going out |
| `ALLOW_HTTP_SITES` | `false` | Allow `http://` WordPress, Ghost and WriteFreely sites |
| `WORKER` | on | Set to `off` to run a web-only container |

Set `SECURE_COOKIES=true` if TLS ends at a proxy and `BASE_URL` is still `http://`.

The health check is `GET /healthz`. It returns `{"ok":true,"database":"sqlite","worker":true}`.

## How publishing works

Each post has one delivery per account. The worker polls every few seconds and claims due deliveries with a single atomic update, so two workers never send the same delivery. Then:

- **Sent**: the network confirmed the post. The post ID and link are stored.
- **Retrying**: rate limits and outages before the network accepted the post are retried after 30 seconds, 2 minutes and 10 minutes, or after the wait the network asks for. After 4 attempts the delivery fails.
- **Check needed**: the request reached the network but no confirmation came back. These are never retried automatically, so you never get a double post. Look at the account and press Retry if the post is missing. Bluesky posts use a fixed record key and Mastodon posts send an idempotency key (kept by Mastodon for one hour), which protects their retries from duplicates.
- **Failed**: the network rejected the post or the credentials. The error is shown on the post.

If the container stops in the middle of a send, the delivery is marked "check needed" on the next start (Bluesky deliveries are retried, because their record key is fixed).

## Upgrades and backups

```sh
git pull
docker compose up -d --build
```

The schema is created and upgraded on start.

Back up two things: `.env` (the encryption key) and the data.

```sh
# SQLite
docker compose exec app node -e "require('better-sqlite3')('/data/timetopost.db').backup('/data/backup.db')"
docker compose cp app:/data/backup.db ./backup.db

# Postgres
docker compose -f docker-compose.yml -f docker-compose.postgres.yml exec postgres pg_dump -U timetopost timetopost > backup.sql
```

Losing the encryption key means reconnecting every account. Changing `ENCRYPTION_KEY` has the same effect.

## Development

```sh
npm install
npm test            # unit tests: scheduler claim/retry/recovery, adapters, time zones, auth
npm run typecheck
ADMIN_PASSWORD=change-me-please ENCRYPTION_KEY=$(openssl rand -base64 32) npm run dev
```

Code map: `src/networks/` holds one adapter per network, `src/scheduler.ts` the worker, `src/store.ts` the queries, `src/web/` the UI.

## Upgrade to TimeToPost Cloud

The Community Edition covers scheduling and publishing. [TimeToPost Cloud](https://timetopost.co/?utm_source=github&utm_medium=selfhost&utm_campaign=community_edition&utm_content=readme_cta) is the hosted product and adds:

- An MCP server, so AI agents such as Claude and ChatGPT can draft, schedule and publish for you
- AI writing tools for drafting and rewriting posts in your voice
- Analytics for every post and account
- Teams with shared workspaces and approvals
- Unlimited connected accounts
- A/B tests for posts
- More networks, including Instagram, TikTok, YouTube and Facebook
- Managed hosting, updates and backups

[Compare features](https://timetopost.co/?utm_source=github&utm_medium=selfhost&utm_campaign=community_edition&utm_content=readme_features) or [start a trial](https://timetopost.co/?utm_source=github&utm_medium=selfhost&utm_campaign=community_edition&utm_content=readme_trial).

## License

GNU Affero General Public License v3.0. If you run a modified version as a network service, you must offer its source to the users of that service. See [LICENSE](LICENSE).
