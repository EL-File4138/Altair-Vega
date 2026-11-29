# Deployment

This guide is for operators who want to host their own Altair Vega browser app and rendezvous service.

Altair Vega's hosted deployment has two public parts:

- A static installable browser app built from `web/frontend`.
- A Cloudflare Worker with Durable Objects built from `web/rendezvous-worker`.

Optional diagnostics ingestion is a separate `web/diagnostics-worker` deployment. It accepts only sanitized connectivity reports and stores them in a private R2 bucket; it has no read route and is not transfer storage.

The rendezvous service only coordinates peer discovery and signaling. It should not store transferred messages, files, sync data, private keys, or long-lived user state.

## Prerequisites

- A Cloudflare account with Workers and Durable Objects enabled.
- Node.js and npm.
- Rust stable with `wasm32-unknown-unknown` installed.
- `wasm-pack` available on `PATH`.
- A static hosting target for `web/frontend/dist/`.

Install the Rust target:

```sh
rustup target add wasm32-unknown-unknown
```

Install package dependencies:

```sh
npm ci --prefix web/rendezvous-worker
npm ci --prefix web/frontend
npm ci --prefix web/diagnostics-worker
```

## Configuration

The browser app needs the public WebSocket URL of your rendezvous Worker at build time.

Use `.env.example` as a template:

```sh
cp .env.example .env
```

Set this value for browser hosting:

```sh
VITE_DEFAULT_RENDEZVOUS_URL=wss://your-worker.example.com/__altair_vega_rendezvous
```

If the Worker is served from the same origin as the web app, leave `VITE_DEFAULT_RENDEZVOUS_URL` empty and set a same-origin path instead:

```sh
VITE_RENDEZVOUS_PATH=__altair_vega_rendezvous
```

Relative paths support subdirectory deployments. For example, a web app hosted at `/tools/altair-vega/` resolves `__altair_vega_rendezvous` to `/tools/altair-vega/__altair_vega_rendezvous`. Use an absolute path like `/__altair_vega_rendezvous` when the Worker is mounted at the origin root.

Browser WebRTC uses public STUN servers (`stun.cloudflare.com:3478` and `stun.l.google.com:19302`) by default and does not use TURN. To override them at build time, set a comma-separated list of `stun:` URLs:

```sh
VITE_WEBRTC_STUN_URLS=stun:stun.cloudflare.com:3478,stun:stun.l.google.com:19302
```

The native `altair-vega serve browser-peer` command uses the same STUN defaults for direct WebRTC with browser peers and accepts `ALTAIR_VEGA_WEBRTC_STUN_URLS` at runtime to override them.

The rendezvous Worker also supports opt-in same-network discovery (`mode=nearby`), grouping peers that share a normalized public client IP (or IPv6 `/64` prefix) into a hashed Durable Object room without persisting addresses.

If you also build your own native binary, set the matching native default before compiling:

```sh
ALTAIR_VEGA_DEFAULT_RENDEZVOUS=wss://your-worker.example.com/__altair_vega_rendezvous
```

Native users can override the compiled default at runtime with `--room-url <URL>`.

## Rendezvous Worker

The Worker project lives in `web/rendezvous-worker`.

Review `web/rendezvous-worker/wrangler.toml` and set the Worker name, account configuration, and route/custom domain according to your Cloudflare setup.

For Cloudflare Workers Dashboard Git integration, use these Workers Builds settings:

- Production branch: `master`
- Root directory: `web/rendezvous-worker`
- Build command: `npm run check`
- Deploy command: `npm run deploy`
- Build variables/secrets: none required by this Worker.

Recommended build watch paths for the monorepo:

- `web/rendezvous-worker/**`
- `web/rendezvous-protocol.ts`

Run a local Worker during setup:

```sh
npm run dev --prefix web/rendezvous-worker
```

Run a deploy dry run:

```sh
npm run deploy:dry-run --prefix web/rendezvous-worker
```

Deploy to Cloudflare:

```sh
npm run deploy --prefix web/rendezvous-worker
```

After deployment, your browser app should use the Worker's `wss://` URL ending in `/__altair_vega_rendezvous`.

You can also use the operator helper after setting `.env`:

```sh
scripts/deploy.sh
```

For a non-publishing check that still builds the frontend, run:

```sh
scripts/deploy.sh --dry-run
```

## Browser App

Build the browser WASM package and static frontend with your hosted Worker URL:

```sh
VITE_DEFAULT_RENDEZVOUS_URL=wss://your-worker.example.com/__altair_vega_rendezvous npm run build:wasm:release --prefix web/frontend
VITE_DEFAULT_RENDEZVOUS_URL=wss://your-worker.example.com/__altair_vega_rendezvous npm run build --prefix web/frontend
```

Publish the generated static files from:

```text
web/frontend/dist/
```

Any static host is acceptable if it serves the files over HTTPS and preserves the generated asset paths. HTTPS is required for production service-worker/PWA behavior.

## Diagnostics Worker

Diagnostics collection is disabled by default. Before any real deployment, configure `web/diagnostics-worker/wrangler.jsonc` with the Cloudflare account, private `REPORTS` R2 bucket, deployed hostname, and allowed browser origins. Keep `workers_dev=false`, `INGEST_ENABLED=false`, and `ALLOWED_ORIGINS=''` until the endpoint and retention controls have been validated.

Validate the Worker without publishing it:

```sh
npm run types --prefix web/diagnostics-worker
npm run check --prefix web/diagnostics-worker
npm run test --prefix web/diagnostics-worker
npm run deploy:dry-run --prefix web/diagnostics-worker
```

Configure an R2 lifecycle rule for 30-day retention and verify that it is applied before enabling ingestion. R2 expiration is asynchronous and is not an exact 30-day deletion deadline. Once the deployment is validated, set the origin allowlist and `INGEST_ENABLED=true`, deploy, and build clients with the HTTPS endpoint ending in `/v1/reports`:

```sh
VITE_TELEMETRY_URL=https://diagnostics.example.com/v1/reports npm run build --prefix web/frontend
ALTAIR_VEGA_TELEMETRY_URL=https://diagnostics.example.com/v1/reports cargo build --release --features telemetry
```

No client secret is used: CORS controls browser origin access but is not authentication. Configure an operator kill switch, WAF rules, and account budget controls. The per-location/client and total Worker limits are approximate protections, not a global cost cap. Worker observability should remain disabled and metadata minimized, but Cloudflare still processes network traffic to operate the service.

## Cloudflare Pages

Cloudflare Pages should use Direct Upload from CI rather than Pages Git builds because the browser build requires Rust/Cargo for `wasm-pack`.

Create or keep a Pages project, then add these GitHub Actions secrets to the deployment workflow you operate:

- `CLOUDFLARE_ACCOUNT_ID`
- `CLOUDFLARE_API_TOKEN` with Cloudflare Pages edit permission

`.github/workflows/ci.yml` builds the browser app and deploys the `altair-vega` Pages project on pushes to `master`. Configure the repository variable `ALTAIR_VEGA_TELEMETRY_URL` with the validated HTTPS collector endpoint before publishing; deployment deliberately fails when it is absent. For a different Pages project, adjust the workflow's project name and rendezvous URL.

An equivalent manual build and upload is:

```sh
npm run build:wasm:release --prefix web/frontend
VITE_DEFAULT_RENDEZVOUS_URL=wss://your-worker.example.com/__altair_vega_rendezvous VITE_TELEMETRY_URL=https://diagnostics.example.com/v1/reports npm run build --prefix web/frontend
npx wrangler pages deploy web/frontend/dist --project-name=<your-pages-project-name> --branch=master
```

For another deployment target, set `VITE_DEFAULT_RENDEZVOUS_URL` to that target's Worker rendezvous URL in the workflow before the frontend build step.

## Native Binary Defaults

You can use a released native binary with `--room-url <URL>`, or compile a binary that defaults to your Worker URL:

```sh
ALTAIR_VEGA_DEFAULT_RENDEZVOUS=wss://your-worker.example.com/__altair_vega_rendezvous cargo build --release
```

Example runtime override:

```sh
altair-vega pair --room-url wss://your-worker.example.com/__altair_vega_rendezvous
```

## Smoke Test

After deploying both the Worker and frontend:

- Open the hosted browser app over HTTPS.
- Confirm the browser app is installable and that `manifest.webmanifest`/`sw.js` are served from the deployed path.
- Start a pairing flow from the browser app and confirm it shows a short code.
- Run a native command using the same Worker URL, such as `altair-vega pair --room-url <URL> <CODE>`.
- Confirm the peers connect or report a clear room/connection error.
- Test a small text transfer before using larger files.

## Operational Notes

- Keep the Worker URL stable; browser builds embed `VITE_DEFAULT_RENDEZVOUS_URL`.
- For same-origin subdirectory hosting, keep `VITE_RENDEZVOUS_PATH` relative and route the Worker to the matching prefixed path.
- Use HTTPS for the static app and `wss://` for the Worker URL in production.
- Treat Cloudflare account tokens and deployment credentials as secrets.
- Do not add persistent storage of transfer payloads to the rendezvous service.
- Keep diagnostics reports in the dedicated private R2 bucket; do not add a read route or use it for transfer data.
- Do not enable diagnostics collection until the deployment, origin allowlist, and verified 30-day lifecycle rule are in place.
- Rebuild and republish the browser app when changing the default rendezvous URL.
- When republishing static files, expect already-open clients to keep using their current cached app shell until refresh/new lifecycle.
- Prefer a custom domain for production so native and browser users can rely on a stable endpoint.

## Troubleshooting

- `426` or WebSocket upgrade errors usually mean the URL is wrong or the request is not reaching the Worker WebSocket endpoint.
- `403` errors usually mean the Worker origin allowlist rejected the caller.
- `409` errors usually mean the room is full; start a fresh code.
- `410` errors usually mean the room expired; start a fresh code.
- Browser connection failures often come from using `ws://` on an HTTPS page; use `wss://` in production.
- Native users can pass `--room-url` to verify a hosted Worker without rebuilding the binary.
