import type { Database } from "../db";

interface ListeningEvent {
  eventId: string;
  songId: string;
  outcome: "progress" | "skip" | "stop" | "end";
  heard: number;
  duration: number;
}

export type Preference = "save" | "dislike" | "block" | "source" | "follow" | "album";

function add(map: Map<string, number>, key: string, score: number) {
  if (key) map.set(key, (map.get(key) ?? 0) + score);
}
function weights(map: Map<string, number>) {
  return Object.fromEntries(
    [...map].map(([key, value]) => [key, Math.sign(value) * Math.log2(1 + Math.abs(value))]),
  );
}

export class PersonalLibrary {
  constructor(private readonly sql: Database) {}

  async listen(user: number, event: ListeningEvent) {
    const { songId, eventId, heard, duration, outcome } = event;
    return this.sql.begin(async tx => {
      const [row] =
        await tx`INSERT INTO listening_events AS e(user_id,event_id,song_id,heard,duration,outcome,at)
 SELECT ${user},${eventId},id,${heard},${duration},${outcome},${Date.now()} FROM songs WHERE id=${songId}
 ON CONFLICT(user_id,event_id) DO UPDATE SET heard=greatest(e.heard,excluded.heard),
 duration=excluded.duration,outcome=excluded.outcome
 WHERE e.song_id=excluded.song_id AND e.outcome='progress' AND e.heard<=excluded.heard
 RETURNING counted,at::float8 AS at`;
      if (!row) {
        const [prior] =
          await tx`SELECT 1 FROM listening_events WHERE user_id=${user} AND event_id=${eventId} AND song_id=${songId}`;
        return Boolean(prior);
      }
      if (!row.counted && (heard >= 10 || (duration > 0 && heard >= duration * 0.9))) {
        await tx`INSERT INTO plays(user_id,song_id,at) VALUES (${user},${songId},${row.at})`;
        await tx`UPDATE listening_events SET counted=true WHERE user_id=${user} AND event_id=${eventId}`;
      }
      return true;
    });
  }

  async change(user: number, kind: Preference, id: string, enabled: boolean, choice?: string) {
    return this.sql.begin(async tx => {
      const artist = kind === "follow" || kind === "block";
      const otherTable = kind === "album" ? "albums" : "songs";
      const table = artist ? "artists" : otherTable;
      const fields = table === "songs" ? tx`id,recording_id` : tx`id`;
      const [item] = await tx`SELECT ${fields} FROM ${tx(table)} WHERE id=${id} FOR SHARE`;
      if (!item) return false;
      if (kind === "follow" || kind === "album") {
        await (enabled
          ? tx`INSERT INTO stars(user_id,kind,item_id,at) VALUES (${user},${artist ? "artist" : "album"},${id},${Date.now()}) ON CONFLICT DO NOTHING`
          : tx`DELETE FROM stars WHERE user_id=${user} AND item_id=${id}`);
        return true;
      }
      if (kind === "save" || kind === "dislike") {
        await tx`SELECT pg_advisory_xact_lock(${user}::int,hashtext(${kind}::text))`;
        await tx`DELETE FROM library_preferences p USING songs s WHERE p.user_id=${user} AND p.kind=${kind} AND p.item_id=s.id AND s.recording_id=${item.recording_id}::uuid`;
      }
      if (enabled) {
        if (kind === "source" && choice !== "default" && !choice?.startsWith("server:"))
          return false;
        await tx`INSERT INTO library_preferences VALUES (${user},${kind},${id},${kind === "source" ? choice : null},${Date.now()})
 ON CONFLICT(user_id,kind,item_id) DO UPDATE SET choice=excluded.choice,at=excluded.at`;
      } else
        await tx`DELETE FROM library_preferences WHERE user_id=${user} AND kind=${kind} AND item_id=${id}`;
      return true;
    });
  }

  async importLikes(user: number, providers: string[], ids: string[]) {
    if (providers.length === 0) return 0;
    return this.sql.begin(async tx => {
      await tx`SELECT pg_advisory_xact_lock(${user}::int,hashtext('save'))`;
      const rows = await tx`
        WITH matches AS (
          SELECT src.external_id, min(s.id) AS id
          FROM song_sources src JOIN songs s ON s.id=src.song_id
          WHERE src.provider IN ${tx(providers)} AND src.external_id=ANY(${tx.array(ids, "text")})
          GROUP BY src.external_id HAVING count(DISTINCT s.recording_id)=1
        )
        INSERT INTO library_preferences(user_id,kind,item_id,at)
        SELECT DISTINCT ON (s.recording_id) ${user},'save',s.id,${Date.now()}
        FROM matches JOIN songs s USING(id)
        WHERE NOT EXISTS(SELECT 1 FROM library_preferences p JOIN songs saved ON saved.id=p.item_id
          WHERE p.kind='save' AND p.user_id=${user} AND saved.recording_id=s.recording_id)
        ORDER BY s.recording_id,s.id ON CONFLICT DO NOTHING RETURNING item_id`;
      return rows.length;
    });
  }

  async entries(user: number) {
    return this.sql<
      { kind: Preference; id: string; recording: string | null; choice: string | null }[]
    >`
 SELECT p.kind,p.item_id AS id,s.recording_id AS recording,p.choice FROM library_preferences p
 LEFT JOIN songs s ON s.id=p.item_id WHERE p.user_id=${user}
 UNION ALL SELECT CASE WHEN kind='artist' THEN 'follow' ELSE 'album' END,item_id,NULL,NULL FROM stars
 WHERE user_id=${user} AND kind IN ('artist','album')`;
  }

  async ids(user: number, kind: Preference) {
    const rows = await this.sql<{ id: string }[]>`SELECT id FROM (
 SELECT DISTINCT ON (coalesce(s.recording_id::text,p.item_id)) p.item_id AS id,p.at
 FROM library_preferences p LEFT JOIN songs s ON s.id=p.item_id
 WHERE p.user_id=${user} AND p.kind=${kind} ORDER BY coalesce(s.recording_id::text,p.item_id),p.at DESC,p.item_id
 ) picked ORDER BY at DESC`;
    return rows.map(row => row.id);
  }

  async stats(user: number) {
    const [stats] =
      await this.sql`SELECT (SELECT count(*)::int FROM plays WHERE user_id=${user}) plays,
 coalesce(sum(heard),0)::float8 seconds,
 count(*) FILTER(WHERE duration>0 AND heard>=duration*0.9)::int completed,
 count(*) FILTER(WHERE outcome='skip' AND (duration=0 OR heard<duration*0.9))::int skipped
 FROM listening_events WHERE user_id=${user}`;
    return stats;
  }

  async profile(user: number) {
    const sql = this.sql;
    // Limit repeated signals from one song before combining artist and tag weights.
    const signals = await sql<
      { artist_id: string; genre: string | null; tags: string[]; score: number }[]
    >`
      WITH signals AS (
      SELECT item_id id,5.0 weight FROM stars WHERE user_id=${user} AND kind='song'
      UNION ALL SELECT item_id,4 FROM library_preferences WHERE user_id=${user} AND kind='save'
      UNION ALL SELECT item_id,(rating-3)*2 FROM ratings WHERE user_id=${user}
      UNION ALL SELECT song_id,least(4,count(*)) FROM
      (SELECT song_id FROM plays WHERE user_id=${user} ORDER BY at DESC LIMIT 300) plays GROUP BY song_id
      UNION ALL SELECT song_id,CASE WHEN duration>0 AND heard>=duration*0.9 THEN 2
      WHEN outcome='skip' AND heard<30 AND (duration=0 OR heard<duration*0.4) THEN -3 ELSE 0 END
      FROM (SELECT * FROM listening_events WHERE user_id=${user} ORDER BY at DESC LIMIT 300) events
      )
      SELECT s.artist_id,s.genre,s.tags,greatest(-6,least(12,sum(weight)))::float8 score
      FROM signals JOIN songs s ON s.id=signals.id GROUP BY s.id
    `;
    const direct = await sql<{ artist_id: string; score: number }[]>`
      SELECT coalesce(a.artist_id,st.item_id) artist_id,
       (CASE WHEN st.kind='artist' THEN 12 ELSE 6 END) score FROM stars st LEFT JOIN albums a ON a.id=st.item_id
       WHERE st.user_id=${user} AND st.kind IN ('artist','album')
    `;
    const artists = new Map<string, number>(),
      genres = new Map<string, number>(),
      tags = new Map<string, number>();
    for (const row of [...direct, ...signals]) add(artists, row.artist_id, row.score);
    for (const row of signals) {
      if (row.genre) add(genres, row.genre.toLowerCase(), row.score);
      for (const tag of new Set(row.tags.map(t => t.toLowerCase()))) add(tags, tag, row.score);
    }
    return { artists: weights(artists), genres: weights(genres), tags: weights(tags) };
  }

  private allowed(user: number) {
    const sql = this.sql;
    return sql`
      NOT EXISTS (
        SELECT 1 FROM library_preferences p JOIN songs hidden ON hidden.id=p.item_id
        WHERE p.user_id=${user} AND p.kind='dislike' AND hidden.recording_id=s.recording_id
      ) AND NOT EXISTS (
        SELECT 1 FROM library_preferences p
        WHERE p.user_id=${user} AND p.kind='block' AND p.item_id=s.artist_id
      ) AND NOT EXISTS (
        SELECT 1 FROM library_preferences p JOIN song_artists sa ON sa.artist_id=p.item_id
        WHERE p.user_id=${user} AND p.kind='block' AND sa.song_id=s.id
      )
    `;
  }

  async allowedIds(user: number, ids: string[]) {
    if (ids.length === 0) return [];
    const rows = await this.sql<
      { id: string }[]
    >`SELECT s.id FROM songs s WHERE s.id IN ${this.sql(ids)} AND ${this.allowed(user)}`;
    const allowed = new Set(rows.map(row => row.id));
    return ids.filter(id => allowed.has(id));
  }

  async ranked(user: number, seed: string | undefined, limit: number, recent: string[]) {
    const sql = this.sql;
    const profile = await this.profile(user);
    const roots = seed ? [seed] : recent;
    const rows = await sql<{ id: string }[]>`
      WITH taste AS (
       SELECT (${JSON.stringify(profile)}::text)::jsonb AS data
       ), roots AS (SELECT * FROM songs WHERE id=ANY(${sql.array(roots, "text")})),
       peers AS (SELECT p.song_id,count(DISTINCT p.user_id) AS n FROM plays p JOIN
       (SELECT DISTINCT user_id FROM plays WHERE song_id IN (SELECT id FROM roots) AND user_id<>${user}) listeners USING(user_id)
       GROUP BY p.song_id),
       scored AS (SELECT s.id,s.recording_id,s.artist_id,s.album_id,
       (coalesce((data->'artists'->>s.artist_id)::float8,0)*3
       +coalesce((data->'genres'->>lower(s.genre))::float8,0)*1.5
       +coalesce((SELECT avg((data->'tags'->>lower(tag))::float8) FROM jsonb_array_elements_text(s.tags) tag),0)*2
       +least(5,coalesce(peers.n,0))*2
       +CASE WHEN saved.item_id IS NULL THEN 0 ELSE 1 END
       +CASE WHEN EXISTS(SELECT 1 FROM song_artists sa WHERE sa.song_id=s.id AND (data->'artists'->>sa.artist_id)::float8>0) THEN 4 ELSE 0 END
       +coalesce((SELECT max((CASE WHEN r.artist_id=s.artist_id THEN 8 ELSE 0 END)
       +(CASE WHEN lower(r.genre)=lower(s.genre) THEN 4 ELSE 0 END)
       +(CASE WHEN abs(r.year-s.year)<=5 THEN 1 ELSE 0 END)
       +least(4,(SELECT count(*) FROM jsonb_array_elements_text(r.tags) t WHERE s.tags @> jsonb_build_array(t)))*2)
       FROM roots r WHERE ${Boolean(seed)}),0)+random()) AS score,
       saved.at AS saved_at
       FROM songs s CROSS JOIN taste LEFT JOIN peers ON peers.song_id=s.id
       LEFT JOIN library_preferences saved ON saved.item_id=s.id AND saved.kind='save' AND saved.user_id=${user}
       WHERE ${this.allowed(user)} AND NOT EXISTS(SELECT 1 FROM roots r WHERE s.recording_id=r.recording_id)
       AND EXISTS(SELECT 1 FROM songs sibling JOIN song_sources src ON src.song_id=sibling.id WHERE sibling.recording_id=s.recording_id)
       ), editions AS (SELECT DISTINCT ON(recording_id) * FROM scored ORDER BY recording_id,saved_at DESC NULLS LAST,score DESC),
       diverse AS (SELECT id,score-2*(row_number() OVER(PARTITION BY artist_id ORDER BY score DESC)-1)
       -3*(row_number() OVER(PARTITION BY album_id ORDER BY score DESC)-1) AS rank FROM editions)
       SELECT id FROM diverse ORDER BY rank DESC LIMIT ${limit}
    `;
    return rows.map(row => row.id);
  }
}
