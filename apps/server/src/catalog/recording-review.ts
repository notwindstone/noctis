import { isDeepStrictEqual } from "node:util";

import type { Database } from "../db";

export type Decision =
  | { action: "merge"; from: string; into: string; reason: string }
  | { action: "split"; from: string; songs: string[]; reason: string }
  | { action: "undo"; change: string };

interface State {
  id: string;
  mbid: string | null;
  codes: string[];
  songs: string[];
  evidence: unknown[];
}

async function snapshot(tx: Database, ids: string[]) {
  return Array.from(
    await tx<State[]>`SELECT r.id,r.mbid,
   ARRAY(SELECT isrc FROM recording_isrcs WHERE recording_id=r.id ORDER BY isrc) codes,
   ARRAY(SELECT id FROM songs WHERE recording_id=r.id ORDER BY id) songs,
   COALESCE((SELECT jsonb_agg(jsonb_build_array(s.id,src.provider,src.external_id,src.identity)
     ORDER BY s.id,src.provider,src.external_id) FROM songs s
     JOIN song_sources src ON src.song_id=s.id WHERE s.recording_id=r.id),'[]') evidence
   FROM recordings r WHERE r.id IN ${tx(ids)} ORDER BY r.id`,
    row => ({ ...row }),
  );
}

async function setCodes(tx: Database, id: string, codes: string[]) {
  await tx`DELETE FROM recording_isrcs WHERE recording_id=${id}::uuid`;
  for (const code of new Set(codes))
    await tx`INSERT INTO recording_isrcs VALUES (${id}::uuid,${code})`;
}

// This operator command runs infrequently. Exclude imports until the journal and links agree.
export async function reviewRecording(sql: Database, decision: Decision, apply = false) {
  const preview = new Error("preview");
  let result: { change: string; before: State[]; after: State[] } | undefined;
  try {
    await sql.begin(async tx => {
      await tx`SET LOCAL lock_timeout='5s'`;
      await tx`LOCK TABLE songs, song_sources, recordings, recording_isrcs, recording_changes IN SHARE ROW EXCLUSIVE MODE`;
      if (decision.action === "undo") {
        const [change] = await tx<
          { before_state: State[]; after_state: State[] }[]
        >`SELECT before_state,after_state FROM recording_changes WHERE id=${decision.change}::uuid AND undone IS NULL`;
        if (!change) throw new Error("Unknown or already reversed change");
        const current = await snapshot(
          tx,
          change.after_state.map(row => row.id),
        );
        if (!isDeepStrictEqual(current, change.after_state))
          throw new Error("Recording membership or evidence changed since review");
        for (const row of change.before_state) {
          await tx`UPDATE songs SET recording_id=${row.id}::uuid WHERE id IN ${tx(row.songs)}`;
          await setCodes(tx, row.id, row.codes);
        }
        for (const row of current)
          if (!change.before_state.some(original => original.id === row.id))
            await tx`DELETE FROM recordings WHERE id=${row.id}::uuid`;
        await tx`UPDATE recording_changes SET undone=now() WHERE id=${decision.change}::uuid`;
        result = { change: decision.change, before: current, after: change.before_state };
      } else {
        if (!decision.reason.trim()) throw new Error("Give a review reason");
        const merge = decision.action === "merge";
        const into = merge ? decision.into : crypto.randomUUID();
        const ids = [decision.from, into];
        const before = await snapshot(tx, ids);
        const from = before.find(row => row.id === decision.from);
        const target = before.find(row => row.id === into);
        if (!from?.songs.length || (merge && (!target?.songs.length || from === target)))
          throw new Error("Choose distinct populated recordings");
        const songs = merge ? from.songs : [...new Set(decision.songs)];
        if (
          songs.length === 0 ||
          (!merge && songs.length >= from.songs.length) ||
          songs.some(id => !from.songs.includes(id))
        )
          throw new Error("Select a proper subset of the source recording");
        if (merge && from.mbid)
          throw new Error("Keep the recording with the MusicBrainz ID as the destination");
        const sources =
          await tx`SELECT identity,provider,external_id FROM song_sources WHERE song_id IN ${tx(songs)}`;
        const codes = new Set<string>();
        for (const source of sources) {
          if (source.identity?.recordingMbid || source.provider === "musicbrainz")
            throw new Error("Resolve MusicBrainz evidence first");
          for (const code of source.identity?.isrcs ?? []) codes.add(code);
        }
        if (!merge) await tx`INSERT INTO recordings(id) VALUES (${into}::uuid)`;
        await tx`UPDATE songs SET recording_id=${into}::uuid WHERE id IN ${tx(songs)}`;
        if (merge) {
          await setCodes(tx, into, [...target!.codes, ...from.codes]);
          await setCodes(tx, from.id, []);
        } else {
          await setCodes(tx, into, [...codes]);
          const remaining =
            await tx`SELECT DISTINCT jsonb_array_elements_text(src.identity->'isrcs') AS code
    FROM song_sources src JOIN songs s ON src.song_id=s.id WHERE s.recording_id=${from.id}::uuid`;
          await setCodes(
            tx,
            from.id,
            from.codes.filter(
              code =>
                !codes.has(code) || remaining.some((row: { code: string }) => row.code === code),
            ),
          );
        }
        const after = await snapshot(tx, ids);
        const [entry] = await tx`INSERT INTO recording_changes(reason,before_state,after_state)
    VALUES (${decision.reason},(${JSON.stringify(before)}::text)::jsonb,(${JSON.stringify(after)}::text)::jsonb) RETURNING id`;
        result = { change: entry.id, before, after };
      }
      if (!apply) throw preview;
    });
  } catch (error) {
    if (error !== preview) throw error;
  }
  return result!;
}
