import { Capacitor } from "@capacitor/core";
import { Directory, Filesystem } from "@capacitor/filesystem";
import { invoke } from "@tauri-apps/api/core";
import { computed, reactive, shallowReactive, shallowRef, watch } from "vue";

import { haptic } from "./haptics";
import { fetchRange } from "./http";
import { artistNames, sourceOf, STATION_SECONDS, type Song } from "./models";
import { isDesktop, isNative } from "./native";
import { navigate } from "./navigation";
import { networkTick } from "./network";
import * as notifications from "./notifications";
import { writeLog } from "./plugins/log";
import {
  cacheEnabled,
  downloadConcurrency,
  downloadMaxMinutes,
  downloadNotifications,
  maxCacheMb,
  saveAsFiles,
} from "./preferences";
import { services } from "./services/registry";
import { forgetStream, resolveStream } from "./services/stream";
import { isStationSong, markStation } from "./stations";
import { persisted } from "./storage";

/**
 * Offline audio. "Downloads" are kept until removed; the "cache" is filled
 * automatically with songs you play and trimmed (least recently played first) to the
 * size set in Settings → Storage.
 *
 * googlevideo only serves bounded byte ranges, so files are fetched in 1 MB chunks.
 * On Android they go to the app's data directory; in the browser, to Cache Storage. On the
 * desktop they are ordinary files named after the song (src-tauri/src/files.rs), unless
 * "Save as regular files" is off (Settings → Storage): then they go to the webview's Cache
 * Storage like in the browser. Each entry says where its file is, so both kinds coexist.
 */

export type OfflineKind = "download" | "cache";

export interface OfflineEntry {
  song: Song;
  kind: OfflineKind;
  path: string;
  /** Desktop: `path` is a file under the music folder; otherwise it's in Cache Storage / the app's data. */
  store?: "file";
  mimeType: string;
  size: number;
  savedAt: number;
  lastPlayed: number;
}

const CHUNK = 1024 * 1024;
const WEB_CACHE = "noctis-audio";

export const offline = persisted<Record<string, OfflineEntry>>(
  "noctis:offline",
  {},
  value => typeof value === "object" && value !== null && !Array.isArray(value),
);

/** Songs currently being fetched, with progress 0..1. */
export const transfers = reactive(new Map<string, { kind: OfflineKind; progress: number }>());

const sortedEntries = (kind: OfflineKind) =>
  computed(() =>
    Object.values(offline.value)
      .filter(entry => entry.kind === kind)
      .sort((a, b) => b.savedAt - a.savedAt),
  );

export const downloads = sortedEntries("download");
export const cached = sortedEntries("cache");

export const usage = computed(() => {
  let download = 0;
  let cache = 0;
  for (const entry of Object.values(offline.value)) {
    if (entry.kind === "download") download += entry.size;
    else cache += entry.size;
  }
  return { download, cache };
});

export type OfflineState = "none" | "cached" | "downloading" | "downloaded";

export function offlineState(id: string): OfflineState {
  const transfer = transfers.get(id);
  if (transfer?.kind === "download") return "downloading";
  const entry = offline.value[id];
  if (entry?.kind === "download") return "downloaded";
  if (entry?.kind === "cache") return "cached";
  return "none";
}

function extensionFor(mimeType: string): string {
  if (mimeType.includes("webm")) return "webm";
  if (mimeType.includes("mp4") || mimeType.includes("m4a") || mimeType.includes("aac"))
    return "m4a";
  if (mimeType.includes("mpeg")) return "mp3";
  for (const type of ["flac", "ogg", "opus", "wav"]) if (mimeType.includes(type)) return type;
  return "audio";
}

/** "Artist - Title [id].ext" without what Windows doesn't allow in a file name. */
const safeFilenamePart = (text: string) =>
  // eslint-disable-next-line no-control-regex
  text
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, "_")
    .replace(/\s+/g, " ")
    .replace(/[. ]+$/, "")
    .trim();

function fileNameFor(song: Song, extension: string): string {
  const label =
    safeFilenamePart([artistNames(song.artists), song.title].filter(Boolean).join(" - ")).slice(
      0,
      110,
    ) || "song";
  return `${label} [${song.id.replace(/[^\w-]/g, "_")}].${extension}`;
}

function bytesToBase64(bytes: ArrayBuffer): string {
  const view = new Uint8Array(bytes);
  let binary = "";
  for (let i = 0; i < view.length; i += 0x80_00) {
    binary += String.fromCodePoint(...view.subarray(i, i + 0x80_00));
  }
  return btoa(binary);
}

class Cancelled extends Error {}
/** Not an error: the song can't be saved (a station) and is dropped from the run quietly. */
class Skipped extends Error {}

async function fetchAll(
  url: string,
  headers: Record<string, string> | undefined,
  total: number,
  onChunk: (base64: string, bytes: ArrayBuffer | undefined, index: number) => Promise<void>,
  onProgress: (fraction: number) => void,
  isCancelled: () => boolean = () => false,
) {
  let index = 0;
  for (let start = 0; start < total; start += CHUNK, index++) {
    if (isCancelled()) throw new Cancelled();
    const end = Math.min(start + CHUNK, total) - 1;
    let attempt = 0;
    for (;;) {
      const result = await fetchRange(url, start, end, headers);
      const wanted = end - start + 1;
      // A server that ignores Range answers 200 with the whole file: keep this chunk's part of it.
      if (result.status === 200 && result.bytes && result.bytes.byteLength > wanted) {
        result.bytes = result.bytes.slice(start, end + 1);
      }
      if (result.status === 200 || result.status === 206) {
        // A cut-off answer saved as if it were whole makes a file that ends seconds in.
        const base64 = result.base64 ?? "";
        const padding = base64.endsWith("=") ? (base64.endsWith("==") ? 2 : 1) : 0;
        const got = result.bytes?.byteLength ?? Math.floor((base64.length * 3) / 4) - padding;
        if (got === wanted) {
          const base64 = result.base64 ?? (result.bytes ? bytesToBase64(result.bytes) : "");
          await onChunk(base64, result.bytes, index);
          break;
        }
        if (++attempt >= 3) throw new Error(`Got ${got} of ${wanted} bytes at byte ${start}`);
        continue;
      }
      if (++attempt >= 3) throw new Error(`HTTP ${result.status} at byte ${start}`);
    }
    onProgress((end + 1) / total);
  }
}

async function save(
  song: Song,
  kind: OfflineKind,
  isCancelled?: () => boolean,
): Promise<OfflineEntry> {
  const refusal = notDownloadable(song, kind);
  if (refusal) throw new Error(refusal);
  const stream = await resolveStream(song);
  // Stations only show their length once the stream is resolved: leave them out from here on.
  if (stream.live || (stream.duration ?? 0) >= STATION_SECONDS) {
    markStation(song.id);
    writeLog(
      "noctis",
      "info",
      `"${song.title}" is a station (${stream.live ? "live stream" : `${Math.round((stream.duration ?? 0) / 3600)} h long`}); not saving it`,
    );
    throw new Skipped("It is a station, not a song");
  }
  // The bytes only exist decrypted in the content decryption module: what fetchRange
  // would get back is the still-encrypted file.
  if (stream.drm) throw new Error("This stream is DRM-protected and can't be saved as a file");
  const total = stream.contentLength;
  if (!total) throw new Error("Unknown file size");

  const asFile = isDesktop && saveAsFiles.value;
  // Ids from other services may contain ":" ("spotify:track:…"); keep file names plain.
  const path = asFile
    ? `${kind === "download" ? "downloads" : "cache"}/${fileNameFor(song, extensionFor(stream.mimeType))}`
    : `audio/${song.id.replace(/[^\w.-]/g, "_")}.${extensionFor(stream.mimeType)}`;
  const webParts: ArrayBuffer[] = [];

  await fetchAll(
    stream.fetchUrl ?? stream.url,
    stream.fetchHeaders,
    total,
    async (base64, bytes, index) => {
      if (asFile) {
        await invoke("offline_write", { path, data: base64, append: index > 0 });
      } else if (isNative) {
        await (index === 0
          ? Filesystem.writeFile({ path, data: base64, directory: Directory.Data, recursive: true })
          : Filesystem.appendFile({ path, data: base64, directory: Directory.Data }));
      } else if (bytes) {
        webParts.push(bytes);
      }
    },
    progress => {
      const transfer = transfers.get(song.id);
      if (transfer) transfer.progress = progress;
    },
    isCancelled,
  ).catch(async error => {
    // Don't leave half a file behind.
    if (isNative || asFile) await deleteFile(path, asFile ? "file" : undefined);
    throw error;
  });

  if (!isNative && !asFile) {
    const cache = await caches.open(WEB_CACHE);
    await cache.put(
      new Request(`/offline/${path}`),
      new Response(new Blob(webParts, { type: stream.mimeType }), {
        headers: { "content-type": stream.mimeType },
      }),
    );
  }

  return {
    song,
    kind,
    path,
    store: asFile ? "file" : undefined,
    mimeType: stream.mimeType,
    size: total,
    savedAt: Date.now(),
    lastPlayed: Date.now(),
  };
}

async function deleteFile(path: string, store?: "file") {
  try {
    if (store === "file") {
      await invoke("offline_delete", { path });
    } else if (isNative) {
      await Filesystem.deleteFile({ path, directory: Directory.Data });
    } else {
      const cache = await caches.open(WEB_CACHE);
      await cache.delete(new Request(`/offline/${path}`));
    }
  } catch {
    /* already gone */
  }
}

/**
 * Downloads wait in a queue and run a few at a time: the limit is the user's setting
 * (Settings → Storage), lowered by what a song's service declares in `downloads`
 * (parallel transfers, minimum gap between starts) so rate-limited sources aren't hammered.
 * Whoever calls `download` (the app, a plugin) lands in the same queue.
 */
interface Job {
  song: Song;
  source: string;
  done: Promise<void>;
  finish: () => void;
  cancelled: boolean;
}

const pending: Job[] = [];
const running = new Map<string, Job>();
/** `running`, but reactive, for the notifications. */
export const nowRunning = shallowReactive(new Map<string, Song>());
/** Songs waiting for their turn, in order (for the download queue page). */
export const waiting = shallowRef<Song[]>([]);
/** Failed songs and their reason, until retry or clear. */
export const failures = shallowRef<{ song: Song; message: string; offline?: boolean }[]>([]);

const OFFLINE_ERROR =
  /failed to fetch|networkerror|network error|load failed|timed? ?out|unable to resolve|internet/i;

/** What a failed download says on the queue page: words, not "Failed to fetch". */
function failureFor(error: unknown): { message: string; offline: boolean } {
  const message = error instanceof Error ? error.message : String(error);
  if (
    OFFLINE_ERROR.test(message) ||
    (typeof navigator !== "undefined" && navigator.onLine === false)
  ) {
    return { message: "Offline: retries when you're back", offline: true };
  }
  return { message: message.length > 120 ? `${message.slice(0, 120)}…` : message, offline: false };
}

/** Try every failed song again. */
export function retryFailures(only: (failure: { offline?: boolean }) => boolean = () => true) {
  for (const failure of failures.value.filter(only)) void download(failure.song, "download");
}

// The connection is back: songs that failed for lack of it go again on their own.
watch(networkTick, () => {
  if (navigator.onLine !== false) retryFailures(failure => failure.offline === true);
});
export const clearFailures = () => {
  failures.value = [];
};
/** Songs waiting or downloading, kept so a killed app picks the queue up again on the next start. */
const savedQueue = persisted<Song[]>("noctis:download-queue", [], value => Array.isArray(value));

/** Fetches abort as the page goes away; those songs failed only on paper and must stay queued. */
let closing = false;
window.addEventListener("pagehide", () => {
  closing = true;
});
window.addEventListener("pageshow", () => {
  closing = false;
});

const saveQueue = () => {
  waiting.value = pending.map(job => job.song);
  if (closing) return;
  savedQueue.value = [...running.values(), ...pending].map(job => job.song);
};
const lastStart = new Map<string, number>();
let wakeTimer: number | undefined;

/** State shown by the download notification. */
export const batch = reactive({ total: 0, done: 0, failed: 0, active: false, finished: false });

/** 0..1 across the whole run; songs in flight count by their own progress. */
export const batchFraction = computed(() => {
  if (batch.total === 0) return 0;
  let partial = 0;
  for (const transfer of transfers.values())
    if (transfer.kind === "download") partial += transfer.progress;
  return Math.min(1, (batch.done + batch.failed + partial) / batch.total);
});

/** Short progress text for a collapsed notification. */
export const batchPosition = computed(() => `${batch.done} of ${batch.total} downloaded`);

export const batchText = computed(() => {
  if (batch.active) return "Downloading";
  const songs = `${batch.done} ${batch.done === 1 ? "song" : "songs"}`;
  return batch.failed > 0 ? `Downloaded ${songs}, ${batch.failed} failed` : `Downloaded ${songs}`;
});

const NOTIFICATION = "noctis-downloads";

/**
 * The download progress as a system notification, in the foreground too; tapping it opens the
 * download queue page, where a run is cancelled or retried. With notifications off, that page
 * (Settings → Storage) or pressing a song's download button again does the same.
 */
watch(
  () =>
    [
      batch.active,
      batch.finished,
      batchText.value,
      batchFraction.value,
      batchPosition.value,
    ] as const,
  ([active, finished, text, fraction, position]) => {
    if (!active && !finished) {
      notifications.close(NOTIFICATION);
      return;
    }
    if (!downloadNotifications.value) return;
    void notifications.show({
      id: NOTIFICATION,
      title: text,
      body: active ? position : undefined,
      progress: active ? fraction : undefined,
      ongoing: active,
      quiet: true,
      // What to do with the downloads (cancel one or all, retry) is on that page.
      onAction: () => navigate({ name: "downloads-queue" }),
    });
  },
);

function startRun() {
  if (!batch.active)
    Object.assign(batch, { total: 0, done: 0, failed: 0, active: true, finished: false });
}

function endRun() {
  batch.active = false;
  // Everything was cancelled: there's nothing to report.
  batch.finished = batch.total > 0;
  if (batch.failed === 0 && batch.done > 0) haptic("confirm");
  else if (batch.failed > 0) haptic("reject");
}

const runningFor = (source: string) =>
  [...running.values()].filter(job => job.source === source).length;

function pump() {
  window.clearTimeout(wakeTimer);
  let wait = Infinity;
  for (let i = 0; i < pending.length && running.size < Math.max(1, downloadConcurrency.value);) {
    const job = pending[i];
    const limits = services[job.source]?.downloads;
    const gap = limits?.minIntervalMs ?? 0;
    const sinceStart = Date.now() - (lastStart.get(job.source) ?? 0);
    if (runningFor(job.source) >= Math.max(1, limits?.concurrency ?? Infinity)) {
      i++;
    } else if (sinceStart < gap) {
      wait = Math.min(wait, gap - sinceStart);
      i++;
    } else {
      pending.splice(i, 1);
      waiting.value = pending.map(job => job.song);
      lastStart.set(job.source, Date.now());
      running.set(job.song.id, job);
      nowRunning.set(job.song.id, job.song);
      void run(job);
    }
  }
  if (wait !== Infinity) wakeTimer = window.setTimeout(pump, wait);
}

const ATTEMPTS = 3;

/** Retry a song after a dropped connection or stale stream URL. */
async function saveWithRetries(song: Song, isCancelled: () => boolean): Promise<OfflineEntry> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await save(song, "download", isCancelled);
    } catch (error) {
      if (
        error instanceof Cancelled ||
        error instanceof Skipped ||
        isCancelled() ||
        attempt >= ATTEMPTS
      )
        throw error;
      writeLog(
        "noctis",
        "info",
        `Download of "${song.title}" failed (${(error as Error).message}), trying again`,
      );
      // The stream URL may be what went stale: resolve a fresh one.
      forgetStream(song.id);
      await new Promise(resolve => window.setTimeout(resolve, attempt * 2000));
    }
  }
}

async function run(job: Job) {
  const { song, finish } = job;
  try {
    const entry = await saveWithRetries(song, () => job.cancelled);
    offline.value = { ...offline.value, [song.id]: { ...entry, kind: "download" } };
    batch.done++;
  } catch (error) {
    forgetStream(song.id);
    if (error instanceof Cancelled || error instanceof Skipped || job.cancelled) {
      batch.total--;
    } else {
      batch.failed++;
      failures.value = [
        ...failures.value.filter(entry => entry.song.id !== song.id),
        { song, ...failureFor(error) },
      ];
      writeLog("noctis", "warn", `Couldn't download "${song.title}": ${(error as Error).message}`);
    }
  } finally {
    transfers.delete(song.id);
    running.delete(song.id);
    nowRunning.delete(song.id);
    finish();
    saveQueue();
    if (pending.length === 0 && running.size === 0) endRun();
    else pump();
  }
}

function enqueue(song: Song): Promise<void> {
  const queued = pending.find(job => job.song.id === song.id) ?? running.get(song.id);
  if (queued) return queued.done;

  let finish!: () => void;
  const done = new Promise<void>(resolve => {
    finish = resolve;
  });
  startRun();
  batch.total++;
  failures.value = failures.value.filter(entry => entry.song.id !== song.id);
  transfers.set(song.id, { kind: "download", progress: 0 });
  pending.push({ song, source: sourceOf(song), done, finish, cancelled: false });
  saveQueue();
  pump();
  return done;
}

/** Stop one song: drop it from the queue, or abort it between chunks if it's downloading. */
export function cancelDownload(id: string) {
  const index = pending.findIndex(job => job.song.id === id);
  if (index !== -1) {
    const [job] = pending.splice(index, 1);
    transfers.delete(id);
    batch.total--;
    job.finish();
    saveQueue();
    if (running.size === 0 && pending.length === 0 && batch.active) endRun();
    return;
  }
  const job = running.get(id);
  if (job) job.cancelled = true;
}

/** Stop everything: queued songs leave the queue, transfers in progress stop after their current chunk. */
export function cancelDownloads() {
  for (const id of [...pending.map(job => job.song.id), ...running.keys()]) cancelDownload(id);
}

/** Pick up songs a previous session didn't finish. */
const restoredQueue = [...savedQueue.value];
for (const song of restoredQueue) {
  if (!offline.value[song.id]) void enqueue(song);
}
savedQueue.value = [...running.values(), ...pending].map(job => job.song);

/**
 * Save a song on the device. Resolves when it's done (or failed); a download waits its turn
 * in the queue, a cache fill (`kind: 'cache'`, from playback) starts right away.
 */
/** A song that's already a file on this device (Settings → Local music): nothing to download. */
export const isOnDevice = (song: Pick<Song, "source">) => song.source === "device";

/** A cached song becomes a download; as a file it moves from the cache folder to the downloads one. */
async function promote(id: string, song?: Song) {
  const entry = offline.value[id];
  if (!entry) return;
  let path = entry.path;
  if (entry.store === "file" && path.startsWith("cache/")) {
    const moved = `downloads/${path.slice("cache/".length)}`;
    if (
      await invoke("offline_move", { from: path, to: moved }).then(
        () => true,
        () => false,
      )
    )
      path = moved;
  }
  offline.value = {
    ...offline.value,
    [id]: { ...entry, kind: "download", path, ...(song ? { song } : {}) },
  };
}

/** Why a song isn't saved on the device (a station, or longer than Settings → Storage allows), or null. */
export function notDownloadable(song: Song, kind: OfflineKind = "download"): string | null {
  if (isStationSong(song)) return "It is a station, not a song";
  const limit = downloadMaxMinutes.value * 60;
  if (kind === "download" && limit > 0 && (song.duration ?? 0) > limit)
    return `It is longer than ${downloadMaxMinutes.value} minutes`;
  return null;
}

export async function download(song: Song, kind: OfflineKind = "download") {
  if (isOnDevice(song) || notDownloadable(song, kind)) return;
  const existing = offline.value[song.id];
  if (existing) {
    // Promote a cached song to a download without fetching it again.
    if (kind === "download" && existing.kind === "cache") await promote(song.id, song);
    return;
  }
  const transfer = transfers.get(song.id);
  if (transfer) {
    // Already being cached: keep the file as a download once it lands.
    if (kind === "download" && transfer.kind === "cache") {
      transfer.kind = "download";
      startRun();
      batch.total++;
      const inFlight = cacheFills.get(song.id);
      await inFlight;
      if (offline.value[song.id]) {
        await promote(song.id);
        batch.done++;
      } else {
        batch.failed++;
      }
      if (pending.length === 0 && running.size === 0) endRun();
      return;
    }
    return kind === "download" ? enqueue(song) : undefined;
  }

  if (kind === "download") return enqueue(song);

  const fill = cacheFill(song);
  cacheFills.set(song.id, fill);
  await fill;
}

const cacheFills = new Map<string, Promise<void>>();

async function cacheFill(song: Song) {
  transfers.set(song.id, { kind: "cache", progress: 0 });
  try {
    const entry = await save(song, "cache");
    offline.value = { ...offline.value, [song.id]: entry };
    void trimCache();
  } catch {
    forgetStream(song.id);
  } finally {
    transfers.delete(song.id);
    cacheFills.delete(song.id);
  }
}

export async function removeOffline(id: string) {
  const entry = offline.value[id];
  if (!entry) return;
  const next = { ...offline.value };
  delete next[id];
  offline.value = next;
  await deleteFile(entry.path, entry.store);
}

async function clearKind(kind: OfflineKind) {
  const entries = Object.values(offline.value).filter(entry => entry.kind === kind);
  const next = { ...offline.value };
  for (const entry of entries) delete next[entry.song.id];
  offline.value = next;
  await Promise.all(entries.map(entry => deleteFile(entry.path, entry.store)));
}

export const clearCache = () => clearKind("cache");
export const clearDownloads = () => clearKind("download");

/** Drop least recently played cached songs until the cache fits its limit. */
export async function trimCache() {
  const limit = maxCacheMb.value * 1024 * 1024;
  if (limit <= 0) return;

  const entries = Object.values(offline.value)
    .filter(entry => entry.kind === "cache")
    .sort((a, b) => a.lastPlayed - b.lastPlayed);

  let total = entries.reduce((sum, entry) => sum + entry.size, 0);
  for (const entry of entries) {
    if (total <= limit) break;
    total -= entry.size;
    await removeOffline(entry.song.id);
  }
}

watch(maxCacheMb, () => void trimCache());
watch(cacheEnabled, enabled => {
  if (!enabled) void clearCache();
});

let currentObjectUrl: string | null = null;

/** A playable URL for a song stored on the device, or null if it isn't. */
export async function localSource(id: string): Promise<string | null> {
  const entry = offline.value[id];
  if (!entry) return null;

  offline.value = { ...offline.value, [id]: { ...entry, lastPlayed: Date.now() } };

  try {
    if (entry.store === "file") {
      const bytes = await invoke<ArrayBuffer>("offline_read", { path: entry.path });
      if (currentObjectUrl) URL.revokeObjectURL(currentObjectUrl);
      currentObjectUrl = URL.createObjectURL(new Blob([bytes], { type: entry.mimeType }));
      return currentObjectUrl;
    }
    if (isNative) {
      const { uri } = await Filesystem.getUri({ path: entry.path, directory: Directory.Data });
      return Capacitor.convertFileSrc(uri);
    }

    const cache = await caches.open(WEB_CACHE);
    const response = await cache.match(new Request(`/offline/${entry.path}`));
    if (!response) throw new Error("missing");
    if (currentObjectUrl) URL.revokeObjectURL(currentObjectUrl);
    currentObjectUrl = URL.createObjectURL(await response.blob());
    return currentObjectUrl;
  } catch {
    // The file vanished (cleared storage); forget the entry so it can be fetched again.
    const next = { ...offline.value };
    delete next[id];
    offline.value = next;
    return null;
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(0, Math.round(bytes / 1024))} KB`;
  // "512 MB", not "512.0 MB" (the limit it's shown next to is a round number).
  if (bytes < 1024 * 1024 * 1024)
    return `${(bytes / 1024 / 1024).toFixed(1).replace(/\.0$/, "")} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2).replace(/\.?0+$/, "")} GB`;
}
