import { setTimeout as sleep } from "node:timers/promises";

import type { GroupSchedule, Job } from "../../../../../apps/server/src/plugins/jobs";
import type { ServerScope } from "../../../../../apps/server/src/plugins/manager";
import type { SubsonicContext } from "../../../../../apps/server/src/subsonic/router";
import { BandcampError, crawlPage, PROVIDER, publicUrl } from "./bandcamp";
import { discoverBandcamp, exactArtistPage, searchBandcamp, searchTargets } from "./discovery";
const PERMISSION = "bandcamp-indexer.import";
const keyOf = (query: string) => query.trim().toLowerCase().replace(/\s+/g, " ");
const DAY = 86_400_000;

const UPDATE = "discography-update";

export function scheduleFor(turn: number, preferredBucket?: string): GroupSchedule {
  // Reserve slots for release checks and less frequent metadata refreshes.
  let refresh: GroupSchedule["refresh"] = null;
  if (turn % 20 === 19) refresh = "item";
  else if (turn % 4 === 0) refresh = "index";
  return { preferredBucket, indexSuffix: "/music", updateOrigin: UPDATE, refresh };
}

interface Frontier {
  pending: { url: string; priority: boolean; attempts: number }[];
  visited: string[];
  indexed: number;
}

function target(key: string, priority: number, origin: string) {
  return { key, priority, origin, bucket: new URL(key).hostname };
}

export default async function bandcampIndexer({ Plugin, Noctis }: ServerScope): Promise<void> {
  const { t } = Noctis.packages.elysia;
  const { jobs } = Plugin.storage;
  const delay = Number(process.env.BANDCAMP_CRAWL_INTERVAL_MS);
  const interval =
    Number.isSafeInteger(delay) && delay >= 1000 && delay <= 3_600_000 ? delay : 60_000;
  const discover = process.env.BANDCAMP_DISCOVER !== "false";
  const indexSearches = process.env.BANDCAMP_INDEX_SEARCHES !== "false";
  const legacy = await Plugin.storage.get<Frontier>("crawl");
  if (legacy && !(await Plugin.storage.get("jobsMigrated"))) {
    const now = Date.now();
    await jobs.enqueue([
      ...legacy.visited.map(url => ({
        ...target(url, 0, "migration"),
        completed: now,
        due: now + 7 * DAY,
      })),
      ...legacy.pending.map(item => ({
        ...target(item.url, item.priority ? 2 : 0, "migration"),
        attempts: item.attempts,
      })),
    ]);
    await Plugin.storage.set("jobsMigrated", true);
  }

  let worker: { controller: AbortController; done: Promise<void> } | undefined;
  let active: string | null = null;
  let pausedUntil = 0;
  let nextRequest = 0;
  let requests = Promise.resolve();
  const pacedFetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const task = requests.then(async () => {
        const signal = init?.signal ?? undefined;
        signal?.throwIfAborted();
        if (pausedUntil > Date.now())
          throw new BandcampError("Bandcamp cooldown", 429, pausedUntil - Date.now());
        if (nextRequest > Date.now()) await sleep(nextRequest - Date.now(), undefined, { signal });
        nextRequest = Date.now() + 350;
        const response = await fetch(input, init);
        if (response.status === 429) {
          const header = response.headers.get("retry-after") ?? "";
          const retry = /^\d+$/.test(header)
            ? Date.now() + Number(header) * 1000
            : Date.parse(header);
          pausedUntil = Math.max(Date.now() + 60_000, retry || 0);
        }
        return response;
      });
      requests = task.then(
        () => {},
        () => {},
      );
      return task;
    },
    { preconnect: fetch.preconnect },
  );

  async function visit(job: Job, signal: AbortSignal) {
    if (publicUrl(job.key) !== job.key) throw new BandcampError("Invalid public URL", 400);
    const page = await crawlPage(job.key, signal, pacedFetch);
    let renewAt = Date.now() + 30_000;
    const seen = new Set<string>();
    for (const song of page.songs) {
      signal.throwIfAborted();
      if (Date.now() > renewAt) {
        if (!(await jobs.renew(job))) return;
        renewAt = Date.now() + 30_000;
      }
      if (seen.has(song.source.externalId)) continue;
      await Noctis.catalog.upsertSong(song, { matchSource: true });
      seen.add(song.source.externalId);
    }
    const origin = job.rescan && job.key.endsWith("/music") ? UPDATE : job.key;
    await jobs.enqueue([
      ...page.related.map(url => target(url, 0, job.key)),
      ...page.releases.map(url => target(url, Math.min(job.priority, 1), origin)),
    ]);
    await jobs.finish(job, seen.size, Date.now() + (job.key.endsWith("/music") ? 1 : 7) * DAY);
  }

  async function run(signal: AbortSignal) {
    let nextDiscovery = 0;
    let nextBackground = 0;
    let priorityRuns = 0;
    let backgroundTurn = 0;
    let preferredBucket: string | undefined;
    while (!signal.aborted) {
      try {
        const now = Date.now();
        if (now < pausedUntil) {
          await sleep(Math.min(1000, pausedUntil - now), undefined, { signal });
          continue;
        }
        const job = await jobs.claim(
          nextBackground > now ? 1 : 0,
          120_000,
          priorityRuns >= 5,
          scheduleFor(backgroundTurn, preferredBucket),
        );
        if (job) {
          priorityRuns = job.priority ? priorityRuns + 1 : 0;
          active = job.key;
          try {
            await visit(job, signal);
          } catch (error) {
            if (signal.aborted) {
              await jobs.release(job);
              return;
            }
            const status = error instanceof BandcampError ? error.status : 0;
            const retry = job.attempts < 4 && ![400, 403, 404, 410].includes(status);
            await jobs.release(job, {
              message: String(error),
              retryAt: retry
                ? Math.max(pausedUntil, Date.now() + 1000 * 2 ** job.attempts)
                : undefined,
            });
            Plugin.warn("Bandcamp job failed", error);
          } finally {
            active = null;
          }
          if (!job.priority) {
            if (!job.rescan && job.origin !== UPDATE) preferredBucket = job.bucket;
            backgroundTurn++;
            nextBackground = Date.now() + interval;
          }
          continue;
        }
        if (discover && now >= nextBackground && now >= nextDiscovery) {
          nextDiscovery = now + 300_000;
          const urls = await discoverBandcamp(signal, pacedFetch);
          await jobs.enqueue(urls.map(url => target(url, 0, "discover")));
          nextDiscovery = now + DAY;
        }
        await sleep(150, undefined, { signal });
      } catch (error) {
        if (signal.aborted) return;
        Plugin.warn("Bandcamp worker:", error);
        await sleep(1000, undefined, { signal });
      }
    }
  }

  interface Search {
    done: Promise<void>;
    keys: string[];
    loading: boolean;
    expires: number;
  }
  const searches = new Map<string, Search>();
  const pendingRequests = new WeakSet<Request>();

  async function lookup(query: string, state: Search, signal: AbortSignal) {
    const hits = await searchBandcamp(query, "", signal, pacedFetch);
    const artist = exactArtistPage(query, hits);
    const seeds = searchTargets(query, hits);
    if (artist) {
      const page = await crawlPage(artist, signal, pacedFetch);
      state.keys = [
        ...new Set([
          ...page.releases,
          ...seeds.filter(url => url !== artist && new URL(url).origin === new URL(artist).origin),
        ]),
      ];
      await jobs.enqueue([
        { ...target(artist, 0, "search"), completed: Date.now(), due: Date.now() + DAY },
      ]);
    } else state.keys = seeds.slice(0, 3);
    await jobs.enqueue(state.keys.map(url => target(url, 1, artist ?? "search")));
  }

  type SearchCall = Pick<SubsonicContext, "endpoint" | "params" | "user" | "request">;
  async function onSearch(payload: unknown) {
    const { endpoint, params, user, request: incoming } = payload as SearchCall;
    if (
      params.has("noctisLocal") ||
      !worker ||
      user.guest ||
      !Noctis.auth.can(user, "library.read") ||
      !["search2", "search3"].includes(endpoint)
    )
      return;
    if (["songOffset", "artistOffset", "albumOffset"].some(key => Number(params.get(key)?.[0]) > 0))
      return;
    const query = (params.get("query")?.[0] ?? "").trim().replace(/^"|"$/g, "").trim();
    if (query.length < 3 || query.length > 200) return;
    const key = keyOf(query);
    let search = searches.get(key);
    if (!search || search.expires < Date.now()) {
      if (params.has("noctisRefresh")) return;
      for (const [name, state] of searches)
        if (!state.loading && (state.expires < Date.now() || searches.size >= 256))
          searches.delete(name);
      if (searches.size >= 256) return;
      const state: Search = {
        done: Promise.resolve(),
        keys: [],
        loading: true,
        expires: Date.now() + 3_600_000,
      };
      searches.set(key, state);
      search = state;
      state.done = lookup(query, state, worker.controller.signal)
        .catch(error => {
          state.expires = Date.now() + 60_000;
          Plugin.warn("Bandcamp search:", error);
        })
        .finally(() => {
          state.loading = false;
        });
    }
    if (params.has("noctisProgressive")) {
      if (search.loading || (await jobs.pending(search.keys))) pendingRequests.add(incoming);
      return;
    }
    // Older clients cannot refresh. Give the first few releases a bounded head start.
    const deadline = Date.now() + 5000;
    await Promise.race([search.done, Bun.sleep(5000)]);
    while (Date.now() < deadline && (await jobs.pending(search.keys.slice(0, 5))))
      await Bun.sleep(75);
  }

  async function progress(payload: unknown) {
    const {
      endpoint,
      params,
      user,
      request: incoming,
      response,
    } = payload as SearchCall & { response: Record<string, unknown> };
    if (user.guest || params.has("noctisLocal") || !params.has("noctisProgressive")) return;
    if (pendingRequests.has(incoming)) response.noctisIndexing = true;
    if (endpoint === "getArtist") {
      const artist = response.artist as { name?: string } | undefined;
      const state = artist?.name && searches.get(keyOf(artist.name));
      if (state && (state.loading || (await jobs.pending(state.keys))))
        response.noctisIndexing = true;
    }
  }

  const allowed = async (request: Request): Promise<boolean> => {
    const user = await Noctis.auth.userFrom(request);
    return user !== null && !user.guest && Noctis.auth.can(user, PERMISSION);
  };

  function attach(): void {
    Plugin.defineProvider(PROVIDER, {
      name: "Bandcamp",
      clientService: PROVIDER,
      clientPlugin: PROVIDER,
    });
    Plugin.permissions.define(
      PERMISSION,
      "Import public Bandcamp releases and artist discographies",
    );
    if (indexSearches) Plugin.subscribe("hook::onSubsonic::before", onSearch);
    if (indexSearches) Plugin.subscribe("hook::onSubsonic::after", progress);
    Plugin.routes(app => {
      app
        .get(
          "/search",
          {
            query: t.Object({
              q: t.String({ minLength: 2, maxLength: 200 }),
              type: t.Optional(t.Union([t.Literal("a"), t.Literal("b"), t.Literal("t")])),
            }),
          },
          async ({ request, query, status }) => {
            const user = await Noctis.auth.userFrom(request);
            if (!user || user.guest || !Noctis.auth.can(user, "library.read"))
              return status(403, { error: "Sign in to search Bandcamp" });
            try {
              return {
                results: await searchBandcamp(
                  query.q.trim(),
                  query.type ?? "",
                  request.signal,
                  pacedFetch,
                ),
              };
            } catch (error) {
              Plugin.warn("Bandcamp client search:", error);
              return status(502, { error: "Bandcamp search is temporarily unavailable" });
            }
          },
        )
        .get("/status", async ({ request, status }) => {
          if (!(await allowed(request)))
            return status(403, { error: "You need the bandcamp-indexer.import permission" });
          const stats = await jobs.status();
          return {
            active,
            ...stats,
            processed: (legacy?.indexed ?? 0) + stats.processed,
            catalog: await Noctis.catalog.providerCounts(PROVIDER),
          };
        })
        .post(
          "/import",
          { body: t.Object({ url: t.String({ maxLength: 2048 }) }) },
          async ({ body, request, status }) => {
            if (!(await allowed(request)))
              return status(403, { error: "You need the bandcamp-indexer.import permission" });
            const url = publicUrl(body.url);
            if (!url)
              return status(400, {
                error: "Send an HTTPS *.bandcamp.com artist, album or track URL",
              });
            await jobs.enqueue([target(url, 2, "manual")], true);
            const summary = await jobs.status();
            return status(202, { url, queued: summary.queued });
          },
        );
      return app;
    });

    const controller = new AbortController();
    const done = run(controller.signal).catch((error: unknown) => {
      if (!controller.signal.aborted) Plugin.error("Bandcamp crawler stopped:", error);
    });
    worker = { controller, done };
  }

  Plugin.subscribe("lifecycle::dirty-enable", attach);
  Plugin.subscribe("lifecycle::disable", async () => {
    if (indexSearches) Plugin.unsubscribe("hook::onSubsonic::before", onSearch);
    if (indexSearches) Plugin.unsubscribe("hook::onSubsonic::after", progress);
    Plugin.removeAll();
    worker?.controller.abort();
    await Promise.all([worker?.done, ...[...searches.values()].map(state => state.done)]);
    searches.clear();
    worker = undefined;
  });
  attach();
}
