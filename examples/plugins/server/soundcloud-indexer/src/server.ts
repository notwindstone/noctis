import type { ServerScope } from "../../../../../apps/server/src/plugins/manager";
import type { SubsonicContext } from "../../../../../apps/server/src/subsonic/router";
import {
  artistTarget,
  playlistTarget,
  trackOwner,
  trackRadio,
  type CrawlTarget,
} from "./server/crawl-target";
import { createCrawler } from "./server/crawler";
import { numericId, publicPermalink, SOURCE } from "./server/public";
import { createPublicApi } from "./server/server-api";
import {
  createTrackIndexer,
  hydrateTracks,
  isPublic,
  type Resource,
  type ResourcePage,
} from "./server/tracks";

const PERMISSION = "soundcloud-indexer.import";
const PAGE_SIZE = 50;
const MAX_PAGES = 20;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
const SEARCH_LIMIT = 25;
const SEARCH_WAIT = 4000;
const SEARCH_TTL = 3_600_000;
const SEARCH_CACHE_SIZE = 256;

type Seed = { query: string } | { url: string };

type JobStatus = {
  state: "idle" | "running" | "completed" | "failed" | "cancelled";
  indexed: number;
  error: string | null;
};

export default async function soundcloud(scope: ServerScope): Promise<void> {
  const { Plugin, Noctis } = scope;
  const { t } = Noctis.packages.elysia;
  const api = createPublicApi();
  let status: JobStatus = { state: "idle", indexed: 0, error: null };
  let active: { controller: AbortController; done: Promise<void> } | undefined;
  let enabled = false;
  const indexSearches = /^(1|true|yes|on)$/i.test(process.env.SOUNDCLOUD_INDEX_SEARCHES ?? "");
  const crawlEnabled = /^(1|true|yes|on)$/i.test(process.env.SOUNDCLOUD_CRAWL ?? "");
  const crawler = crawlEnabled
    ? await createCrawler(scope, api, () => active !== undefined)
    : undefined;
  const recentSearches = new Map<string, number>();

  async function importTracks(
    seed: Seed,
    limit: number,
    signal: AbortSignal,
    maxPages: number,
    discovered: CrawlTarget[],
    roots: CrawlTarget[],
  ): Promise<void> {
    const indexTrack = createTrackIndexer(Noctis.catalog);

    async function index(tracks: Resource[]): Promise<void> {
      for (const track of tracks) {
        signal.throwIfAborted();
        if (status.indexed >= limit) break;
        if (!(await indexTrack(track))) continue;
        discovered.push(...trackOwner(track));
        if (status.indexed === 0) discovered.push(...trackRadio(track));
        status.indexed++;
      }
    }

    async function indexPages(path: string, query?: string): Promise<void> {
      let next: string | null | undefined = path;
      for (let page = 0; next && page < maxPages && status.indexed < limit; page++) {
        const parameters =
          page === 0
            ? {
                limit: String(Math.min(PAGE_SIZE, limit)),
                linked_partitioning: "1",
                ...(query ? { q: query } : {}),
              }
            : {};
        const result: ResourcePage = await api(next, signal, parameters);
        await index(result.collection);
        next = result.next_href;
      }
    }

    if ("query" in seed) return indexPages("/search/tracks", seed.query);

    const resource = await api<Resource>("/resolve", signal, { url: seed.url });
    if (!isPublic(resource)) throw new Error("SoundCloud imports require public resources");
    if (resource.kind === "track") return index([resource]);

    const id = numericId(resource.id);
    if (id && resource.kind === "user") {
      roots.push(...artistTarget(id));
      return indexPages(`/users/${id}/tracks`);
    }
    if (id && resource.kind === "playlist") {
      roots.push(...playlistTarget(resource));
      const playlist = await api<Resource>(`/playlists/${id}`, signal, { representation: "full" });
      if (!isPublic(playlist)) throw new Error("SoundCloud imports require public resources");
      const tracks = (playlist.tracks ?? []).slice(0, MAX_PAGES * PAGE_SIZE);
      for (let offset = 0; offset < tracks.length && status.indexed < limit; offset += PAGE_SIZE) {
        await index(await hydrateTracks(api, tracks.slice(offset, offset + PAGE_SIZE), signal));
      }
      return;
    }
    throw new Error("SoundCloud URL must resolve to a track, playlist, album or profile");
  }

  function startImport(seed: Seed, limit: number, maxPages = MAX_PAGES): Promise<void> {
    const controller = new AbortController();
    status = { state: "running", indexed: 0, error: null };
    const discovered: CrawlTarget[] = [];
    const roots: CrawlTarget[] = [];
    const done = importTracks(seed, limit, controller.signal, maxPages, discovered, roots)
      .finally(async () => {
        if (!crawler || controller.signal.aborted) return;
        try {
          await crawler.enqueue(roots, true);
          await crawler.enqueue(discovered);
        } catch (error) {
          Plugin.warn("Could not save SoundCloud crawl seeds:", error);
        }
      })
      .then(() => {
        controller.signal.throwIfAborted();
        status.state = "completed";
        Plugin.log(`Indexed ${status.indexed} SoundCloud tracks`);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) {
          status.state = "cancelled";
          return;
        }
        status.state = "failed";
        status.error = error instanceof Error ? error.message : String(error);
        Plugin.error(`SoundCloud import failed: ${status.error}`);
      })
      .finally(() => {
        active = undefined;
      });
    active = { controller, done };
    return done;
  }

  async function onSearch(payload: unknown): Promise<void> {
    const {
      endpoint,
      params: parameters,
      user,
    } = payload as Pick<SubsonicContext, "endpoint" | "params" | "user">;
    if (
      parameters.has("noctisLocal") ||
      parameters.has("noctisRefresh") ||
      !enabled ||
      active ||
      (endpoint !== "search3" && endpoint !== "search2")
    )
      return;
    if (!Noctis.auth.can(user, PERMISSION)) return;

    const query = (parameters.get("query")?.[0] ?? "").trim().replace(/^"|"$/g, "").trim();
    if (query.length < 3 || query.length > 200) return;
    const key = query.toLowerCase().replace(/\s+/g, " ");
    if ((recentSearches.get(key) ?? 0) > Date.now()) return;

    recentSearches.delete(key);
    recentSearches.set(key, Date.now() + SEARCH_TTL);
    if (recentSearches.size > SEARCH_CACHE_SIZE) {
      const oldest = recentSearches.keys().next().value;
      if (oldest !== undefined) recentSearches.delete(oldest);
    }

    // Slow SoundCloud requests can finish after the catalog has replied.
    const done = startImport({ query }, SEARCH_LIMIT, 1);
    await Promise.race([done, Bun.sleep(SEARCH_WAIT)]);
  }

  const allowed = async (request: Request): Promise<boolean> => {
    const user = await Noctis.auth.userFrom(request);
    return user !== null && Noctis.auth.can(user, PERMISSION);
  };

  function attach(): void {
    enabled = true;
    crawler?.start();
    if (indexSearches) Plugin.subscribe("hook::onSubsonic::before", onSearch);
    Plugin.defineProvider(SOURCE, {
      name: "SoundCloud",
      clientService: SOURCE,
      clientPlugin: SOURCE,
    });
    Plugin.permissions.define(PERMISSION, "Import public SoundCloud tracks into the catalog");
    Plugin.routes(app => {
      app
        .get("/status", async ({ request, status: respond }) => {
          if (!(await allowed(request)))
            return respond(403, { error: "You need the soundcloud-indexer.import permission" });
          return { ...status };
        })
        .get("/crawl/status", async ({ request, status: respond }) => {
          if (!(await allowed(request)))
            return respond(403, { error: "You need the soundcloud-indexer.import permission" });
          return crawler?.status() ?? { enabled: false };
        })
        .post(
          "/import",
          {
            body: t.Object({
              query: t.Optional(t.String({ maxLength: 200 })),
              url: t.Optional(t.String({ maxLength: 2048 })),
              limit: t.Optional(t.Integer({ minimum: 1, maximum: MAX_LIMIT })),
            }),
          },
          async ({ body, request, status: respond }) => {
            if (!(await allowed(request)))
              return respond(403, { error: "You need the soundcloud-indexer.import permission" });
            const query = body.query?.trim();
            const url = body.url === undefined ? undefined : publicPermalink(body.url);
            if ((!query && !url) || (body.query !== undefined && body.url !== undefined)) {
              return respond(400, {
                error: "Send a nonempty query or a public https://soundcloud.com permalink",
              });
            }
            if (!enabled) return respond(503, { error: "The SoundCloud indexer is stopped" });
            if (active) return respond(409, { error: "A SoundCloud import is already running" });

            const seed = url ? { url } : { query: query ?? "" };
            startImport(seed, body.limit ?? DEFAULT_LIMIT);
            return respond(202, { ...status });
          },
        );
      return app;
    });
  }

  Plugin.subscribe("lifecycle::dirty-enable", attach);
  Plugin.subscribe("lifecycle::disable", async () => {
    enabled = false;
    if (indexSearches) Plugin.unsubscribe("hook::onSubsonic::before", onSearch);
    Plugin.removeAll();
    active?.controller.abort();
    await Promise.all([active?.done, crawler?.stop()]);
  });
  attach();
}
