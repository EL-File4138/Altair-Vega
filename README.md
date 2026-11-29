<p align="center">
  <img src="docs/logo.png" alt="Altair-Vega logo" width="180" />
</p>

<h1 align="center">Altair-Vega | 鹊桥</h1>

<p align="center">
  <em>An opinionated take on file transfer.</em>
</p>

<p align="center">
  <a href="https://github.com/EL-File4138/Altair-Vega/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/EL-File4138/Altair-Vega/ci.yml?branch=main&label=CI&style=for-the-badge"></a>
  <a href="https://github.com/EL-File4138/Altair-Vega/releases"><img alt="Latest release" src="https://img.shields.io/github/v/release/EL-File4138/Altair-Vega?display_name=tag&sort=semver&style=for-the-badge"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/github/license/EL-File4138/Altair-Vega?style=for-the-badge"></a>
  <img alt="Platforms" src="https://img.shields.io/badge/platform-Linux%20%7C%20macOS%20%7C%20Windows-6f42c1?style=for-the-badge">
</p>

<p align="center">
  <img src="https://imgs.xkcd.com/comics/file_transfer.png" alt="xkcd: File Transfer" width="520" />
</p>

Altair-Vega is a peer-to-peer transfer tool for moving messages, files, and synced folder state across isolated networks that only share common Internet access. The goal is simple: get files from where they are to where they should be, with minimal ceremony around accounts, hosting, and setup.

It uses [iroh](https://www.iroh.computer/) for direct peer connectivity and short human-typable codes for fast manual pairing without persistent user accounts. The native CLI and browser app are both first-class peers, while the rendezvous service is limited to discovery/signaling and does not store transferred content.

| Browser peer workspace | Disposable CLI session |
| --- | --- |
| <img src="docs/web-screenshot.png" alt="Altair-Vega browser peer workspace with multiple peers, messages, and file transfers" /> | <img src="docs/cli-screenshot.png" alt="Altair-Vega command-line file transfer session" /> |

## Quick Start

Try the [hosted web app](https://tools.elfile4138.moe/altair-vega/).

*The hosted web app and rendezvous endpoint are provided for free by the author for demo and personal-use convenience. They do not come with an availability guarantee; self-host the static frontend and Worker rendezvous service for production or dependency-sensitive use.*

***

In Bash, source the latest-release launcher to make `altair-vega` available for the current shell:

```sh
. <(curl -fsSL https://raw.githubusercontent.com/EL-File4138/Altair-Vega/main/scripts/startup.sh)
altair-vega help
```

The launcher detects Linux/macOS and CPU architecture, downloads and SHA-256-verifies the matching latest release binary, then reuses its private cache for the current boot/login scope.

Send a text message from one machine:

```sh
altair-vega send text "hello from Altair-Vega"
```

Receive from another machine with the printed code:

```sh
altair-vega receive text <CODE>
```

Expected result: the receiver prints the transferred message after pairing through same-LAN discovery or short-code rendezvous fallback.

Cross-platform launcher forms:

- **Linux/macOS (Bash):** `. <(curl -fsSL https://raw.githubusercontent.com/EL-File4138/Altair-Vega/main/scripts/startup.sh)`; then run `altair-vega <args>` in that shell.
- **Windows PowerShell:** `. ([scriptblock]::Create((irm 'https://raw.githubusercontent.com/EL-File4138/Altair-Vega/main/scripts/startup.ps1')))`; then run `altair-vega <args>` in that session.
- **Custom repo/binary:** set `ALTAIR_VEGA_GITHUB_REPO=<OWNER>/<REPO>`, or pass `--url <binary-url>` / `-Url <binary-url>`.

## Install

Persistent installation currently uses Cargo against the Git repository:

```sh
cargo install --git https://github.com/EL-File4138/Altair-Vega.git altair-vega
```

This builds the native CLI locally and installs `altair-vega` into Cargo's binary directory, usually `~/.cargo/bin`. Linux distribution packaging may be considered in the future.

## Features

- Send text messages between paired peers.
- Use plain, Markdown, or raw preformatted browser-to-browser message rendering; native peers receive plain text only.
- Send and resume file transfers between native and browser peers.
- Sync a native folder between two peers with explicit bidirectional `--join` mode.
- Prefer native same-LAN discovery when available, with short-code rendezvous as fallback.
- Establish direct WebRTC paths inside `iroh` between browser peers and `serve browser-peer` (via short-code rooms, opt-in **Discover nearby** same-network discovery, or **Peer to Peer** two-way QR/text pairing), falling back to stock `iroh` relays when WebRTC is unavailable or blocked.
- Run the native CLI from disposable launcher scripts with RAM-first runtime state where available.
- Use raw `iroh` tickets with `--naked` when bypassing short-code rendezvous is preferred.
- Official builds collect bounded connectivity diagnostics, with native runtime opt-out; diagnostics never include transfer payloads, files, codes, tickets, raw errors, URLs, network addresses, or stable peer IDs.

## Use Cases

- Move a message or file between two machines that cannot see each other directly but can reach the Internet.
- Pair a native CLI with a browser session for ad hoc file receive workflows.
- Keep a folder synchronized between two native peers during a controlled two-peer session.
- Run a disposable native binary without installing long-lived application state on the host.

## Usage And Docs

Use `altair-vega help` for the complete command manual. For common work, start with these workflows:

- **Pair two peers:** run `altair-vega pair` on the first machine, then `altair-vega pair <CODE>` on the second.
- **Send text:** run `altair-vega send text "hello"`, then run `altair-vega receive text <CODE>` on the receiver.
- **Send a file:** run `altair-vega send file ./photo.jpg`, then run `altair-vega receive file <CODE> --output-dir ./downloads`.
- **Sync a folder read-only:** run `altair-vega sync ./source` on the host, then `altair-vega sync ./copy <CODE>` on the follower.
- **Sync a folder both ways:** run `altair-vega sync ./folder` on the host, then `altair-vega sync --join ./folder <CODE>` on the second peer.
- **Bridge a browser session:** open the hosted web app, copy its code, then run `altair-vega serve browser-peer <CODE>`.
- **Host your own web app:** follow `DEPLOYMENT.md` to deploy the static frontend and rendezvous Worker.
- **Develop locally:** follow `DEVELOPMENT.md` for setup, builds, validation, and project structure.
- **Contribute:** follow `CONTRIBUTING.md` for scope, PR expectations, and commit style.

## Configuration

Altair-Vega saves the latest short code or naked ticket in `.altair-pair/pair-state.json`, under the runtime state root when `ALTAIR_VEGA_RUNTIME_ROOT` is set. Commands that omit `CODE` or a naked ticket reuse that state when possible.

Debug native builds default to the local development rendezvous URL. Release native builds, including `cargo install --git`, default to the hosted rendezvous URL. Set `ALTAIR_VEGA_DEFAULT_RENDEZVOUS=<URL>` at build time to change the native default, or pass `--room-url <URL>` at runtime.

Browser builds use `VITE_DEFAULT_RENDEZVOUS_URL` (and optionally `VITE_WEBRTC_STUN_URLS` to override the default STUN servers for browser WebRTC) at build time. See `.env.example` for safe placeholder values.

## Disposable Native Launcher

Altair-Vega has a shared disposable-runtime contract in the Rust core plus platform launchers that feed it.

Launcher behavior:

- The POSIX launcher chooses `XDG_RUNTIME_DIR`, then `/dev/shm`, then the system temp directory; PowerShell uses the Windows temp directory unless `-RuntimeParent` is supplied.
- Each launched child receives its own `ALTAIR_VEGA_RUNTIME_ROOT`. Parent shell environment and profiles are not modified apart from the session `PATH` added by sourcing/dot-sourcing.
- The executable and its SHA-256 sidecar are cached under a key derived from the binary URL, checksum URL, and optional checksum pin. The sidecar is checked before every use, including the first cached run.
- Failed or interrupted commands retain their cache and runtime state for retry. Run `--cleanup` or `-Cleanup` to remove inactive current and prior scopes; active scopes are not removed.
- Cache lifetime follows the login/boot scope, not a universal reboot-deletion promise. Disk-backed temp caches can survive OS cleanup; a no-exec runtime location falls back to the user cache.
- `--keep-runtime` and `-KeepRuntime` remain accepted for backward compatibility but no longer change behavior.

## Connectivity Diagnostics

Official native release builds enable the optional `telemetry` feature and use the HTTPS endpoint embedded at build time. Third-party builds omit it by default. Disable native collection with `--no-telemetry` or `ALTAIR_VEGA_TELEMETRY=0`; this also disables local report collection. With collection enabled, `--diagnostics-output <path>` explicitly writes a sanitized JSON report. When collection cannot be delivered, the native client writes a temporary JSON report instead (mode `600` on POSIX).

The browser app submits the same bounded diagnostics only when its HTTPS `VITE_TELEMETRY_URL` is configured. The **Telemetry** link in Settings explains this behavior. Reports retain at most 96 events (the first 16 and latest 80), are limited to 32 KiB, and use a strict schema of enum, counter, and duration fields. Automatic submission is limited to eight attempts per native process or browser page.

## Contributing

See `CONTRIBUTING.md`. During release hardening, product functionality is frozen; changes should be limited to bug fixes, validation shorthand, packaging, release automation, and documentation.

## Roadmap

- Current focus: release candidate validation, deployment readiness, and artifact preparation.
- Deferred: multi-peer/N-way bidirectional sync.

## Status

This repository is pre-release. The functionality baseline is frozen while release hardening, deployment readiness, and platform validation are completed.

## Verifying Downloads

Release artifacts include SHA-256 checksum files. After downloading a binary and its checksum file, verify it before running:

```sh
sha256sum -c altair-vega-linux-x86_64.sha256
```

Release bundles also include `SHA256SUMS` manifests for checking grouped artifacts:

```sh
sha256sum -c SHA256SUMS
```

## License

Altair-Vega is licensed under the BSD 3-Clause License. See `LICENSE` for details.
