import { SQL } from "bun";

/**
 * PostgreSQL: the music catalog, users and groups, play queues and bookmarks, and plugin
 * storage. (Sessions live in Redis, see src/sessions.ts.) Migrations run forward at
 * startup, recorded in schema_migrations.
 *
 * Timestamps are milliseconds since the epoch (BIGINT), like everywhere else in Noctis.
 */

const MIGRATIONS: string[] = [
  // 1: everything
  `
  CREATE TABLE plugin_data (
    plugin TEXT NOT NULL,
    key TEXT NOT NULL,
    value JSONB NOT NULL,
    PRIMARY KEY (plugin, key)
  );

  CREATE TABLE users (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created BIGINT NOT NULL
  );
  CREATE UNIQUE INDEX users_name ON users (lower(name));

  -- Groups carry permissions; a user has the union of their groups' permissions.
  CREATE TABLE groups (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL DEFAULT '',
    permissions TEXT[] NOT NULL DEFAULT '{}',
    builtin BOOLEAN NOT NULL DEFAULT FALSE
  );
  CREATE TABLE user_groups (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, group_id)
  );

  CREATE TABLE artists (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    sort_name TEXT NOT NULL,
    cover TEXT
  );
  CREATE TABLE albums (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    artist_id TEXT NOT NULL REFERENCES artists(id),
    year INTEGER,
    genre TEXT,
    cover TEXT,
    created BIGINT NOT NULL
  );
  CREATE INDEX albums_artist ON albums (artist_id);
  CREATE TABLE songs (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    album_id TEXT NOT NULL REFERENCES albums(id),
    artist_id TEXT NOT NULL REFERENCES artists(id),
    track INTEGER,
    disc INTEGER,
    year INTEGER,
    genre TEXT,
    duration INTEGER,
    cover TEXT,
    tags JSONB NOT NULL DEFAULT '[]',
    created BIGINT NOT NULL
  );
  CREATE INDEX songs_album ON songs (album_id);
  CREATE INDEX songs_artist ON songs (artist_id);

  -- Where a song can be played from: a provider (a plugin) and the song's id there.
  CREATE TABLE song_sources (
    song_id TEXT NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
    provider TEXT NOT NULL,
    external_id TEXT NOT NULL,
    content_type TEXT,
    suffix TEXT,
    bitrate INTEGER,
    sample_rate INTEGER,
    bit_depth INTEGER,
    channels INTEGER,
    size BIGINT,
    lossless BOOLEAN NOT NULL DEFAULT FALSE,
    PRIMARY KEY (song_id, provider, external_id)
  );
  CREATE INDEX song_sources_provider ON song_sources (provider, external_id);

  CREATE TABLE stars (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    item_id TEXT NOT NULL,
    at BIGINT NOT NULL,
    PRIMARY KEY (user_id, item_id)
  );
  CREATE TABLE ratings (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    item_id TEXT NOT NULL,
    rating INTEGER NOT NULL,
    PRIMARY KEY (user_id, item_id)
  );
  CREATE TABLE plays (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    song_id TEXT NOT NULL,
    at BIGINT NOT NULL
  );
  CREATE INDEX plays_user ON plays (user_id, at DESC);
  CREATE INDEX plays_song ON plays (song_id);

  CREATE TABLE playlists (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    comment TEXT,
    public BOOLEAN NOT NULL DEFAULT FALSE,
    created BIGINT NOT NULL,
    changed BIGINT NOT NULL
  );
  CREATE TABLE playlist_songs (
    playlist_id TEXT NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    song_id TEXT NOT NULL,
    PRIMARY KEY (playlist_id, position)
  );

  -- One saved play queue per user (OpenSubsonic savePlayQueue / getPlayQueue).
  CREATE TABLE play_queues (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    song_ids TEXT[] NOT NULL,
    current_index INTEGER,
    position_ms BIGINT NOT NULL DEFAULT 0,
    changed BIGINT NOT NULL,
    changed_by TEXT NOT NULL DEFAULT ''
  );
  -- A position inside a song (createBookmark / getBookmarks).
  CREATE TABLE bookmarks (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    song_id TEXT NOT NULL,
    position_ms BIGINT NOT NULL,
    comment TEXT,
    created BIGINT NOT NULL,
    changed BIGINT NOT NULL,
    PRIMARY KEY (user_id, song_id)
  );
  `,
  // 2: artist credits supplied separately by providers
  `
  ALTER TABLE songs ADD COLUMN display_artist TEXT;
  CREATE TABLE song_artists (
    song_id TEXT NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
    artist_id TEXT NOT NULL REFERENCES artists(id),
    position INTEGER NOT NULL,
    PRIMARY KEY (song_id, artist_id)
  );
  CREATE INDEX song_artists_artist ON song_artists (artist_id);
  `,
  `
  CREATE TABLE recordings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    mbid UUID UNIQUE
  );
  CREATE TABLE recording_isrcs (
    recording_id UUID REFERENCES recordings(id) ON DELETE CASCADE,
    isrc TEXT NOT NULL,
    PRIMARY KEY (recording_id, isrc)
  );
  CREATE INDEX recording_isrc_lookup ON recording_isrcs(isrc);
  ALTER TABLE songs ADD COLUMN recording_id UUID;
  CREATE TEMP TABLE legacy_identity ON COMMIT DROP AS
    SELECT s.id, CASE WHEN COUNT(DISTINCT lower(src.external_id)) = 1
      THEN min(lower(src.external_id))::uuid END AS mbid
    FROM songs s LEFT JOIN song_sources src ON s.id = src.song_id AND src.provider = 'musicbrainz'
      AND src.external_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    GROUP BY s.id;
  INSERT INTO recordings(mbid) SELECT DISTINCT mbid FROM legacy_identity WHERE mbid IS NOT NULL;
  UPDATE songs s SET recording_id = r.id FROM legacy_identity l JOIN recordings r ON r.mbid = l.mbid WHERE l.id = s.id;
  UPDATE songs SET recording_id = gen_random_uuid() WHERE recording_id IS NULL;
  INSERT INTO recordings(id) SELECT recording_id FROM songs ON CONFLICT DO NOTHING;
  ALTER TABLE songs ALTER COLUMN recording_id SET NOT NULL,
    ADD FOREIGN KEY (recording_id) REFERENCES recordings(id);
  CREATE INDEX songs_recording ON songs(recording_id);
  ALTER TABLE song_sources ADD COLUMN identity JSONB;
  CREATE TABLE provider_artists (
    provider TEXT NOT NULL, external_id TEXT NOT NULL,
    artist_id TEXT REFERENCES artists(id) ON DELETE CASCADE,
    PRIMARY KEY(provider, external_id)
  );
  CREATE TABLE provider_releases (
    provider TEXT NOT NULL, external_id TEXT NOT NULL,
    album_id TEXT REFERENCES albums(id) ON DELETE CASCADE,
    PRIMARY KEY(provider, external_id)
  );
  `,
  `
  CREATE TABLE plugin_jobs (
    plugin TEXT NOT NULL, key TEXT NOT NULL, bucket TEXT NOT NULL,
    priority INTEGER NOT NULL, due BIGINT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    lease UUID, expires BIGINT, error TEXT, failed BOOLEAN NOT NULL DEFAULT FALSE,
    completed BIGINT, processed INTEGER NOT NULL DEFAULT 0, origin TEXT,
    PRIMARY KEY(plugin,key)
  );
  CREATE INDEX plugin_jobs_ready ON plugin_jobs(plugin,priority DESC,due) WHERE NOT failed;
  CREATE TABLE plugin_job_groups (
    plugin TEXT NOT NULL, bucket TEXT NOT NULL, served BIGINT NOT NULL,
    PRIMARY KEY(plugin,bucket)
  );
  `,
  `
  CREATE TABLE recording_changes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    created TIMESTAMPTZ NOT NULL DEFAULT now(),
    reason TEXT NOT NULL,
    before_state JSONB NOT NULL,
    after_state JSONB NOT NULL,
    undone TIMESTAMPTZ
  );
  CREATE TABLE reviewed_credits (
    provider TEXT NOT NULL, external_id TEXT NOT NULL,
    display_credit TEXT NOT NULL, artists JSONB NOT NULL,
    PRIMARY KEY(provider, external_id)
  );
  `,
  `
  CREATE TABLE listening_events (
    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    event_id TEXT NOT NULL,
    song_id TEXT NOT NULL REFERENCES songs(id),
    heard REAL NOT NULL,
    duration REAL NOT NULL,
    outcome TEXT NOT NULL CHECK(outcome IN ('progress','skip','end','stop')),
    counted BOOLEAN NOT NULL DEFAULT false,
    at BIGINT NOT NULL,
    PRIMARY KEY (user_id,event_id)
  );
  CREATE INDEX listening_recent ON listening_events(user_id,at DESC);
  CREATE INDEX listening_song ON listening_events(song_id);
  CREATE TABLE library_preferences (
    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK(kind IN ('save','dislike','block','source')),
    item_id TEXT NOT NULL,
    choice TEXT,
    at BIGINT NOT NULL,
    PRIMARY KEY(user_id,kind,item_id)
  );
  CREATE INDEX preference_item ON library_preferences(item_id);
  `,
];

export type Database = SQL;

export async function openDatabase(url: string): Promise<Database> {
  const sql = new SQL(url, { max: 20 });
  await sql.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('noctis:migrations'))`;
    await tx`CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied BIGINT NOT NULL)`;
    const [{ version }] =
      await tx`SELECT COALESCE(MAX(version), 0)::int AS version FROM schema_migrations`;
    for (let i = version; i < MIGRATIONS.length; i++) {
      await tx.unsafe(MIGRATIONS[i]);
      await tx`INSERT INTO schema_migrations (version, applied) VALUES (${i + 1}, ${Date.now()})`;
    }
  });
  return sql;
}
