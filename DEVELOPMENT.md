# Development

## Architecture

Altair Vega has three release surfaces:

- Native CLI: Rust binary for pairing, text transfer, file transfer, browser bridging, and two-peer folder sync.
- Browser app: installable static SolidJS/PWA frontend plus a Rust/WASM peer package built with `wasm-pack`.
- Rendezvous Worker: Cloudflare Worker/Durable Object WebSocket room service used only for peer discovery and signaling.
- Diagnostics Worker: separate Cloudflare Worker that accepts bounded connectivity reports and writes them to private R2 storage; it is not part of the transfer service.

Native peers use `iroh` directly for endpoint connections, local discovery, file transfer, and native sync, and `serve browser-peer` also supports a WebRTC DataChannel custom transport for direct transfers with browser peers. Browser peers use the WASM peer package for `iroh` connectivity (including the WebRTC DataChannel custom transport with automatic fallback to stock `iroh` relays) and the frontend rendezvous client for WebSocket signaling. The rendezvous Worker coordinates room membership (both short-code rooms and opt-in IP-grouped `mode=nearby` rooms) and forwards resume and WebRTC signaling messages; it does not persist room contents, addresses, or transferred payloads. In **Peer to Peer** mode, two browsers can also pair out-of-band via two-way QR code or pasted offer/answer tokens without contacting a rendezvous server. The browser shell is served statically and can be cached by its service worker; app updates are fetched on reload and take effect immediately for new pages.

High-level data flow:

- Native-to-native local path: short code scopes discovery, peers exchange bootstrap data locally, then transfer over `iroh`.
- Browser-to-browser direct pairing path: peers exchange compressed SDP/EndpointId offer and answer tokens via QR or text paste in **Peer to Peer** mode, then carry `iroh` traffic over a WebRTC DataChannel (falling back to `iroh` relays when online and WebRTC fails).
- Native/browser rendezvous path: peers join a Worker room by code (or opt into same-network **Discover nearby**), exchange signaling/bootstrap messages (including STUN-only WebRTC negotiation between browser peers and `serve browser-peer`), then transfer over `iroh`.
- Native sync path: one peer hosts a docs namespace, a second peer follows or joins, and filesystem changes reconcile through the sync manifest policy.

## Project Structure

- `src/`: native CLI entrypoint, shared protocol types, pairing, transfer, runtime, and sync logic.
- `src/main.rs`: CLI command surface and native rendezvous/local-discovery orchestration.
- `src/control.rs`: shared control frames and transfer metadata.
- `src/files.rs`: native file transfer and resume behavior.
- `src/sync.rs`: native filesystem scan, manifest diff/merge, and local apply policy.
- `src/sync_docs.rs`: docs-backed native sync host/follow/join behavior.
- `web/browser-wasm/`: Rust/WASM browser peer package exposed to the frontend.
- `web/frontend/`: SolidJS static/PWA web app, browser state, message rendering, and rendezvous client.
- `web/rendezvous-worker/`: Cloudflare Worker and Durable Object rendezvous service.
- `web/diagnostics-worker/`: optional diagnostics ingestion Worker and its unit tests.
- `scripts/`: disposable native launcher scripts for POSIX and PowerShell.

## Development Setup

Required tools:

- Rust stable with the `wasm32-unknown-unknown` target.
- Node.js and npm.
- `wasm-pack` for browser WASM builds.
- Cloudflare Wrangler through `web/rendezvous-worker` dependencies for Worker development and deployment.
- PowerShell if validating the Windows launcher syntax/behavior locally.

Install Rust target:

```sh
rustup target add wasm32-unknown-unknown
```

Install JavaScript dependencies:

```sh
npm ci --prefix web/frontend
npm ci --prefix web/rendezvous-worker
npm ci --prefix web/diagnostics-worker
```

Prepare local environment defaults:

```sh
cp .env.example .env.development
```

Use `.env` for deployment-specific values only. Do not commit real secrets, private keys, or production release credentials.

## Common Tasks

Run the native CLI directly from source:

```sh
cargo run -- --help
cargo run -- pair
```

Build the browser WASM package and frontend:

```sh
npm run build:wasm:release --prefix web/frontend
npm run build --prefix web/frontend
```

Run the frontend dev server:

```sh
npm run dev --prefix web/frontend
```

The default frontend dev command first rebuilds the browser WASM package in dev mode, then starts Vite and the local rendezvous Worker together. Use `npm run dev:no-worker --prefix web/frontend` when you want Vite only and are pointing the app at an already-running rendezvous endpoint.

Run the rendezvous Worker locally:

```sh
npm run dev --prefix web/rendezvous-worker
```

Validate the diagnostics Worker without publishing it:

```sh
npm run types --prefix web/diagnostics-worker
npm run check --prefix web/diagnostics-worker
npm run test --prefix web/diagnostics-worker
npm run deploy:dry-run --prefix web/diagnostics-worker
```

The diagnostics Worker type-generation command intentionally uses `wrangler types --strict-vars=false`: deployment configuration supplies its binding values. A dry run does not publish a Worker or enable collection.

Its tests include HTTP requests to a local Worker runtime with emulated R2, checking persistence across restart and rejection without storage writes. These do not validate deployed Cloudflare configuration or retention rules.

Build the native release binary:

```sh
cargo build --release
```

## Testing

Native validation:

```sh
cargo test
cargo clippy --all-targets --all-features -- -D warnings
cargo fmt --check
cargo build --release
```

Browser validation:

```sh
cargo test --manifest-path web/browser-wasm/Cargo.toml
cargo clippy --manifest-path web/browser-wasm/Cargo.toml --all-targets -- -D warnings
cargo clippy --manifest-path web/browser-wasm/Cargo.toml --target wasm32-unknown-unknown -- -D warnings
npm run build:wasm:release --prefix web/frontend
npm run build --prefix web/frontend
```

Worker validation:

```sh
npm run dev --prefix web/rendezvous-worker
npm run types --prefix web/diagnostics-worker
npm run check --prefix web/diagnostics-worker
npm run test --prefix web/diagnostics-worker
npm run deploy:dry-run --prefix web/diagnostics-worker
```

Release validation still requires manual drills on actual target systems for macOS, Windows, browser matrix coverage, launcher behavior, reconnect behavior, and long-running native sync.

PWA/service-worker behavior should be validated in a browser application panel after deployment: confirm installability, cached-first startup, background update fetch, and next-refresh activation semantics.

## Release Discipline

Product functionality is frozen during release hardening. The narrow exception is launcher reliability and privacy-preserving diagnostics. Other changes should be limited to bug fixes, validation shorthand, packaging, release automation, and documentation. Do not add new product features unless the release scope is explicitly reopened.
