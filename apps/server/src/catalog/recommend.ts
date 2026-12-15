import type { ServerHooks } from "../plugins/hooks";
import type { Catalog } from "./catalog";
import { ModelRanker } from "./ranker";

/**
 * Recommendations. OpenSubsonic has no recommendation API beyond getSimilarSongs and
 * getTopSongs, so these live under /api/noctis/v1/recommendations (and also back
 * getSimilarSongs2).
 *
 * The built-in ranking uses listening history, saved music and seed similarity.
 * An optional HTTP model ranks distinct recordings before the after hook.
 *
 * Plugins change it through the `onRecommend` hook:
 *   before { user, seed, limit, context } — stop with `{ status: 'stop', response: songIds }`
 *     to replace the algorithm entirely;
 *   after  { user, seed, limit, context, songIds } — reorder, filter or extend `songIds`
 *     (or stop with a replacement).
 */

export interface RecommendInput {
  user: number;
  /** A song to start from; without it, the user's recent listening. */
  seed?: string;
  limit: number;
  /** Free-form, for plugins: "radio", "home", "autoplay"… */
  context?: string;
}

export class Recommender {
  private readonly model?: ModelRanker;
  constructor(
    private readonly catalog: Catalog,
    private readonly hooks: ServerHooks,
    modelUrl?: string,
  ) {
    if (modelUrl) this.model = new ModelRanker(modelUrl);
  }

  async recommend(input: RecommendInput): Promise<string[]> {
    const limit = Math.max(1, Math.min(500, input.limit));
    const context = { ...input, limit };
    const before = await this.hooks.runBefore<string[]>("onRecommend", context);
    let songIds: string[];
    if (before.stopped) songIds = before.response;
    else {
      const history = await this.catalog.recentPlays(input.user, 50);
      const pool = await this.catalog.personal.ranked(
        input.user,
        input.seed,
        Math.min(limit * 2, 500),
        history.slice(0, 10).map(play => play.song_id),
      );
      const ids = [
        ...new Set([
          ...pool,
          ...history.map(play => play.song_id),
          ...(input.seed ? [input.seed] : []),
        ]),
      ];
      const rows = await this.catalog.songs(ids, input.user);
      const byId = new Map(rows.map(song => [song.id, song]));
      const recent = history.flatMap(play => byId.get(play.song_id) ?? []);
      const seed = input.seed ? byId.get(input.seed) : undefined;
      const seen = new Set(
        seed ? [seed.recording_id] : recent.slice(0, 10).map(song => song.recording_id),
      );
      const candidates = pool.flatMap(id => {
        const song = byId.get(id);
        if (!song || seen.has(song.recording_id)) return [];
        seen.add(song.recording_id);
        return [song];
      });
      const ranked =
        this.model && candidates.length > 1
          ? await this.model.rank(candidates, recent, seed, context.context)
          : candidates;
      songIds = ranked.slice(0, limit).map(song => song.id);
    }
    const result = { ...context, songIds };
    const after = await this.hooks.run<string[]>("onRecommend", "after", result);
    const ids = after.stopped ? after.response : result.songIds;
    const allowed = await this.catalog.personal.allowedIds(input.user, ids);
    return allowed.slice(0, limit);
  }
}
