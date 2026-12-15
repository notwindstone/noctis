import { writeLog } from "../log";
import type { SongRow } from "./catalog";

function features(song: SongRow) {
  return {
    id: song.recording_id,
    mbid: song.mbid,
    artist: song.artist_id,
    year: song.year,
    genre: song.genre,
    tags: song.tags,
  };
}

export class ModelRanker {
  private manifestUntil = 0;
  private retryAfter = 0;
  constructor(private readonly url: string) {}
  async rank(
    candidates: SongRow[],
    history: SongRow[],
    seed?: SongRow,
    context?: string,
  ): Promise<SongRow[]> {
    if (Date.now() < this.retryAfter) return candidates;
    const signal = AbortSignal.timeout(2000);
    try {
      if (Date.now() >= this.manifestUntil) {
        const manifest = await fetch(`${this.url}/manifest`, { signal, redirect: "error" });
        if (!manifest.ok) throw new Error(`Manifest HTTP ${manifest.status}`);
        const info = (await manifest.json()) as { tasks?: unknown };
        if (!Array.isArray(info.tasks) || !info.tasks.includes("recommend"))
          throw new Error("Missing recommend task");
        this.manifestUntil = Date.now() + 300_000;
      }
      const response = await fetch(`${this.url}/tasks/recommend`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal,
        redirect: "error",
        body: JSON.stringify({
          context,
          seed: seed && features(seed),
          history: history.map(song => features(song)),
          candidates: candidates.map(song => features(song)),
        }),
      });
      if (!response.ok) throw new Error(`Recommendation HTTP ${response.status}`);
      const { recordingIds } = (await response.json()) as { recordingIds: unknown };
      const available = new Map(candidates.map(song => [song.recording_id, song]));
      if (!Array.isArray(recordingIds) || recordingIds.length > available.size)
        throw new Error("Invalid ranking");
      const ranked: SongRow[] = [];
      for (const id of recordingIds) {
        const match = available.get(id);
        if (!match) throw new Error("Unknown or repeated recording");
        available.delete(id);
        ranked.push(match);
      }
      return [...ranked, ...available.values()];
    } catch (error) {
      this.retryAfter = Date.now() + 30_000;
      writeLog("noctis", "warn", "Using built-in recommendations", error);
      return candidates;
    }
  }
}
