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

Plugin examples live in [client](examples/plugins/client) and [server](examples/plugins/server).
Examples with both halves, such as Server Charts, live in the server folder.
`bun run pack-plugin --all` builds both groups into `dist-plugins`.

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

## Plugin setup

### Catalog Totals

Catalog Totals shows the number of songs, artists and albums in the connected Noctis
server catalog under **Settings → Catalog totals**. It loads totals when the page
opens. Use **Refresh totals** to see changes from imports or background scans.

Build the plugin with `bun run pack-plugin examples/plugins/client/catalog-totals`. In
**Settings → Plugins → Install from file**, select
`dist-plugins/catalog-totals.noctis` and enable it.

### Bandcamp Indexer

Pack with `bun run pack-plugin examples/plugins/server/bandcamp-indexer`, copy
`dist-plugins/bandcamp-indexer.noctis` into the server's plugins directory and
restart Noctis.

Send a public `*.bandcamp.com` artist, album or track URL to start an import.
The account needs `bandcamp-indexer.import`.

```sh
curl -X POST http://localhost:4747/api/plugins/bandcamp-indexer/import \
  -H "Authorization: Bearer ${NOCTIS_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"url":"https://fourtet.bandcamp.com/album/three"}'
```

Bandcamp Discover seeds the queue automatically when it runs low. Set
`BANDCAMP_DISCOVER=false` to disable discovery. Noctis searches by signed-in users
also look up Bandcamp matches. Exact artist matches prioritize discovered releases.
Search and artist pages refresh while imports are pending. To keep catalog searches local,
turn off **Settings → Server → Search connected music services**. The server can disable
Bandcamp search indexing with `BANDCAMP_INDEX_SEARCHES=false`. The Bandcamp client
plugin has a separate search proxy and offers playback through **Play from** where available.

The crawler reads public release links and embedded discography grids. Manual imports and
searches take priority. Background work finishes started Bandcamp sites before exploring
unseen ones. Every fourth background turn checks an overdue discography when available.
Newly queued releases from those checks go first. One turn in twenty is reserved for
overdue release metadata. PostgreSQL retains the queue, retries and rescan dates across
restarts. Background work defaults to one page per minute (`BANDCAMP_CRAWL_INTERVAL_MS`). See
`GET /api/plugins/bandcamp-indexer/status` for progress.

### Recording identity and recommendations

The server migrates the catalog at startup. Back up the database before upgrading.
Song IDs remain valid across the migration. Administrators with `users.manage` can inspect
`GET /api/noctis/v1/admin/catalog/identity` for possible duplicates and saved references.
This report is read-only. See [the identity review commands](docs/SERVER-PLUGINS.md#review-catalog-identities)
for reversible recording changes and the [catalog roadmap](docs/VISION.md#catalog-roadmap)
for open work. Before upgrading a populated server, verify a database restore on isolated
services and test the matching server and plugins there. Compare song IDs, source links,
saved items and queued work before and after the migration.

Sign in to a Noctis server and open **Library → Server library** for saved recordings,
albums, followed artists, listening statistics and hidden items. Use a song’s menu to
save an edition or hide the recording from recommendations. Likes remain separate.
On a connected music service’s Liked songs page, **Import to server** saves exact matches
from the loaded tracks. The server needs a matching catalog provider for that service.

**For You** and song radio use the [built-in personal ranking](docs/RECOMMENDATIONS.md#personal-ranking).
Pause history in Settings to stop sending new listening events.

Optionally set `NOCTIS_RECOMMENDATION_URL=http://ranker:8000` to rank recommendations
with a trusted external service. This shares recent listening metadata. See the
[Docker and HTTP contract](docs/RECOMMENDATIONS.md#connect-a-model-today).

### SoundCloud Indexer

Pack the standalone server plugin with `bun run pack-plugin examples/plugins/server/soundcloud-indexer`.
Copy `dist-plugins/soundcloud-indexer.noctis` into the server's plugins directory and
restart the server. Imports use public metadata from SoundCloud's web API.

Send `POST /api/plugins/soundcloud-indexer/import` with a Noctis bearer token for an
account with `soundcloud-indexer.import` (admins have it). Use either a search term or
a public `https://soundcloud.com` permalink to a track, playlist, album or profile.

```sh
curl -X POST http://localhost:4747/api/plugins/soundcloud-indexer/import \
  -H "Authorization: Bearer ${NOCTIS_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"query":"ambient","limit":100}'
```

The job returns HTTP 202. Poll `GET /api/plugins/soundcloud-indexer/status` with the
same token for its state, indexed count and any error. The optional `limit` defaults
to 100 and accepts 1–500 tracks. Each job scans up to 20 pages of search or profile
results, or up to the first 1,000 entries of a playlist. Tracks saved before an
upstream error remain searchable, and rerunning the import upserts the same sources.
Noctis clients with the SoundCloud client plugin can play the indexed sources through
**Play from**.

Set `SOUNDCLOUD_INDEX_SEARCHES=true` to also import from the Noctis server search.
A search of at least three characters by an account with `soundcloud-indexer.import`
can index up to 25 tracks from one SoundCloud page. Noctis waits up to four seconds
for the import. If it takes longer, repeat the search after the job finishes.
Each query is looked up at most once per hour while it remains in the search cache.

Set `SOUNDCLOUD_CRAWL=true` to enable the background crawler. Imports and indexed
searches seed its queue from public profiles, playlists, albums and tracks. It
explores artists' uploads, releases and reposts, playlist tracks and their uploaders,
and related-track recommendations. It indexes metadata using the same catalog as manual
imports. Start it with an import of a public SoundCloud profile or playlist URL.

The crawler saves its queue and recently visited targets in PostgreSQL so it can
resume after a restart. It processes one bounded batch per minute by default and
shares SoundCloud request pacing with imports. Set `SOUNDCLOUD_CRAWL_INTERVAL_MS` to
change the delay after each batch, from 1,000 to 3,600,000 milliseconds. Use
`GET /api/plugins/soundcloud-indexer/crawl/status` with the import permission to
check the queue, indexed count, failed targets and latest error.

### MusicBrainz

Pack with `bun run pack-plugin examples/plugins/server/musicbrainz`, copy the archive into
the server's plugins directory and restart the server.

OpenSubsonic `search3` and `search2` queries of at least three characters also search
MusicBrainz, with a default wait of 2,500 ms. Set `MUSICBRAINZ_SEARCH_TIMEOUT_MS` to
change the wait or `MUSICBRAINZ_INDEX_SEARCHES=false` to disable indexing on search.
MusicBrainz interprets the query as artist and title in either order. The plugin
prefers official studio releases and looks up each query at most once a week.

Send `POST /api/plugins/musicbrainz/import` with `{"release":"<MBID>"}` or
`{"artist":"<MBID>"}` to import a release or an artist's official studio albums. The
request needs `musicbrainz.import`. Check progress with
`GET /api/plugins/musicbrainz/status`. The plugin makes one request per second and
backs off on HTTP 503. Set `MUSICBRAINZ_CONTACT` to the URL or email address that should
appear in its User-Agent.

### Local Library

Pack with `bun run pack-plugin examples/plugins/server/local-library` and install the
archive in the server's plugins directory. Set
`LOCAL_LIBRARY_DIRS` to a colon-separated list of directories on first start. To
change directories later, send `PUT /api/plugins/local-library/directories` with
`{"directories":[...]}` and the `local-library.manage` permission. Start a rescan
with OpenSubsonic `startScan` or `POST /api/plugins/local-library/scan`.

## Current limits

- Browser service plugins such as YouTube Music and Spotify need a CORS proxy.
- Recommendation and AI systems are designed but not complete.
- Some native features depend on the platform. See the build notes in
  [Contributing](docs/CONTRIBUTING.md).

## License

No license has been published yet.
