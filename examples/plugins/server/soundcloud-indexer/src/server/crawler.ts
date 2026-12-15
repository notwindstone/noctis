import { setTimeout as sleep } from "node:timers/promises";

import type { ServerScope } from "../../../../../../apps/server/src/plugins/manager";
import { discover, targetKey, trackOwner, trackRadio, type CrawlTarget } from "./crawl-target";
import { SoundCloudError, type PublicApi } from "./server-api";
import { createTrackIndexer } from "./tracks";

const STORAGE_KEY = "crawl";
const QUEUE_LIMIT = 1000;
const VISITED_LIMIT = 10_000;
const DEFAULT_INTERVAL_MS = 60_000;

interface PendingTarget extends CrawlTarget {
  failures: number;
}

interface Frontier {
  pending: PendingTarget[];
  visited: string[];
  indexed: number;
  failed: number;
}

interface CrawlStatus {
  enabled: boolean;
  queued: number;
  visited: number;
  indexed: number;
  failed: number;
  current: CrawlTarget | null;
  lastError: string | null;
}

interface Crawler {
  enqueue(targets: CrawlTarget[], priority?: boolean): Promise<void>;
  start(): void;
  stop(): Promise<void>;
  status(): CrawlStatus;
}

function addTargets(frontier: Frontier, targets: CrawlTarget[], priority: boolean): Frontier {
  const known = new Set([...frontier.visited, ...frontier.pending.map(targetKey)]);
  const additions: PendingTarget[] = [];
  for (const target of targets) {
    const key = targetKey(target);
    if (known.has(key)) continue;
    known.add(key);
    additions.push({ ...target, failures: 0 });
  }
  if (additions.length === 0) return frontier;
  const pending = priority
    ? [...additions, ...frontier.pending]
    : [...frontier.pending, ...additions];
  return { ...frontier, pending: pending.slice(0, QUEUE_LIMIT) };
}

export async function createCrawler(
  { Plugin, Noctis }: ServerScope,
  api: PublicApi,
  foregroundBusy: () => boolean,
): Promise<Crawler> {
  const configuredInterval = Number(process.env.SOUNDCLOUD_CRAWL_INTERVAL_MS);
  const interval =
    Number.isSafeInteger(configuredInterval) &&
    configuredInterval >= 1000 &&
    configuredInterval <= 3_600_000
      ? configuredInterval
      : DEFAULT_INTERVAL_MS;
  let frontier = (await Plugin.storage.get<Frontier>(STORAGE_KEY)) ?? {
    pending: [],
    visited: [],
    indexed: 0,
    failed: 0,
  };
  let writes = Promise.resolve();
  let current: CrawlTarget | null = null;
  let lastError: string | null = null;
  let worker: { controller: AbortController; done: Promise<void> } | undefined;

  function update(change: (state: Frontier) => Frontier): Promise<void> {
    const result = writes.then(async () => {
      const next = change(frontier);
      if (next === frontier) return;
      await Plugin.storage.set(STORAGE_KEY, next);
      frontier = next;
    });
    writes = result.catch(() => {});
    return result;
  }

  async function crawl(target: PendingTarget, signal: AbortSignal): Promise<void> {
    const key = targetKey(target);
    const withoutTarget = (state: Frontier): PendingTarget[] =>
      state.pending.filter(entry => targetKey(entry) !== key);

    function complete(state: Frontier, indexed: number, failed: boolean): Frontier {
      return {
        pending: withoutTarget(state),
        visited: [...state.visited, key].slice(-VISITED_LIMIT),
        indexed: state.indexed + indexed,
        failed: state.failed + Number(failed),
      };
    }

    try {
      const { tracks, targets } = await discover(target, api, signal);
      const indexTrack = createTrackIndexer(Noctis.catalog);
      let indexed = 0;
      for (const track of tracks) {
        signal.throwIfAborted();
        if (!(await indexTrack(track))) continue;
        targets.push(...trackOwner(track));
        if (indexed === 0 && target.kind !== "related") targets.push(...trackRadio(track));
        indexed++;
      }
      signal.throwIfAborted();
      await update(state => addTargets(complete(state, indexed, false), targets, false));
      lastError = null;
      Plugin.log(
        `Crawled ${key}: indexed ${indexed} tracks, ${frontier.pending.length} targets queued`,
      );
    } catch (error) {
      if (signal.aborted) return;
      lastError = error instanceof Error ? error.message : String(error);
      Plugin.warn(`SoundCloud crawl of ${key} failed: ${lastError}`);
      if (error instanceof SoundCloudError && error.status === 429) return;
      const gone = error instanceof SoundCloudError && [404, 410].includes(error.status);
      if (target.failures >= 2 || gone) {
        await update(state => complete(state, 0, true));
        return;
      }
      await update(state => ({
        ...state,
        pending: [...withoutTarget(state), { ...target, failures: target.failures + 1 }].slice(
          0,
          QUEUE_LIMIT,
        ),
      }));
    }
  }

  async function run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const target = frontier.pending[0];
      if (!target || foregroundBusy()) {
        await sleep(Math.min(interval, 5000), undefined, { signal });
        continue;
      }
      current = { kind: target.kind, id: target.id };
      try {
        await crawl(target, signal);
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        Plugin.warn(`Could not save the SoundCloud crawl queue: ${lastError}`);
      } finally {
        current = null;
      }
      await sleep(interval, undefined, { signal });
    }
  }

  return {
    enqueue: (targets, priority = false) => update(state => addTargets(state, targets, priority)),
    start(): void {
      if (worker) return;
      const controller = new AbortController();
      const done = run(controller.signal).catch((error: unknown) => {
        if (controller.signal.aborted) return;
        lastError = error instanceof Error ? error.message : String(error);
        Plugin.error(`SoundCloud crawler stopped: ${lastError}`);
      });
      worker = { controller, done };
    },
    async stop(): Promise<void> {
      worker?.controller.abort();
      await worker?.done;
      await writes;
      worker = undefined;
    },
    status: () => ({
      enabled: worker !== undefined,
      queued: frontier.pending.length,
      visited: frontier.visited.length,
      indexed: frontier.indexed,
      failed: frontier.failed,
      current,
      lastError,
    }),
  };
}
