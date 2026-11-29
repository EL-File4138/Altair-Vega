<p align="center">
  <img src="docs/logo.png" alt="Altair-Vega logo" width="180" />
</p>

<h1 align="center">Altair-Vega | 鹊桥</h1>

<p align="center">
  <em>An opinionated take on file transfer.</em>
</p>

<p align="center">
  <a href="https://github.com/EL-File4138/Altair-Vega/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/EL-File4138/Altair-Vega/ci.yml?branch=master&label=CI&style=for-the-badge"></a>
  <a href="https://github.com/EL-File4138/Altair-Vega/releases"><img alt="Latest release" src="https://img.shields.io/github/v/release/EL-File4138/Altair-Vega?display_name=tag&sort=semver&style=for-the-badge"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/github/license/EL-File4138/Altair-Vega?style=for-the-badge"></a>
  <img alt="Platforms" src="https://img.shields.io/badge/platform-Linux%20%7C%20macOS%20%7C%20Windows-6f42c1?style=for-the-badge">
</p>

<p align="center">
  <img src="https://imgs.xkcd.com/comics/file_transfer.png" alt="xkcd: File Transfer" width="520" />
</p>

Altair-Vega is a peer-to-peer transfer tool for moving messages, files, and synced folders across networks without accounts or cloud file hosting.

It uses [iroh](https://www.iroh.computer/) for encrypted peer-to-peer transport and short human-typable codes for manual pairing. The native CLI and browser app are both first-class peers; the rendezvous service handles discovery and WebRTC signaling only and does not store transferred content.

| Browser peer workspace | Disposable CLI session |
| --- | --- |
| <img src="docs/web-screenshot.png" alt="Altair-Vega browser peer workspace with connected WebRTC peers, Markdown messages, and completed file transfer" /> | <img src="docs/cli-screenshot.png" alt="Altair-Vega command-line text transfer session" /> |

## Quick Start

### Browser App

Open the [hosted web app](https://tools.elfile4138.moe/altair-vega/) on two devices, share the short code (or link/QR), and start sending messages or files. You can also turn on **Discover nearby** to find devices on the same network, or switch Settings to **Peer to Peer** for serverless two-way QR/text pairing.

*The hosted web app and rendezvous service are provided for demo and personal use with no availability guarantee. Self-host them via `DEPLOYMENT.md` for production use.*

### Disposable CLI Launcher

Run the latest release binary for the current shell without a permanent install:

**Linux / macOS (Bash):**

```sh
. <(curl -fsSL https://raw.githubusercontent.com/EL-File4138/Altair-Vega/master/scripts/startup.sh)
altair-vega help
```

**Windows (PowerShell):**

```powershell
. ([scriptblock]::Create((irm 'https://raw.githubusercontent.com/EL-File4138/Altair-Vega/master/scripts/startup.ps1')))
altair-vega help
```

The launcher downloads and SHA-256-verifies the matching release binary into a temporary cache for the session. Pass `--cleanup` (POSIX) or `-Cleanup` (PowerShell) to remove inactive cached files. To point at a custom release, set `ALTAIR_VEGA_GITHUB_REPO=<OWNER>/<REPO>` or pass `--url <binary-url>` / `-Url <binary-url>`.

Send a message from one machine and receive it on another:

```sh
# Sender
altair-vega send text "hello from Altair-Vega"

# Receiver (using the printed code)
altair-vega receive text <CODE>
```

## Install

To install the native CLI persistently with Cargo:

```sh
cargo install --git https://github.com/EL-File4138/Altair-Vega.git altair-vega
```

## Features

- **Flexible pairing:** short codes, opt-in **Discover nearby** same-network discovery, serverless **Peer to Peer** QR/text pairing, native same-LAN discovery, and raw `iroh` tickets (`--naked`).
- **Direct browser transfers:** carries `iroh` traffic over WebRTC DataChannels between browser peers and `serve browser-peer`, falling back automatically to stock `iroh` relays when WebRTC is unavailable or blocked.
- **Messaging:** plain text everywhere, plus Markdown and raw preformatted rendering between browser peers.
- **Resumable file transfer:** send and resume files between native and browser peers with integrity verification.
- **Native folder sync:** two-peer folder sync in read-only follow mode or explicit bidirectional `--join` mode.
- **Installable PWA:** the static browser app can be cached offline once loaded.

## Common Workflows

Run `altair-vega help` for the full command reference.

- **Pair two CLI peers:** `altair-vega pair`, then `altair-vega pair <CODE>`
- **Send text:** `altair-vega send text "hello"`, then `altair-vega receive text <CODE>`
- **Send a file:** `altair-vega send file ./photo.jpg`, then `altair-vega receive file <CODE> --output-dir ./downloads`
- **Sync a folder (read-only):** `altair-vega sync ./source`, then `altair-vega sync ./copy <CODE>`
- **Sync a folder (bidirectional):** `altair-vega sync ./folder`, then `altair-vega sync --join ./folder <CODE>`
- **Bridge a browser room:** copy the code from the web app, then run `altair-vega serve browser-peer <CODE>`

Further guides:

- **Self-hosting:** `DEPLOYMENT.md`
- **Local development & validation:** `DEVELOPMENT.md`
- **Contributing:** `CONTRIBUTING.md`

## Configuration

The native CLI remembers the latest pairing code or ticket in `.altair-pair/pair-state.json`, so subsequent commands can omit `<CODE>`. Release builds default to the hosted rendezvous service; pass `--room-url <URL>` to override it at runtime.

For build-time rendezvous and STUN configuration (`ALTAIR_VEGA_DEFAULT_RENDEZVOUS`, `VITE_DEFAULT_RENDEZVOUS_URL`, `VITE_WEBRTC_STUN_URLS`, `ALTAIR_VEGA_WEBRTC_STUN_URLS`), see `DEPLOYMENT.md` and `.env.example`.

## Diagnostics

Official release builds include bounded connectivity diagnostics (connection stages, path selection, and timing) to diagnose real-world NAT and relay behavior. Reports never include transfer contents, file names, codes, tickets, URLs, network addresses, or stable peer IDs.

- **Disable native collection:** pass `--no-telemetry` or set `ALTAIR_VEGA_TELEMETRY=0`.
- **Save a local report:** pass `--diagnostics-output <path>`.
- **Browser diagnostics:** only enabled when `VITE_TELEMETRY_URL` is configured at build time; see the **Telemetry** link in Settings. Third-party builds omit diagnostics by default.

## Verifying Downloads

Each release artifact ships with a matching `.sha256` checksum file:

```sh
sha256sum -c altair-vega-linux-x86_64.sha256
```

## Status

Currently at `1.0.0-rc1` for release-candidate validation across platforms and browsers. Multi-peer / N-way folder sync is deferred. See `CONTRIBUTING.md` for contribution guidelines.

## License

Altair-Vega is licensed under the BSD 3-Clause License. See `LICENSE` for details.
