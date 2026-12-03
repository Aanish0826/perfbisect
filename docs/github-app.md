# GitHub App Setup & Security Model

This guide covers creating the **PerfBisect** GitHub App, forwarding local webhooks with `smee.io`, and configuring environment variables.

## 1. Create the GitHub App

In GitHub (**Settings → Developer settings → GitHub Apps → New GitHub App**):

1. **GitHub App name**: e.g. `PerfBisect-Dev`
2. **Homepage URL**: `http://localhost:5173` (or your deployment URL)
3. **Webhook URL**:
   - Local development: create a channel at <https://smee.io> and paste that `https://smee.io/...` URL here.
   - Production: `https://<your-host>/webhook`.
4. **Webhook secret**: generate a high-entropy secret (`>= 16` chars, e.g. `openssl rand -hex 32`).
5. **Repository permissions**:
   - **Contents**: Read-only (to clone/fetch base and PR commits outside containers)
   - **Checks**: Read and write (to create and update the `PerfBisect` Check Run)
   - **Pull requests**: Read and write (to upsert the results PR comment and read collaborator permissions)
   - **Metadata**: Read-only (mandatory)
6. **Subscribe to events**:
   - `Pull request` (`pull_request`)
   - `Push` (`push`)
7. Create the app, note the **App ID**, click **Generate a private key** to download the `.pem` file, and install the App on your test repository (for example a repo generated from `examples/demo-bench`).

## 2. Configure `.env`

Copy `.env.example` to `.env` (both `.env` and `*.pem` are gitignored; never commit keys or secrets):

```dotenv
PORT=3000
DATABASE_URL=postgres://perfbisect:perfbisect@localhost:5432/perfbisect
GITHUB_APP_ID=<your-app-id>
GITHUB_APP_PRIVATE_KEY_PATH=./perfbisect.private-key.pem
GITHUB_WEBHOOK_SECRET=<your-webhook-secret>
SMEE_URL=<your-smee-channel-url>
```

The server validates these variables via `loadGitHubAppEnvConfig()` on startup and fails fast if any required secret or path is missing.

## 3. Run Locally with `smee.io`

1. Start Postgres:
   ```powershell
   docker compose -f deploy/docker-compose.yml up -d
   ```
2. Build and start the PerfBisect server (uses Node's built-in `--env-file=.env` to load `.env`, runs SQL migrations, starts `/webhook`, and starts the Postgres job worker):
   ```powershell
   npm run build
   npm run dev:server
   ```
3. In a second terminal, start the `smee.io` tunnel (`dev:smee` reads `SMEE_URL` and `PORT` from `.env` automatically and spawns `smee-client` via Node without `.cmd` shells):
   ```powershell
   npm run dev:smee
   ```
   (`npm run dev:smee` invokes `smee-client --url=<SMEE_URL> --target=http://127.0.0.1:<PORT>/webhook`.)

### Windows Troubleshooting (`localhost` vs `127.0.0.1`)

On Windows, `localhost` often resolves to IPv6 `::1`, while the PerfBisect Fastify server binds to `0.0.0.0` (IPv4 only). Forwarding `smee-client` to `http://localhost:3000/webhook` can fail with `ECONNREFUSED ::1:3000`. `npm run dev:smee` targets `http://127.0.0.1:<PORT>/webhook` by default to avoid IPv6 loopback mismatches.

## 4. Security Model

- **Raw-body HMAC verification**: `POST /webhook` receives the unparsed `Buffer` and verifies `X-Hub-Signature-256` with `crypto.timingSafeEqual` before calling `JSON.parse`. Oversized bodies (`> 1 MiB`) are rejected with `413`.
- **Delivery idempotency**: `X-GitHub-Delivery` is recorded in `webhook_deliveries` (`ON CONFLICT DO NOTHING`) so webhook replays are ignored cleanly.
- **Short-lived installation tokens**: App RS256 JWTs are exchanged for 1-hour installation access tokens cached in memory and refreshed 2 minutes before expiry. Tokens and PEM keys are never logged and never passed into container environments.
- **Config isolation**: `perfbisect.yml` is read exclusively from the baseline (`merge-base`) commit, never from untrusted PR head commits.
- **Fork PR gating**: PRs from forks never run automatically on `opened`/`synchronize`/`reopened`; PerfBisect posts a `neutral` Check Run and PR comment explaining that a maintainer with `write`, `maintain`, or `admin` permission must apply the `perfbisect:run` label.
- **Container isolation**: `DockerRunner` clones/fetches outside the container, exports a `.git`-free copy, mounts it `:ro` as non-root `65534:65534` with `--network none` during `run`, `--read-only`, `--cap-drop ALL`, `--security-opt no-new-privileges`, resource/output limits, and no Docker socket mount.
