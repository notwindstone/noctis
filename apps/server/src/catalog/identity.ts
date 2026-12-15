import type { Database } from "../db";
import type { SongInput } from "./catalog";

export interface TrackIdentity {
  recordingMbid?: string;
  isrcs?: string[];
  releaseId?: string;
  artistId?: string;
  albumArtistId?: string;
  additionalArtistIds?: (string | undefined)[];
  ownerId?: string;
  labelId?: string;
}

export function evidence(input: SongInput) {
  const identity = input.identity;
  const raw =
    identity?.recordingMbid ??
    (input.source.provider === "musicbrainz" ? input.source.externalId : undefined);
  const mbid = raw?.trim().toLowerCase();
  const codes = (identity?.isrcs ?? [])
    .map(code => code.trim().toUpperCase().replaceAll("-", ""))
    .filter(code => /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(code));
  return {
    ...identity,
    recordingMbid:
      mbid && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(mbid) ? mbid : undefined,
    isrcs: [...new Set(codes)].sort(),
  };
}

export async function resolveRecording(
  sql: Database,
  input: SongInput,
  identity: ReturnType<typeof evidence>,
  existing?: string,
) {
  const { recordingMbid: mbid, isrcs } = identity;
  // Take identifier locks in the same order for concurrent imports.
  for (const key of [...isrcs, ...(mbid ? [mbid] : [])]) {
    await sql`SELECT pg_advisory_xact_lock(hashtext('recording'), hashtext(${key}))`;
  }
  let id = existing;
  if (mbid) {
    const [known] = await sql`SELECT id FROM recordings WHERE mbid = ${mbid}::uuid`;
    if (known && id && known.id !== id) return id;
    id ??= known?.id;
  }
  // An ISRC can be reused. Require one candidate with matching credits, title and duration.
  if (!id && isrcs.length > 0 && input.duration && input.duration > 0) {
    const candidates = await sql`
      SELECT DISTINCT r.id, r.mbid FROM recording_isrcs i JOIN recordings r ON r.id = i.recording_id
      JOIN songs s ON s.recording_id = r.id JOIN artists a ON a.id = s.artist_id
      JOIN albums al ON al.id=s.album_id
      WHERE i.isrc IN ${sql(isrcs)} AND lower(s.title) = lower(${input.title.trim()})
        AND lower(a.name) = lower(${input.artist.trim()})
        AND (lower(al.name)=lower(${input.album?.trim() ?? ""}) OR
          concat_ws(' ',al.name,${input.album ?? ""}::text) !~* '\\m(live|demo|remaster(ed)?|remix(es)?|acoustic|instrumental|edit|version)s?\\M')
        AND NOT EXISTS (SELECT 1 FROM song_sources src WHERE src.song_id=s.id
          AND src.provider=${input.source.provider} AND src.identity->>'artistId'<>${identity.artistId ?? null})
        AND abs(s.duration - ${Math.round(input.duration)}::integer) <= 2
      LIMIT 2
    `;
    const candidate = candidates[0];
    if (candidates.length === 1 && (!mbid || !candidate.mbid || candidate.mbid === mbid))
      id = candidate.id;
  }
  if (!id) {
    const [created] =
      await sql`INSERT INTO recordings(mbid) VALUES (${mbid ?? null}::uuid) RETURNING id`;
    id = created.id as string;
  } else if (mbid) {
    const [confirmed] = await sql`
      UPDATE recordings SET mbid = ${mbid}::uuid
            WHERE id = ${id}::uuid AND (mbid IS NULL OR mbid = ${mbid}::uuid) RETURNING id
    `;
    if (!confirmed) return id;
  }
  for (const code of isrcs) {
    await sql`INSERT INTO recording_isrcs VALUES (${id}::uuid, ${code}) ON CONFLICT DO NOTHING`;
  }
  return id;
}
