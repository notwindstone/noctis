# Contributing

This guide covers local development, tests, formatting, and native builds.

## Requirements

The repository uses Bun workspaces. `mise.toml` lists the managed tools:

- Bun
- Node.js 22
- Java 21
- Rust stable
- `cargo-xwin` on Linux

Capacitor 8 also needs native platform tools:

- Android builds need Android Studio 2025.2.1 or newer, an Android SDK, and API 24 or newer.
  This project compiles and targets API 36.
- iOS builds need macOS, Xcode 26 or newer, Xcode command-line tools, and iOS 15 or newer.
- Tauri builds need Rust and the platform's native WebView dependencies.

The iOS build uses Swift Package Manager and `xtool`. It does not use CocoaPods.

## Set up the repository

With Nix:

```sh
nix develop
```

Without Nix, install the tools listed in `mise.toml` and then run:

```sh
bun install
```

Start the client:

```sh
bun run dev
```

Start the server:

```sh
bun run dev:server
```

The server needs PostgreSQL and Redis. Start the local containers with:

```sh
docker compose up -d
```

## Work with plugins

Pack a client or server plugin:

```sh
bun run pack-plugin examples/plugins/client/youtube-music
```

The archive is written to `dist-plugins/`.

Serve a live plugin collection during development:

```sh
bun run serve-plugins
```

## Test and check changes

Run type checks:

```sh
bun run typecheck
```

Run tests:

```sh
bun test
```

Server tests need PostgreSQL and Redis. Set these variables when the test services do not use
the defaults:

```sh
NOCTIS_TEST_DATABASE_URL=postgres://... \
NOCTIS_TEST_REDIS_URL=redis://... \
bun test
```

Run the linters:

```sh
bun run lint
```

Run the formatter:

```sh
bun run format
bun run format:check
```

Oxfmt uses double quotes and semicolons. Markdown files are excluded from Oxfmt so that long
documentation tables keep their readable layout.

## Build the web client

Build the browser client:

```sh
bun run build:web
```

The output is in `apps/client/dist/`. A Noctis server can serve this build, or you can host it
as static files.

## Build Android

Build and sync the Capacitor project:

```sh
cd apps/client
bun run sync
```

Build a debug APK:

```sh
cd apps/client/android
./gradlew assembleDebug
```

On NixOS, run Gradle through `steam-run` when required:

```sh
steam-run ./gradlew assembleDebug
```

The Android project uses minSdk 24, compileSdk 36, targetSdk 36, and Java 21.

## Build iOS

iOS builds require macOS and Xcode 26 or newer.

From the repository root:

```sh
bun run --cwd apps/client ios
```

Build without installing on a device:

```sh
bun run --cwd apps/client ios:build
```

The iOS project uses `apps/client/ios/Package.swift`, `xtool.yml`, and Swift Package Manager.
The generated Capacitor files stay under `apps/client/ios/App/App`.

## Build the desktop app

Run the desktop app during development:

```sh
bun run dev:desktop
```

Build an installer for the current platform:

```sh
bun run build:desktop
```

Build selected platforms and add a release tag to the file names:

```sh
bun run build-desktop linux windows --tag test
```

Linux builds run on Linux. macOS builds run on macOS. Linux can build the Windows target with
`cargo-xwin`.

## Commit messages

Use [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/).

Examples:

```text
feat: add a service plugin
fix: keep local files inside configured folders
docs: explain the plugin archive format
```
