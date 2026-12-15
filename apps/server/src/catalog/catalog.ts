import type { SQL } from "bun";

import type { Database } from "../db";
import { evidence, resolveRecording, type TrackIdentity } from "./identity";
import { PersonalLibrary } from "./personal";

/**
 * The music catalog (PostgreSQL): artists, albums and songs, each song with one or more
 * sources, plus per-user stars, ratings, plays, playlists, play queues and bookmarks.
 *
 * Each song is a track on a release. Tracks with the same recording share playback sources.
 *
 * BIGINT columns are read as float8 so they arrive as numbers.
 */

export interface SourceInput {
  /** Provider id (a plugin's, e.g. "local"). */
  provider: string;
  /** The song's id at that provider (a file path, a video id…). */
  externalId: string;
  contentType?: string;
  suffix?: string;
  /** kbps */
  bitrate?: number;
  sampleRate?: number;
  bitDepth?: number;
  channels?: number;
  size?: number;
  lossless?: boolean;
}

export interface SongInput {
  identity?: TrackIdentity;
  title: string;
  artist: string;
  /** Other credited artists in display order. */
  additionalArtists?: string[];
  /** Original written credit, including separators such as "featuring". */
  displayArtist?: string;
  album?: string;
  /** Defaults to `artist`. */
  albumArtist?: string;
  track?: number;
  disc?: number;
  year?: number;
  genre?: string;
  /** Seconds. */
  duration?: number;
  /** Artwork: an https URL, or "<provider>:<anything>" for the provider's cover(). */
  cover?: string;
  tags?: string[];
  source: SourceInput;
}

export interface SongRow {
  recording_id: string;
  mbid: string | null;
  isrcs: string[];
  id: string;
  title: string;
  album_id: string;
  album_name: string;
  artist_id: string;
  artist_name: string;
  display_artist: string | null;
  additional_artists: { id: string; name: string }[];
  track: number | null;
  disc: number | null;
  year: number | null;
  genre: string | null;
  duration: number | null;
  cover: string | null;
  tags: string[];
  created: number;
  content_type: string | null;
  suffix: string | null;
  bitrate: number | null;
  sample_rate: number | null;
  bit_depth: number | null;
  channels: number | null;
  size: number | null;
  starred: number | null;
  play_count: number;
  rating: number | null;
}

export interface AlbumRow {
  id: string;
  name: string;
  artist_id: string;
  artist_name: string;
  year: number | null;
  genre: string | null;
  cover: string | null;
  created: number;
  song_count: number;
  duration: number;
  starred: number | null;
  play_count: number;
  rating: number | null;
}

export interface ArtistRow {
  id: string;
  name: string;
  sort_name: string;
  cover: string | null;
  album_count: number;
  starred: number | null;
  rating: number | null;
}

export interface SourceRow {
  song_id: string;
  provider: string;
  external_id: string;
  content_type: string | null;
  suffix: string | null;
  bitrate: number | null;
  sample_rate: number | null;
  bit_depth: number | null;
  channels: number | null;
  size: number | null;
  lossless: boolean;
}

export interface PlaylistRow {
  id: string;
  name: string;
  owner_id: number;
  owner: string;
  comment: string | null;
  public: boolean;
  created: number;
  changed: number;
  song_count: number;
  duration: number;
}

export interface PlayQueueRow {
  song_ids: string[];
  current_index: number | null;
  position_ms: number;
  changed: number;
  changed_by: string;
}

export interface BookmarkRow {
  song_id: string;
  position_ms: number;
  comment: string | null;
  created: number;
  changed: number;
}

export type AlbumListType =
  | "random"
  | "newest"
  | "frequent"
  | "recent"
  | "starred"
  | "highest"
  | "alphabeticalByName"
  | "alphabeticalByArtist"
  | "byYear"
  | "byGenre";

const ARTICLES = /^(the|a|an|les|la|le|die|der|das)\s+/i;

function hashId(prefix: string, ...parts: string[]): string {
  const hasher = new Bun.CryptoHasher("sha1");
  hasher.update(parts.map(part => part.trim().toLowerCase()).join("\u0000"));
  return `${prefix}${hasher.digest("hex").slice(0, 20)}`;
}

function providerId(prefix: string, provider: string, ...keys: string[]): string {
  return (
    prefix +
    new Bun.CryptoHasher("sha256")
      .update(JSON.stringify([provider, ...keys]))
      .digest("hex")
      .slice(0, 24)
  );
}

export const artistIdFor = (name: string) => hashId("ar-", name);
export const albumIdFor = (artistId: string, name: string) => hashId("al-", artistId, name);
export const songIdFor = (albumId: string, title: string, disc = 1) =>
  hashId("so-", albumId, title, String(disc));

/** LIKE pattern for a search query (escaped). */
const like = (query: string) => `%${query.replace(/[\\%_]/g, char => `\\${char}`)}%`;

export class Catalog {
  readonly personal: PersonalLibrary;
  constructor(private readonly sql: Database) {
    this.personal = new PersonalLibrary(sql);
  }

  private songSelect(user: number) {
    return this.sql`
      SELECT s.id, s.recording_id, r.mbid,
        ARRAY(SELECT isrc FROM recording_isrcs WHERE recording_id = s.recording_id ORDER BY isrc) AS isrcs,
        s.title, s.album_id, al.name AS album_name, s.artist_id, ar.name AS artist_name,
        s.display_artist,
        COALESCE((
          SELECT jsonb_agg(jsonb_build_object('id', credited.id, 'name', credited.name) ORDER BY credit.position)
          FROM song_artists credit JOIN artists credited ON credited.id = credit.artist_id WHERE credit.song_id = s.id
        ), '[]'::jsonb) AS additional_artists,
        s.track, s.disc, s.year, s.genre, s.duration, s.cover, s.tags, s.created::float8 AS created,
        src.content_type, src.suffix, src.bitrate, src.sample_rate, src.bit_depth, src.channels, src.size::float8 AS size,
        (SELECT at::float8 FROM stars WHERE user_id = ${user} AND item_id = s.id) AS starred,
        (SELECT COUNT(*)::int FROM plays WHERE user_id = ${user} AND song_id = s.id) AS play_count,
        (SELECT rating FROM ratings WHERE user_id = ${user} AND item_id = s.id) AS rating
      FROM songs s
      JOIN recordings r ON r.id = s.recording_id
      JOIN albums al ON al.id = s.album_id
      JOIN artists ar ON ar.id = s.artist_id
      LEFT JOIN LATERAL (
        SELECT src.* FROM songs sibling JOIN song_sources src ON src.song_id = sibling.id WHERE sibling.recording_id = s.recording_id ORDER BY lossless DESC, COALESCE(bitrate, 0) DESC LIMIT 1
      ) src ON TRUE`;
  }

  private albumSelect(user: number) {
    return this.sql`
      SELECT al.id, al.name, al.artist_id, ar.name AS artist_name, al.year, al.genre, al.cover, al.created::float8 AS created,
        (SELECT COUNT(*)::int FROM songs WHERE album_id = al.id) AS song_count,
        (SELECT COALESCE(SUM(duration), 0)::int FROM songs WHERE album_id = al.id) AS duration,
        (SELECT at::float8 FROM stars WHERE user_id = ${user} AND item_id = al.id) AS starred,
        (SELECT COUNT(*)::int FROM plays p JOIN songs x ON x.id = p.song_id WHERE p.user_id = ${user} AND x.album_id = al.id) AS play_count,
        (SELECT rating FROM ratings WHERE user_id = ${user} AND item_id = al.id) AS rating
      FROM albums al
      JOIN artists ar ON ar.id = al.artist_id`;
  }

  /** An artist owns the album or is credited on a track from it. */
  private artistIsOnAlbum(artistId: string | SQL.Query<unknown>) {
    return this.sql`(al.artist_id = ${artistId} OR EXISTS (SELECT 1 FROM songs track WHERE track.album_id=al.id AND track.artist_id=${artistId}) OR EXISTS (
      SELECT 1 FROM song_artists credit JOIN songs track ON track.id = credit.song_id
      WHERE credit.artist_id = ${artistId} AND track.album_id = al.id
    ))`;
  }

  private artistSelect(user: number) {
    return this.sql`
      SELECT ar.id, ar.name, ar.sort_name, ar.cover,
        (SELECT COUNT(*)::int FROM albums al WHERE ${this.artistIsOnAlbum(this.sql`ar.id`)}) AS album_count,
        (SELECT at::float8 FROM stars WHERE user_id = ${user} AND item_id = ar.id) AS starred,
        (SELECT rating FROM ratings WHERE user_id = ${user} AND item_id = ar.id) AS rating
      FROM artists ar`;
  }

  private playlistSelect() {
    return this.sql`
      SELECT pl.id, pl.name, pl.owner_id, u.name AS owner, pl.comment, pl.public, pl.created::float8 AS created, pl.changed::float8 AS changed,
        (SELECT COUNT(*)::int FROM playlist_songs WHERE playlist_id = pl.id) AS song_count,
        (SELECT COALESCE(SUM(s.duration), 0)::int FROM playlist_songs ps JOIN songs s ON s.id = ps.song_id WHERE ps.playlist_id = pl.id) AS duration
      FROM playlists pl JOIN users u ON u.id = pl.owner_id`;
  }

  /** Add a song (or a new source of a song already in the catalog). Returns its id. */
  async upsertSong(input: SongInput, { matchSource = false } = {}): Promise<string> {
    return this.sql.begin(tx => this.writeSong(tx, input, matchSource));
  }

  async writeSong(tx: Database, input: SongInput, matchSource: boolean): Promise<string> {
    const { provider, externalId } = input.source;
    await tx`SELECT pg_advisory_xact_lock(hashtext(${provider}), hashtext(${externalId}))`;
    const identity = evidence(input);
    const keys = [
      identity.artistId,
      identity.albumArtistId,
      ...(identity.additionalArtistIds ?? []),
    ].filter((key): key is string => Boolean(key));
    const links =
      keys.length > 0
        ? await tx`SELECT external_id,artist_id FROM provider_artists WHERE provider=${provider} AND external_id IN ${tx(keys)}`
        : [];
    const aliases = new Map<string, string>(
      links.map((row: { external_id: string; artist_id: string }) => [
        row.external_id,
        row.artist_id,
      ]),
    );
    const [release] = identity.releaseId
      ? await tx`SELECT album_id FROM provider_releases WHERE provider=${provider} AND external_id=${identity.releaseId}`
      : [];
    const [review] = input.displayArtist
      ? await tx`SELECT artists FROM reviewed_credits WHERE provider=${provider} AND external_id=${externalId} AND display_credit=${input.displayArtist}`
      : [];
    const credits: { id: string; name: string }[] | undefined = review?.artists;
    if (credits?.length) {
      input = {
        ...input,
        artist: credits[0].name,
        additionalArtists: credits.slice(1).map(artist => artist.name),
      };
    }
    const title = input.title.trim() || "Unknown title";
    const artistName = input.artist.trim() || "Unknown artist";
    const albumArtistName = input.albumArtist?.trim() || artistName;
    const albumName = input.album?.trim() || title;
    const source = input.source;

    const artistKey = (name: string, key?: string) =>
      key ? (aliases.get(key) ?? providerId("ar-", provider, key)) : artistIdFor(name);
    const artistId = credits?.[0]?.id ?? artistKey(artistName, identity.artistId);
    const reviewedAlbum =
      credits?.length && albumArtistName === input.displayArtist && !identity.albumArtistId;
    const albumArtistId = reviewedAlbum
      ? artistId
      : artistKey(
          albumArtistName,
          identity.albumArtistId ??
            (albumArtistName === artistName ? identity.artistId : undefined),
        );
    const albumId = identity.releaseId
      ? (release?.album_id ?? providerId("al-", provider, identity.releaseId))
      : albumIdFor(albumArtistId, albumName);
    const additionalArtists = new Map(
      (input.additionalArtists ?? [])
        .map(
          (name, index) =>
            [
              credits?.[index + 1]?.id ??
                artistKey(name.trim(), identity.additionalArtistIds?.[index]),
              name.trim(),
            ] as const,
        )
        .filter(([, name]) => name),
    );
    additionalArtists.delete(artistId);
    const now = Date.now();
    const durable =
      matchSource ||
      Boolean(
        identity.artistId ||
        identity.albumArtistId ||
        identity.releaseId ||
        identity.recordingMbid ||
        identity.isrcs.length > 0,
      );
    const edition = identity.releaseId;
    const repeatedRecording = identity.recordingMbid === externalId.toLowerCase();
    const canonicalSongId = songIdFor(albumId, title, input.disc ?? 1);

    const [previous] = await tx`
          SELECT s.id, s.album_id, s.artist_id, s.recording_id, al.artist_id AS album_artist_id,
            EXISTS(SELECT 1 FROM song_sources other WHERE other.song_id=s.id AND
              (other.provider,other.external_id) <> (src.provider,src.external_id)) AS shared
          FROM songs s JOIN albums al ON al.id=s.album_id JOIN song_sources src ON src.song_id = s.id
          WHERE src.provider = ${provider} AND src.external_id = ${externalId}
          AND (${edition ?? null}::text IS NULL OR
            (src.identity->>'releaseId' IS NULL AND (NOT ${repeatedRecording} OR s.album_id=${albumIdFor(artistIdFor(albumArtistName), albumName)}))
            OR (src.identity->>'releaseId'=${edition ?? null} AND (NOT ${repeatedRecording} OR
              (COALESCE(s.disc,1)=${input.disc ?? 1} AND (s.track IS NULL OR s.track=${input.track ?? null} OR ${input.track ?? null}::integer IS NULL)))))
          ORDER BY (s.id = ${canonicalSongId}) DESC, s.created, s.id LIMIT 1 FOR UPDATE OF s`;
    if (previous?.shared && durable) {
      await tx`UPDATE song_sources SET identity=(${JSON.stringify(identity)}::text)::jsonb WHERE song_id=${previous.id} AND provider=${provider} AND external_id=${externalId}`;
      return previous.id as string;
    }
    let songId: string =
      previous?.id ??
      (durable
        ? providerId(
            "so-",
            provider,
            externalId,
            edition ?? "",
            repeatedRecording ? String(input.disc ?? 1) : "",
            repeatedRecording ? String(input.track ?? 0) : "",
          )
        : canonicalSongId);
    if (!durable && !previous) {
      await tx`SELECT pg_advisory_xact_lock(hashtext('legacy-song'),hashtext(${canonicalSongId}))`;
      const [collision] = await tx`SELECT s.id FROM songs s WHERE s.id=${songId} AND
          (s.artist_id<>${artistId} OR s.album_id<>${albumId} OR (s.track IS NOT NULL AND s.track<>${input.track ?? null}::integer)
          OR abs(s.duration-${input.duration === undefined ? null : Math.round(input.duration)}::integer)>2
          OR EXISTS(SELECT 1 FROM song_sources src WHERE src.song_id=s.id AND src.provider=${provider}))`;
      if (collision) songId = providerId("so-", provider, externalId);
    }
    const [stored] = await tx`SELECT recording_id FROM songs WHERE id=${songId} FOR UPDATE`;
    let existingRecording = stored?.recording_id;
    if (!existingRecording && edition && matchSource && !identity.recordingMbid) {
      const recordings = await tx`SELECT DISTINCT s.recording_id FROM songs s
          JOIN song_sources src ON src.song_id=s.id WHERE src.provider=${provider} AND src.external_id=${externalId} LIMIT 2`;
      if (recordings.length === 1) existingRecording = recordings[0].recording_id;
    }
    const recordingId = await resolveRecording(tx, input, identity, existingRecording);
    for (const [id, name] of new Map([
      [artistId, artistName],
      [albumArtistId, reviewedAlbum ? artistName : albumArtistName],
      ...additionalArtists,
    ])) {
      await tx`INSERT INTO artists (id, name, sort_name) VALUES (${id}, ${name}, ${name.replace(ARTICLES, "")}) ON CONFLICT (id) DO NOTHING`;
    }
    await tx`
        INSERT INTO albums (id, name, artist_id, year, genre, cover, created)
        VALUES (${albumId}, ${albumName}, ${albumArtistId}, ${input.year ?? null}, ${input.genre ?? null}, ${input.cover ?? null}, ${now})
        ON CONFLICT (id) DO UPDATE SET year = COALESCE(albums.year, EXCLUDED.year), genre = COALESCE(albums.genre, EXCLUDED.genre), cover = COALESCE(albums.cover, EXCLUDED.cover)`;
    await tx`
        INSERT INTO songs (id, recording_id, title, album_id, artist_id, display_artist, track, disc, year, genre, duration, cover, tags, created)
        VALUES (${songId}, ${recordingId}::uuid, ${title}, ${albumId}, ${artistId}, ${input.displayArtist ?? null}, ${input.track ?? null}, ${input.disc ?? null}, ${input.year ?? null},
          ${input.genre ?? null}, ${input.duration === undefined ? null : Math.round(input.duration)}, ${input.cover ?? null},
          (${JSON.stringify(input.tags ?? [])}::text)::jsonb, ${now})
        ON CONFLICT (id) DO UPDATE SET track = COALESCE(songs.track, EXCLUDED.track), year = COALESCE(songs.year, EXCLUDED.year),
          genre = COALESCE(songs.genre, EXCLUDED.genre), duration = COALESCE(songs.duration, EXCLUDED.duration), cover = COALESCE(songs.cover, EXCLUDED.cover)`;
    const artistKeys = [
      [identity.artistId, artistId],
      [identity.albumArtistId, albumArtistId],
      ...(input.additionalArtists ?? []).map((name, index) => [
        identity.additionalArtistIds?.[index],
        artistKey(name.trim(), identity.additionalArtistIds?.[index]),
      ]),
    ];
    for (const [key, id] of artistKeys) {
      if (key && id && (id === artistId || id === albumArtistId || additionalArtists.has(id)))
        await tx`INSERT INTO provider_artists VALUES (${provider}, ${key}, ${id}) ON CONFLICT DO NOTHING`;
    }
    if (identity.releaseId)
      await tx`INSERT INTO provider_releases VALUES (${provider}, ${identity.releaseId}, ${albumId}) ON CONFLICT DO NOTHING`;
    if (previous && identity.releaseId && previous.album_id === albumId) {
      await tx`UPDATE albums SET name=${albumName}, artist_id=${albumArtistId} WHERE id=${albumId} AND (name<>${albumName} OR artist_id<>${albumArtistId})`;
      if (previous.album_artist_id !== albumArtistId)
        await this.removeEmptyArtists(tx, [previous.album_artist_id]);
    }
    if (previous && durable)
      await tx`UPDATE songs SET title=${title},track=COALESCE(${input.track ?? null},track),disc=COALESCE(${input.disc ?? null},disc) WHERE id=${songId}`;
    if (previous && durable && (previous.artist_id !== artistId || previous.album_id !== albumId)) {
      await tx`UPDATE songs SET artist_id = ${artistId}, album_id = ${albumId} WHERE id = ${songId}`;
      if (previous.album_id !== albumId) {
        const removed = await tx<
          { artist_id: string }[]
        >`DELETE FROM albums al WHERE al.id = ${previous.album_id} AND NOT EXISTS (SELECT 1 FROM songs WHERE album_id = al.id) RETURNING artist_id`;
        if (removed.length > 0) {
          await tx`UPDATE stars SET item_id = ${albumId} WHERE item_id = ${previous.album_id} AND NOT EXISTS (SELECT 1 FROM stars existing WHERE existing.user_id = stars.user_id AND existing.item_id = ${albumId})`;
          await tx`UPDATE ratings SET item_id = ${albumId} WHERE item_id = ${previous.album_id} AND NOT EXISTS (SELECT 1 FROM ratings existing WHERE existing.user_id = ratings.user_id AND existing.item_id = ${albumId})`;
        }
        await this.removeEmptyArtists(
          tx,
          removed.map(row => row.artist_id),
        );
      }
      await this.removeEmptyArtists(tx, [previous.artist_id]);
    }
    if (input.additionalArtists !== undefined || input.displayArtist !== undefined) {
      await tx`UPDATE songs SET display_artist = ${input.displayArtist ?? null} WHERE id = ${songId}`;
      const previousCredits = await tx<
        { artist_id: string }[]
      >`DELETE FROM song_artists WHERE song_id = ${songId} RETURNING artist_id`;
      for (const [position, id] of [...additionalArtists.keys()].entries()) {
        await tx`INSERT INTO song_artists (song_id, artist_id, position) VALUES (${songId}, ${id}, ${position})`;
      }
      await this.removeEmptyArtists(
        tx,
        previousCredits.map(row => row.artist_id),
      );
    }
    await tx`
        INSERT INTO song_sources (song_id, provider, external_id, identity, content_type, suffix, bitrate, sample_rate, bit_depth, channels, size, lossless)
        VALUES (${songId}, ${source.provider}, ${source.externalId}, (${JSON.stringify(identity)}::text)::jsonb, ${source.contentType ?? null}, ${source.suffix ?? null},
          ${source.bitrate ? Math.round(source.bitrate) : null}, ${source.sampleRate ?? null}, ${source.bitDepth ?? null},
          ${source.channels ?? null}, ${source.size ?? null}, ${source.lossless ?? false})
        ON CONFLICT (song_id, provider, external_id) DO UPDATE SET identity=EXCLUDED.identity, content_type = EXCLUDED.content_type, suffix = EXCLUDED.suffix,
          bitrate = EXCLUDED.bitrate, sample_rate = EXCLUDED.sample_rate, bit_depth = EXCLUDED.bit_depth,
          channels = EXCLUDED.channels, size = EXCLUDED.size, lossless = EXCLUDED.lossless`;
    return songId;
  }

  private async removeEmptyArtists(sql: Database, ids?: string[]) {
    if (ids?.length === 0) return;
    const filter = ids ? sql`AND ar.id IN ${sql([...new Set(ids)])}` : sql``;
    await sql`
      DELETE FROM artists ar WHERE NOT EXISTS (SELECT 1 FROM songs WHERE artist_id = ar.id)
            AND NOT EXISTS (SELECT 1 FROM albums WHERE artist_id = ar.id)
            AND NOT EXISTS (SELECT 1 FROM song_artists WHERE artist_id = ar.id)
            AND NOT EXISTS (SELECT 1 FROM library_preferences WHERE item_id=ar.id)
            AND NOT EXISTS (SELECT 1 FROM stars WHERE item_id=ar.id)
            AND NOT EXISTS (SELECT 1 FROM ratings WHERE item_id=ar.id) ${filter}
    `;
  }

  /** Replace a song's tags (e.g. from a tagging plugin). */
  async setTags(songId: string, tags: string[]) {
    await this.sql`UPDATE songs SET tags = (${JSON.stringify(tags)}::text)::jsonb WHERE id = ${songId}`;
  }

  /** Drop a provider's sources (all, or all but those in `keep`), then songs and albums left without any. */
  async removeSources(provider: string, keep?: Set<string>): Promise<number> {
    return await this.sql.begin(async tx => {
      let removed: number;
      if (keep) {
        const rows: { external_id: string }[] =
          await tx`SELECT DISTINCT external_id FROM song_sources WHERE provider = ${provider}`;
        const gone = rows.map(row => row.external_id).filter(id => !keep.has(id));
        removed = 0;
        for (let index = 0; index < gone.length; index += 500) {
          const result =
            await tx`DELETE FROM song_sources WHERE provider = ${provider} AND external_id IN ${tx(gone.slice(index, index + 500))}`;
          removed += result.count;
        }
      } else {
        const result = await tx`DELETE FROM song_sources WHERE provider = ${provider}`;
        removed = result.count;
      }
      await tx`DELETE FROM songs s WHERE NOT EXISTS (SELECT 1 FROM song_sources WHERE song_id = s.id)
        AND NOT EXISTS (SELECT 1 FROM playlist_songs WHERE song_id=s.id)
        AND NOT EXISTS (SELECT 1 FROM stars WHERE item_id IN (s.id,s.album_id,s.artist_id))
        AND NOT EXISTS (SELECT 1 FROM albums al JOIN stars st ON st.item_id=al.artist_id WHERE al.id=s.album_id)
        AND NOT EXISTS (SELECT 1 FROM ratings WHERE item_id IN (s.id,s.album_id,s.artist_id))
        AND NOT EXISTS (SELECT 1 FROM bookmarks WHERE song_id=s.id)
        AND NOT EXISTS (SELECT 1 FROM listening_events WHERE song_id=s.id)
        AND NOT EXISTS (SELECT 1 FROM library_preferences WHERE item_id=s.id)
        AND NOT EXISTS (SELECT 1 FROM plays WHERE song_id=s.id)
        AND NOT EXISTS (SELECT 1 FROM play_queues WHERE s.id=ANY(song_ids))`;
      await tx`DELETE FROM albums al WHERE NOT EXISTS (SELECT 1 FROM songs WHERE album_id = al.id)
        AND NOT EXISTS(SELECT 1 FROM stars WHERE item_id=al.id)
        AND NOT EXISTS(SELECT 1 FROM ratings WHERE item_id=al.id)`;
      await this.removeEmptyArtists(tx);
      return removed;
    });
  }

  async song(id: string, user = 0): Promise<SongRow | null> {
    const [row] = await this.sql`${this.songSelect(user)} WHERE s.id = ${id}`;
    return row ?? null;
  }

  /** Songs by id, in the order given (unknown ids are dropped). */
  async songs(ids: string[], user = 0): Promise<SongRow[]> {
    if (ids.length === 0) return [];
    const rows: SongRow[] =
      await this.sql`${this.songSelect(user)} WHERE s.id IN ${this.sql([...new Set(ids)])}`;
    const byId = new Map(rows.map(row => [row.id, row]));
    return ids.map(id => byId.get(id)).filter((row): row is SongRow => row !== undefined);
  }

  async auditIdentity() {
    return this.sql`WITH candidates AS (
      SELECT s.id,s.recording_id,s.title,s.display_artist,s.artist_id,s.album_id,src.provider,array_agg(src.external_id ORDER BY src.external_id) AS sources,
        CASE WHEN count(*)>1 THEN 'review shared listing'
          WHEN bool_or(src.identity->>'recordingMbid' IS DISTINCT FROM r.mbid::text AND src.identity->>'recordingMbid' IS NOT NULL)
          THEN 'review conflicting recording'
          WHEN bool_or(src.identity IS NULL) THEN 'collect provider evidence'
          ELSE 'review credit' END AS proposal
      FROM songs s JOIN song_sources src ON src.song_id=s.id JOIN recordings r ON r.id=s.recording_id
      LEFT JOIN reviewed_credits rc ON rc.provider=src.provider AND rc.external_id=src.external_id AND rc.display_credit=s.display_artist
      GROUP BY s.id,src.provider
      HAVING count(*)>1 OR bool_or(src.identity IS NULL OR
        (src.identity->>'recordingMbid' IS DISTINCT FROM r.mbid::text AND src.identity->>'recordingMbid' IS NOT NULL)
        OR (rc.provider IS NULL AND src.identity->>'artistId' IS NULL AND s.display_artist ~ '(, | [+&] | feat[.]? )')))
      SELECT c.*,
        (SELECT count(*)::int FROM playlist_songs WHERE song_id=c.id) AS playlists,
        (SELECT count(*)::int FROM plays WHERE song_id=c.id) AS plays,
        (SELECT count(*)::int FROM stars WHERE item_id=c.id) AS stars,
        (SELECT count(*)::int FROM ratings WHERE item_id=c.id) AS ratings,
        (SELECT count(*)::int FROM bookmarks WHERE song_id=c.id) AS bookmarks,
        (SELECT count(*)::int FROM play_queues WHERE c.id=ANY(song_ids)) AS queues
      FROM candidates c ORDER BY c.id,c.provider`;
  }

  async recordingCandidates() {
    return this.sql`WITH repeated AS (
      SELECT artist_id,lower(title) AS title FROM songs
      GROUP BY artist_id,lower(title) HAVING count(DISTINCT recording_id)>1
    )
    SELECT s.artist_id,a.name AS artist,k.title,
      jsonb_agg(jsonb_build_object('songId',s.id,'recordingId',s.recording_id,'albumId',al.id,
        'album',al.name,'duration',s.duration,'mbid',r.mbid,
        'isrcs',ARRAY(SELECT isrc FROM recording_isrcs WHERE recording_id=r.id ORDER BY isrc))
        ORDER BY s.id) AS listings
    FROM repeated k JOIN songs s ON s.artist_id=k.artist_id AND lower(s.title)=k.title
      JOIN artists a ON a.id=s.artist_id JOIN albums al ON al.id=s.album_id
      JOIN recordings r ON r.id=s.recording_id
    GROUP BY s.artist_id,a.name,k.title ORDER BY s.artist_id,k.title`;
  }

  async providerCounts(provider: string) {
    const [row] =
      await this.sql`SELECT count(DISTINCT s.recording_id)::int AS recordings, count(DISTINCT s.album_id)::int AS albums,
      count(DISTINCT s.artist_id)::int AS artists, count(DISTINCT src.external_id)::int AS sources,
      (count(*)-count(DISTINCT s.id))::int AS "extraSourceLinks"
      FROM songs s JOIN song_sources src ON src.song_id=s.id WHERE src.provider=${provider}`;
    return row;
  }

  async sources(songId: string): Promise<SourceRow[]> {
    return await this.sql`
      SELECT q.*,q.size::float8 AS size FROM (
        SELECT DISTINCT ON (src.provider,src.external_id) src.*
        FROM songs target JOIN songs sibling ON sibling.recording_id=target.recording_id
        JOIN song_sources src ON src.song_id=sibling.id WHERE target.id=${songId}
        ORDER BY src.provider,src.external_id,(src.song_id=target.id) DESC
      ) q ORDER BY lossless DESC, COALESCE(bitrate,0) DESC`;
  }

  async album(id: string, user = 0): Promise<AlbumRow | null> {
    const [row] = await this.sql`${this.albumSelect(user)} WHERE al.id = ${id}`;
    return row ?? null;
  }

  async albumSongs(albumId: string, user = 0): Promise<SongRow[]> {
    return await this.sql`${this.songSelect(user)} WHERE s.album_id = ${albumId} ORDER BY COALESCE(s.disc, 1), COALESCE(s.track, 9999), s.title`;
  }

  async artistsById(ids: string[], user: number): Promise<ArtistRow[]> {
    if (ids.length === 0) return [];
    return this.sql`${this.artistSelect(user)} WHERE ar.id IN ${this.sql(ids)} ORDER BY ar.sort_name`;
  }

  async artist(id: string, user = 0): Promise<ArtistRow | null> {
    const [row] = await this.sql`${this.artistSelect(user)} WHERE ar.id = ${id}`;
    return row ?? null;
  }

  /** Artists that have albums, by name without leading articles. */
  async artists(user = 0): Promise<ArtistRow[]> {
    return await this.sql`${this.artistSelect(user)} WHERE EXISTS (SELECT 1 FROM albums al WHERE ${this.artistIsOnAlbum(this.sql`ar.id`)}) ORDER BY lower(ar.sort_name)`;
  }

  async artistAlbums(artistId: string, user = 0): Promise<AlbumRow[]> {
    return await this.sql`${this.albumSelect(user)} WHERE ${this.artistIsOnAlbum(artistId)} ORDER BY COALESCE(al.year, 0) DESC, al.name`;
  }

  /** Songs by an artist, most played on the whole server first. */
  async topSongs(
    artistName: string,
    count: number,
    user = 0,
    artistId?: string,
  ): Promise<SongRow[]> {
    const filter = artistId
      ? this.sql`(s.artist_id=${artistId} OR EXISTS(SELECT 1 FROM song_artists sa WHERE sa.song_id=s.id AND sa.artist_id=${artistId}))`
      : this.sql`lower(ar.name)=lower(${artistName})`;
    return await this.sql`
      ${this.songSelect(user)} WHERE ${filter}
      ORDER BY (SELECT COUNT(*) FROM plays WHERE song_id = s.id) DESC, s.created LIMIT ${count}`;
  }

  async albumList(
    type: AlbumListType,
    options: { size: number; offset: number; fromYear?: number; toYear?: number; genre?: string },
    user = 0,
  ): Promise<AlbumRow[]> {
    const sql = this.sql;
    let where = sql``;
    let order = sql`lower(al.name)`;
    switch (type) {
      case "random": {
        order = sql`random()`;
        break;
      }
      case "newest": {
        order = sql`al.created DESC`;
        break;
      }
      case "frequent": {
        where = sql`WHERE al.play_count > 0`;
        order = sql`al.play_count DESC`;
        break;
      }
      case "recent": {
        where = sql`WHERE al.play_count > 0`;
        order = sql`(SELECT MAX(p.at) FROM plays p JOIN songs x ON x.id = p.song_id WHERE p.user_id = ${user} AND x.album_id = al.id) DESC`;
        break;
      }
      case "starred": {
        where = sql`WHERE al.starred IS NOT NULL`;
        order = sql`al.starred DESC`;
        break;
      }
      case "highest": {
        where = sql`WHERE al.rating IS NOT NULL`;
        order = sql`al.rating DESC`;
        break;
      }
      case "alphabeticalByArtist": {
        order = sql`lower(al.artist_name), lower(al.name)`;
        break;
      }
      case "byYear": {
        const from = options.fromYear ?? 0;
        const to = options.toYear ?? 9999;
        where = sql`WHERE al.year BETWEEN ${Math.min(from, to)} AND ${Math.max(from, to)}`;
        order = from <= to ? sql`al.year, al.name` : sql`al.year DESC, al.name`;
        break;
      }
      case "byGenre": {
        where = sql`WHERE lower(al.genre) = lower(${options.genre ?? ""})`;
        break;
      }
    }
    // Wrapped, so the computed columns can be filtered and sorted on.
    return await sql`SELECT * FROM (${this.albumSelect(user)}) al ${where} ORDER BY ${order} LIMIT ${options.size} OFFSET ${options.offset}`;
  }

  async randomSongs(
    options: { size: number; genre?: string; fromYear?: number; toYear?: number },
    user = 0,
  ): Promise<SongRow[]> {
    const sql = this.sql;
    const genre = options.genre ? sql`AND lower(s.genre) = lower(${options.genre})` : sql``;
    const from = options.fromYear === undefined ? sql`` : sql`AND s.year >= ${options.fromYear}`;
    const to = options.toYear === undefined ? sql`` : sql`AND s.year <= ${options.toYear}`;
    return await sql`${this.songSelect(user)} WHERE TRUE ${genre} ${from} ${to} ORDER BY random() LIMIT ${options.size}`;
  }

  async songsByGenre(genre: string, count: number, offset: number, user = 0): Promise<SongRow[]> {
    return await this.sql`${this.songSelect(user)} WHERE lower(s.genre) = lower(${genre}) ORDER BY s.title LIMIT ${count} OFFSET ${offset}`;
  }

  async genres(): Promise<{ value: string; songCount: number; albumCount: number }[]> {
    return await this.sql`
      SELECT MIN(genre) AS value, COUNT(*)::int AS "songCount", COUNT(DISTINCT album_id)::int AS "albumCount"
      FROM songs WHERE genre IS NOT NULL AND genre <> '' GROUP BY lower(genre) ORDER BY lower(MIN(genre))`;
  }

  /**
   * Every word has to match somewhere (title, artist or album), so "queen bohemian
   * rhapsody" finds the song; whole-query title matches come first.
   */
  async search(
    query: string,
    counts: { artist: [number, number]; album: [number, number]; song: [number, number] },
    user = 0,
  ) {
    const text = query.trim().replace(/^"|"$/g, "");
    const whole = like(text);
    const words = this.sql.array(
      text
        ? text
            .split(/\s+/)
            .filter(Boolean)
            .map(word => like(word))
        : ["%"],
      "text",
    );
    const [artists, albums, songs] = await Promise.all([
      counts.artist[0] > 0
        ? this.sql`${this.artistSelect(user)} WHERE ar.name ILIKE ALL(${words}) ORDER BY (ar.name ILIKE ${whole}) DESC, lower(ar.sort_name) LIMIT ${counts.artist[0]} OFFSET ${counts.artist[1]}`
        : [],
      counts.album[0] > 0
        ? this.sql`${this.albumSelect(user)} WHERE concat_ws(' ', al.name, ar.name) ILIKE ALL(${words}) ORDER BY (al.name ILIKE ${whole}) DESC, lower(al.name) LIMIT ${counts.album[0]} OFFSET ${counts.album[1]}`
        : [],
      counts.song[0] > 0
        ? this.sql`${this.songSelect(user)} WHERE concat_ws(' ', s.title, ar.name, al.name, s.display_artist) ILIKE ALL(${words}) ORDER BY (s.title ILIKE ${whole}) DESC, lower(s.title) LIMIT ${counts.song[0]} OFFSET ${counts.song[1]}`
        : [],
    ]);
    return {
      artists: artists as ArtistRow[],
      albums: albums as AlbumRow[],
      songs: songs as SongRow[],
    };
  }

  async counts(): Promise<{ songs: number; albums: number; artists: number }> {
    const [row] =
      await this.sql`SELECT (SELECT COUNT(*)::int FROM songs) AS songs, (SELECT COUNT(*)::int FROM albums) AS albums, (SELECT COUNT(*)::int FROM artists) AS artists`;
    return row;
  }

  /** Which kind of item an id is, from its prefix. */
  kindOf(id: string): "song" | "album" | "artist" | "playlist" | null {
    if (id.startsWith("so-")) return "song";
    if (id.startsWith("al-")) return "album";
    if (id.startsWith("ar-")) return "artist";
    if (id.startsWith("pl-")) return "playlist";
    return null;
  }

  /** The artwork reference for any item id (falling back from song to album, artist to album). */
  async coverOf(id: string): Promise<string | null> {
    let row;
    switch (this.kindOf(id)) {
      case "song": {
        [row] =
          await this.sql`SELECT COALESCE(s.cover, al.cover) AS cover FROM songs s JOIN albums al ON al.id = s.album_id WHERE s.id = ${id}`;
        break;
      }
      case "album": {
        [row] =
          await this.sql`SELECT COALESCE(cover, (SELECT cover FROM songs WHERE album_id = ${id} AND cover IS NOT NULL LIMIT 1)) AS cover FROM albums WHERE id = ${id}`;
        break;
      }
      case "artist": {
        [row] =
          await this.sql`SELECT COALESCE(cover, (SELECT cover FROM albums al WHERE ${this.artistIsOnAlbum(id)} AND al.cover IS NOT NULL LIMIT 1)) AS cover FROM artists WHERE id = ${id}`;
        break;
      }
    }
    return row?.cover ?? null;
  }

  async star(user: number, ids: string[], starred: boolean) {
    await this.sql.begin(async tx => {
      for (const id of ids) {
        const kind = this.kindOf(id);
        if (!kind || kind === "playlist") continue;
        await (starred
          ? tx`INSERT INTO stars (user_id, kind, item_id, at) VALUES (${user}, ${kind}, ${id}, ${Date.now()}) ON CONFLICT DO NOTHING`
          : tx`DELETE FROM stars WHERE user_id = ${user} AND item_id = ${id}`);
      }
    });
  }

  async starred(user: number) {
    const rows: { kind: string; item_id: string }[] =
      await this.sql`SELECT kind, item_id FROM stars WHERE user_id = ${user} ORDER BY at DESC`;
    const ids = (kind: string) => rows.filter(row => row.kind === kind).map(row => row.item_id);
    const artists =
      ids("artist").length > 0
        ? await this.sql`${this.artistSelect(user)} WHERE ar.id IN ${this.sql(ids("artist"))}`
        : [];
    const albums =
      ids("album").length > 0
        ? await this.sql`${this.albumSelect(user)} WHERE al.id IN ${this.sql(ids("album"))}`
        : [];
    return {
      artists: artists as ArtistRow[],
      albums: albums as AlbumRow[],
      songs: await this.songs(ids("song"), user),
    };
  }

  async setRating(user: number, id: string, rating: number) {
    await (rating === 0
      ? this.sql`DELETE FROM ratings WHERE user_id = ${user} AND item_id = ${id}`
      : this.sql`INSERT INTO ratings (user_id, item_id, rating) VALUES (${user}, ${id}, ${rating}) ON CONFLICT (user_id, item_id) DO UPDATE SET rating = EXCLUDED.rating`);
  }

  async scrobble(user: number, songId: string, at = Date.now()) {
    await this.sql`INSERT INTO plays (user_id, song_id, at) VALUES (${user}, ${songId}, ${at})`;
  }

  /** A user's recent plays, newest first. */
  async recentPlays(user: number, limit: number): Promise<{ song_id: string; at: number }[]> {
    return await this.sql`SELECT song_id, at::float8 AS at FROM plays WHERE user_id = ${user} ORDER BY at DESC LIMIT ${limit}`;
  }

  /** Songs other listeners of `songId` also played, by how many shared listeners. */
  async coPlayed(songId: string, limit: number): Promise<{ song_id: string; score: number }[]> {
    return await this.sql`
      SELECT p2.song_id, COUNT(DISTINCT p2.user_id)::int AS score
      FROM plays p1 JOIN plays p2 ON p2.user_id = p1.user_id AND p2.song_id <> p1.song_id
      WHERE p1.song_id = ${songId} GROUP BY p2.song_id ORDER BY score DESC LIMIT ${limit}`;
  }

  /** Song ids sharing artist, genre, tags or era with `song`, best matches first. */
  async similarTo(song: SongRow, limit: number): Promise<string[]> {
    const tags = this.sql.array(song.tags.length > 0 ? song.tags : [""], "text");
    const rows: { id: string }[] = await this.sql`
      SELECT s.id FROM songs s WHERE s.id <> ${song.id} AND s.album_id <> ${song.album_id}
      ORDER BY
        (CASE WHEN s.artist_id = ${song.artist_id} THEN 2 ELSE 0 END)
        + (CASE WHEN ${song.genre}::text IS NOT NULL AND lower(s.genre) = lower(${song.genre}::text) THEN 3 ELSE 0 END)
        + (SELECT COUNT(*) FROM jsonb_array_elements_text(s.tags) t WHERE t = ANY(${tags})) * 2
        + (CASE WHEN ${song.year}::int IS NOT NULL AND s.year BETWEEN ${song.year}::int - 5 AND ${song.year}::int + 5 THEN 1 ELSE 0 END) DESC,
        random()
      LIMIT ${limit}`;
    return rows.map(row => row.id);
  }

  async playlists(user: number): Promise<PlaylistRow[]> {
    return await this.sql`${this.playlistSelect()} WHERE pl.owner_id = ${user} OR pl.public ORDER BY pl.changed DESC`;
  }

  async playlist(id: string): Promise<PlaylistRow | null> {
    const [row] = await this.sql`${this.playlistSelect()} WHERE pl.id = ${id}`;
    return row ?? null;
  }

  async playlistSongIds(id: string): Promise<string[]> {
    const rows: { song_id: string }[] =
      await this.sql`SELECT song_id FROM playlist_songs WHERE playlist_id = ${id} ORDER BY position`;
    return rows.map(row => row.song_id);
  }

  async createPlaylist(owner: number, name: string, songIds: string[]): Promise<string> {
    const id = `pl-${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
    const now = Date.now();
    await this.sql`INSERT INTO playlists (id, name, owner_id, created, changed) VALUES (${id}, ${name}, ${owner}, ${now}, ${now})`;
    await this.setPlaylistSongs(id, songIds);
    return id;
  }

  async setPlaylistSongs(id: string, songIds: string[]) {
    await this.sql.begin(async tx => {
      await tx`DELETE FROM playlist_songs WHERE playlist_id = ${id}`;
      for (const [position, song] of songIds.entries())
        await tx`INSERT INTO playlist_songs (playlist_id, position, song_id) VALUES (${id}, ${position}, ${song})`;
      await tx`UPDATE playlists SET changed = ${Date.now()} WHERE id = ${id}`;
    });
  }

  async updatePlaylist(id: string, fields: { name?: string; comment?: string; public?: boolean }) {
    await this.sql`
      UPDATE playlists SET name = COALESCE(${fields.name ?? null}, name), comment = COALESCE(${fields.comment ?? null}, comment),
        public = COALESCE(${fields.public ?? null}::boolean, public), changed = ${Date.now()}
      WHERE id = ${id}`;
  }

  async deletePlaylist(id: string) {
    await this.sql`DELETE FROM playlists WHERE id = ${id}`;
  }

  async playQueue(user: number): Promise<PlayQueueRow | null> {
    const [row] =
      await this.sql`SELECT song_ids, current_index, position_ms::float8 AS position_ms, changed::float8 AS changed, changed_by FROM play_queues WHERE user_id = ${user}`;
    return row ?? null;
  }

  /** Save (or with no songs, clear) a user's play queue. */
  async savePlayQueue(
    user: number,
    queue: {
      songIds: string[];
      currentIndex: number | null;
      positionMs: number;
      changedBy: string;
    },
  ) {
    if (queue.songIds.length === 0) {
      await this.sql`DELETE FROM play_queues WHERE user_id = ${user}`;
      return;
    }
    await this.sql`
      INSERT INTO play_queues (user_id, song_ids, current_index, position_ms, changed, changed_by)
      VALUES (${user}, ${this.sql.array(queue.songIds, "text")}, ${queue.currentIndex}, ${Math.max(0, Math.round(queue.positionMs))}, ${Date.now()}, ${queue.changedBy.slice(0, 100)})
      ON CONFLICT (user_id) DO UPDATE SET song_ids = EXCLUDED.song_ids, current_index = EXCLUDED.current_index,
        position_ms = EXCLUDED.position_ms, changed = EXCLUDED.changed, changed_by = EXCLUDED.changed_by`;
  }

  async bookmarks(user: number): Promise<BookmarkRow[]> {
    return await this.sql`SELECT song_id, position_ms::float8 AS position_ms, comment, created::float8 AS created, changed::float8 AS changed FROM bookmarks WHERE user_id = ${user} ORDER BY changed DESC`;
  }

  async saveBookmark(user: number, songId: string, positionMs: number, comment?: string) {
    const now = Date.now();
    await this.sql`
      INSERT INTO bookmarks (user_id, song_id, position_ms, comment, created, changed)
      VALUES (${user}, ${songId}, ${Math.max(0, Math.round(positionMs))}, ${comment ?? null}, ${now}, ${now})
      ON CONFLICT (user_id, song_id) DO UPDATE SET position_ms = EXCLUDED.position_ms, comment = EXCLUDED.comment, changed = EXCLUDED.changed`;
  }

  async deleteBookmark(user: number, songId: string) {
    await this.sql`DELETE FROM bookmarks WHERE user_id = ${user} AND song_id = ${songId}`;
  }
}
