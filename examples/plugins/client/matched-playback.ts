import type { Song } from "../../../apps/client/src/models";
import type { NoctisNamespace } from "../../../apps/client/src/plugins/namespace";

type Search = (query: string, fallback: boolean, title: string) => Promise<Song[]>;

export function offerMatches(host: NoctisNamespace, service: string, search: Search) {
  const { matching, models, playFrom } = host.libs;
  const cache = new Map<string, { until: number; song?: Song }>();
  const pending = new Map<string, Promise<Song | undefined>>();

  async function find(song: Song) {
    const artist = song.artists[0]?.name.trim() ?? "";
    const title = song.title.trim();
    const prefix = artist + " - ";
    const clean = title.toLowerCase().startsWith(prefix.toLowerCase())
      ? title.slice(prefix.length)
      : title;
    const wanted = { ...song, title: clean };
    const query = [artist, clean].filter(Boolean).join(" ");
    if (!clean || query.length < 2) return;
    for (const fallback of [false, true]) {
      const results = await search(query, fallback, clean);
      let best: Song | undefined;
      let high = 0;
      for (const candidate of results) {
        const score = matching.matchScore(wanted, candidate);
        // Similar durations alone can put a different song by this artist over the threshold.
        const metadata = matching.matchScore({ ...wanted, duration: undefined }, candidate);
        if (score >= 0.6 && metadata >= 0.5 && score > high) {
          best = candidate;
          high = score;
        }
      }
      if (best) return best;
    }
  }

  return playFrom.registerPlaybackOptions(async song => {
    if (models.sourceOf(song) === service || models.isStation(song)) return [];
    const key = JSON.stringify([
      models.sourceOf(song),
      song.id,
      song.title,
      song.artists,
      song.duration,
    ]);
    const entry = cache.get(key);
    let match = entry?.song;
    if (!entry || entry.until <= Date.now()) {
      let task = pending.get(key);
      if (!task) {
        task = find(song)
          .then(result => {
            cache.set(key, { song: result, until: Date.now() + (result ? 3_600_000 : 60_000) });
            if (cache.size > 500) cache.delete(cache.keys().next().value!);
            return result;
          })
          .finally(() => pending.delete(key));
        pending.set(key, task);
      }
      match = await task;
    }
    if (!match) return [];
    const found = match;
    return [
      {
        id: `match:${service}:${found.id}`,
        label: host.services[service]?.name ?? service,
        description: [found.title, found.artists.map(artist => artist.name).join(", ")]
          .filter(Boolean)
          .join(" • "),
        available: true,
        group: "own",
        target: `own:${service}`,
        fallback: true,
        resolve: async efficient => {
          try {
            return await host.api.request(service, "streams.resolve", { song: found, efficient });
          } catch (error) {
            cache.delete(key);
            throw error;
          }
        },
      },
    ];
  });
}
