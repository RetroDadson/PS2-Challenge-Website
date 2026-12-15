# PS2 Challenge Website
[![CI Build and Test](https://github.com/RetroDadson/PS2-Challenge-Website/actions/workflows/build.yml/badge.svg)](https://github.com/RetroDadson/PS2-Challenge-Website/actions/workflows/build.yml)
[![CI Deploy](https://github.com/RetroDadson/PS2-Challenge-Website/actions/workflows/deploy.yml/badge.svg)](https://github.com/RetroDadson/PS2-Challenge-Website/actions/workflows/deploy.yml)

A TypeScript web app for tracking progress through the PS2 challenge, managing the game library, showing voting pages and stream overlays, and exposing API/health endpoints for the site.

## Architecture

- **React + Vite** frontend served by Fastify in production
- **Fastify TypeScript API** for REST, auth, health checks, Swagger UI, sitemap, and static assets
- **PostgreSQL** for persistence
- **WebSocket hubs** at `/votesHub`, `/gamesHub`, `/subPicksHub` and `/wheelHub` for realtime updates
- **Twitch OAuth** for authentication and `.PS2Challenge.Auth` cookies

## Sub-Picked Games

Every 10th game is picked by Twitch subs on a wheel, and every 100th game is a bigger draw from picks that lost along the way.

- Subs earn entries automatically through Twitch EventSub, or an admin adds them by hand. Each entry is one pick and one slice on the wheel.
- Viewers log in with Twitch and pick games at `/sub-picks/mine`. The public page `/sub-picks` shows the pools, odds and stats, and `/sub-picks/history` lists every finished draw.
- When a draw is due, starting a game normally is blocked until an admin runs the draw from Admin, Sub Picks, Wheel (or chooses to start the game anyway, which is audit-logged).
- The server picks the winner and keeps it hidden until the wheel stops. Admins can accept the result, which starts the game, respin, or cancel.
- `/wheel-overlay` shows the wheel live on stream (and the next draw between draws), and `/sub-picks-overlay` is an explainer card that can be timed to pop up.

## Quick Start

Prerequisites:

- Node.js **24.x LTS**
- npm **10+**
- Docker, if running PostgreSQL locally through compose or running integration/e2e tests

From the repository root:

```bash
npm ci
```

Then copy the local appsettings template.

PowerShell:

```powershell
Copy-Item apps/server/appsettings.Development.example.json apps/server/appsettings.Development.json
```

bash:

```bash
cp apps/server/appsettings.Development.example.json apps/server/appsettings.Development.json
```

Start the app:

```bash
npm run dev
```

Fill in the copied `apps/server/appsettings.Development.json` with local Postgres and Twitch values. A YouTube Data API key is also needed to fetch a challenge runner's logo when they do not have a Twitch URL. Environment variables can be used instead and take precedence over appsettings files.

Development URLs:

- Frontend with Vite hot reload: `http://localhost:5173`
- Fastify API and static frontend snapshot: `http://localhost:5001`
- Swagger UI: `http://localhost:5001/swagger`
- Health: `http://localhost:5001/health`

## YouTube Data API Key

Challenge-runner logos are loaded from Twitch when a Twitch URL is present. For runners with only a YouTube URL, the server uses the YouTube Data API v3 and needs an API key.

1. Open the [Google Cloud Console](https://console.cloud.google.com/) and create or select a project.
2. Go to **APIs & Services > Library**.
3. Find **YouTube Data API v3** and select **Enable**.
4. Go to **APIs & Services > Credentials**.
5. Select **Create credentials > API key**.
6. Edit the new key and set **API restrictions** to **Restrict key > YouTube Data API v3**.
7. Because Fastify makes the request server-side, do not use a browser HTTP-referrer restriction. Use an IP-address restriction only when the server has known, stable outbound IP addresses.
8. Store the key outside source control as `YOUTUBE_API_KEY`.

For Docker development, add it to the repository's untracked `.env` file:

```dotenv
YOUTUBE_API_KEY=your_youtube_data_api_key
```

For local development without Docker, either set the environment variable before starting the app or add the key to the ignored `apps/server/appsettings.Development.json` file:

```json
{
  "YouTube": {
    "ApiKey": "your_youtube_data_api_key"
  }
}
```

For deployed environments, configure `YOUTUBE_API_KEY` as a secret environment variable in the hosting platform. Never commit the real key.

## Useful Commands

```bash
npm run lint
npm run typecheck
npm test
npm run build
npm run test:integration
npm run test:e2e
npm run coverage
```

## Dependency Updates

Renovate groups minor and patch updates into one PR per day and merges it automatically once CI passes. Major updates arrive as separate PRs for manual review.

### OpenTelemetry

OpenTelemetry is used only through `@azure/monitor-opentelemetry`, which is loaded at startup via `npm start` (`--import @azure/monitor-opentelemetry/loader`). Azure Monitor decides which OpenTelemetry versions are supported:

- The root `package.json` `overrides` pin every `@opentelemetry/*` package so the install contains one copy of each. The pinned versions must match the ranges declared by the installed `@azure/monitor-opentelemetry` release.
- OpenTelemetry's experimental `0.x` packages require its stable `2.x`/`3.x` packages at exact versions, so all the pins have to move together. Upgrading some of them on their own once crashed production on startup (`@opentelemetry/core` does not provide an export named `AddAttributeDecision`).
- Renovate is therefore disabled for `@opentelemetry/*`. `@azure/monitor-opentelemetry` is pinned to an exact version, and Renovate raises its updates as PRs that are not merged automatically.

To take a new Azure Monitor release, update `@azure/monitor-opentelemetry` and in the same PR set each `@opentelemetry/*` override to the newest version that satisfies the release's declared ranges (`npm view @azure/monitor-opentelemetry@<version> dependencies`). Then run `npm run test:integration`; `apps/server/tests/startup.integration.test.ts` boots the built server with the production `start` command and Azure Monitor enabled.

### Ignored Trivy Findings

`.trivyignore` lists vulnerabilities that CI's Trivy scan skips. Each entry needs a reason here and an `exp:` date so it is re-checked:

- `CVE-2026-109461` (`@azure/msal-node` 6.0.1, expires 2026-12-23): the package arrives via `@azure/monitor-opentelemetry` → `@azure/identity` 4.14.0. The fix is only in msal-node 7.1.0, and no `@azure/identity` release supports msal-node 7 yet. The vulnerable MSAL authorization-code flow is never used: telemetry authenticates with a connection string, not an Entra ID credential. Remove the entry once `@azure/identity` depends on msal-node 7.1.0 or later.
- `CVE-2026-128080` (`@opentelemetry/instrumentation-http` 0.221.0, expires 2027-03-01): incoming request spans record the raw query string, so the `code` and `state` from the Twitch login callback reach Application Insights. The code is single-use and exchanged straight away, which keeps the exposure small. The fix is in 0.222.0, but `@azure/monitor-opentelemetry` 1.21.0 only accepts 0.221.x, and the 2.0.0 release that moves to the unaffected OpenTelemetry 3.x line is merged upstream but still unpublished as of 2026-12-15 (nightly alphas only). Remove the entry when upgrading to `@azure/monitor-opentelemetry` 2.0.0.

## Documentation

- [Development guide](docs/development.md)
- [Deployment notes](docs/deployment.md)

## Runtime Paths

- App: `/`
- Health checks: `/health` and `/api/health`
- Swagger UI: `/swagger`
- OpenAPI JSON: `/swagger/json`
- Robots and sitemap: `/robots.txt` and `/sitemap.xml`
- Realtime WebSocket endpoints: `/votesHub`, `/gamesHub`, `/subPicksHub` and `/wheelHub`
