# Noctis

Noctis is a music client and server that you can reshape with plugins.

The client has a clean default interface, local music support, offline playback, and a
player that adapts from a mini player to a full-screen view. Plugins add music services,
screens, actions, themes, account flows, and native features.

The server builds a catalog from plugins and local files. It exposes an OpenSubsonic API,
supports accounts and permissions, and can require clients to install matching plugins.

Noctis ships without music services enabled. You choose the services and server plugins you
want to use.

## What you can do

### Use the client

- Browse home feeds, search, albums, artists, playlists, and radios.
- Play from a device copy, one of your service accounts, or a server source.
- Download songs for offline playback and keep a local cache.
- Add local music folders on Android and in supported browsers.
- Replace parts of the interface with plugins and themes.
- Use Android predictive back and an adaptive player layout.

The client is built with Vue 3.5 and Capacitor 8. It also runs in the browser and inside
the Tauri desktop app.

### Run a server

- Index local files or service catalogs through server plugins.
- Serve audio to OpenSubsonic clients.
- Keep one catalog entry for a song found in several places.
- Set permissions for users and groups.
- Add routes, providers, scanners, OpenSubsonic extensions, and hooks.
- Require clients to have compatible plugins before they connect.

The server uses Bun, Elysia 2, PostgreSQL, and Redis.

## Try it

See [Contributing](docs/CONTRIBUTING.md) for setup, development, testing, formatting, and
native build instructions.

For the project direction, read [Vision](docs/VISION.md). The planned recommendation and AI
design is in [Recommendations](docs/RECOMMENDATIONS.md).

## Plugins

Plugins are the main way to extend Noctis.

Client plugins can add or replace:

- screens and navigation
- service integrations
- settings sections
- player actions
- item menus
- themes and visual styles
- account and sign-in flows

Server plugins can add:

- catalog providers and scanners
- audio streams
- API routes
- OpenSubsonic extensions
- permissions
- storage
- recommendation hooks

Read the [client plugin guide](docs/PLUGINS.md) and the
[server plugin guide](docs/SERVER-PLUGINS.md) to get started.

## Current limits

- Browser service plugins such as YouTube Music and Spotify need a CORS proxy.
- Recommendation and AI systems are designed but not complete.
- Some native features depend on the platform. See the build notes in
  [Contributing](docs/CONTRIBUTING.md).

## License

No license has been published yet.
