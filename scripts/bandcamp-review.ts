import { SQL } from "bun";

import { Catalog, type SongInput } from "../apps/server/src/catalog/catalog";

interface Review {
  artists: Record<string, string>;
  releases: Record<string, string>;
  tracks: {
    songId: string;
    song: SongInput;
    split?: boolean;
    credits?: { id: string; name: string }[];
  }[];
}

const [path, flag] = process.argv.slice(2);
if (!path || !process.env.NOCTIS_DATABASE_URL)
  throw new Error("Specify a reviewed JSON file and set NOCTIS_DATABASE_URL");
const plan: Review = await Bun.file(path).json();
const retained = new Set(plan.tracks.filter(track => !track.split).map(track => track.songId));
for (const track of plan.tracks)
  if (track.split && !retained.has(track.songId))
    throw new Error("Review both sides of each shared listing");
const sql = new SQL(process.env.NOCTIS_DATABASE_URL);
const catalog = new Catalog(sql);
const preview = new Error("preview");
const report = { applied: flag === "--apply", processed: 0, splits: 0, credits: 0 };
try {
  await sql.begin(async tx => {
    await tx`SET LOCAL lock_timeout='5s'`;
    await tx`LOCK TABLE songs,song_sources,albums,artists,provider_artists,provider_releases,reviewed_credits IN SHARE ROW EXCLUSIVE MODE`;
    for (const [key, id] of Object.entries(plan.artists)) {
      const result = await tx`INSERT INTO provider_artists VALUES ('bandcamp',${key},${id})
     ON CONFLICT(provider,external_id) DO UPDATE SET artist_id=EXCLUDED.artist_id
     WHERE provider_artists.artist_id=EXCLUDED.artist_id RETURNING artist_id`;
      if (result.length === 0) throw new Error("Artist mapping changed: " + key);
    }
    for (const [key, id] of Object.entries(plan.releases)) {
      const result = await tx`INSERT INTO provider_releases VALUES ('bandcamp',${key},${id})
     ON CONFLICT(provider,external_id) DO UPDATE SET album_id=EXCLUDED.album_id
     WHERE provider_releases.album_id=EXCLUDED.album_id RETURNING album_id`;
      if (result.length === 0) throw new Error("Release mapping changed: " + key);
    }
    for (const { songId, song, split, credits } of plan.tracks) {
      const { provider, externalId } = song.source;
      const release = song.identity?.releaseId;
      if (provider !== "bandcamp" || !release || !song.displayArtist)
        throw new Error("Missing Bandcamp metadata");
      const rows = await tx`SELECT src.song_id,src.identity->>'releaseId' AS edition,
     (SELECT count(*)::int FROM song_sources WHERE song_id=src.song_id) AS links
     FROM song_sources src WHERE src.provider='bandcamp' AND src.external_id=${externalId}`;
      const row = rows[0];
      if (rows.length !== 1 || (row.edition && row.edition !== release))
        throw new Error("Ambiguous release: " + externalId);
      if (split && row.song_id === songId) {
        if (row.links !== 2) throw new Error("Expected a shared listing: " + songId);
        await tx`DELETE FROM song_sources WHERE song_id=${songId} AND provider='bandcamp' AND external_id=${externalId}`;
        report.splits++;
      } else if (row.links !== 1 || (row.song_id !== songId && !(split && row.edition === release)))
        throw new Error("Review changed listing: " + externalId);
      if (credits) {
        if (credits.length === 0 || credits.some(c => !c.name.trim() || !c.id))
          throw new Error("Invalid credits");
        await tx`INSERT INTO reviewed_credits VALUES ('bandcamp',${externalId},${song.displayArtist},(${JSON.stringify(credits)}::text)::jsonb)
     ON CONFLICT(provider,external_id) DO UPDATE SET artists=EXCLUDED.artists,display_credit=EXCLUDED.display_credit`;
        report.credits++;
      }
      const id = await catalog.writeSong(tx, song, true);
      if (split ? id === songId : id !== songId)
        throw new Error("Unexpected listing: " + externalId);
      report.processed++;
    }
    if (!report.applied) throw preview;
  });
} catch (error) {
  if (error !== preview) throw error;
} finally {
  await sql.close();
}
console.log(report);
