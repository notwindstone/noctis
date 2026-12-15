import { computed, ref, shallowRef, watch } from "vue";

import { artworkHue } from "./artColor";
import { haptic } from "./haptics";
import { requestBytes } from "./http";
import { recordPlay } from "./library";
import { STATION_SECONDS } from "./models";
import { artistNames, type Playlist, type Song, type StreamInfo } from "./models";
import { download, localSource, offline, removeOffline } from "./offline";
import { runAfterHooks, runBeforeHooks } from "./plugins/hooks";
import { writeLog } from "./plugins/log";
import {
  autoplayRelated,
  autoSkipLonger,
  autoSkipShorter,
  cacheEnabled,
  mediaControls,
  muted,
  persistentQueue,
  skipFailed as skipFailedSetting,
  previousRestart,
  repeatMode,
  shuffleEnabled,
  volume,
} from "./preferences";
import { getChapters, queueMore, radio, radioFor, startQueue } from "./services/api";
import { forgetStream, resolveStream } from "./services/stream";
import type { Chapter, RadioSeed } from "./services/types";
import { notify } from "./snackbar";
import { isStationSong, markStation } from "./stations";
import { readJson, writeJson } from "./storage";
import { beginListening, reportListening } from "./subsonic/personal";
import { artworkHue as themeArtworkHue } from "./theme";
import { thumbnailAt } from "./thumbnails";

const audio = new Audio();
audio.preload = "auto";
/** Audio element used by playback and analysis. */
export const audioElement: Readonly<HTMLAudioElement> = audio;

export const queue = shallowRef<Song[]>([]);
export const currentIndex = ref(-1);
/** Where the queue came from, e.g. "Radio · Song title" or an album name. */
export const queueTitle = ref("");

export const isPlaying = ref(false);
export const isLoading = ref(false);
export const position = ref(0);
export const duration = ref(0);
/** Seconds loaded from the current position. */
export const bufferedEnd = ref(0);
export const playbackError = ref<string | null>(null);
/** What the current song plays from: its stream (format, bitrate), or a download. For "Play from". */
export const nowPlayingFrom = shallowRef<{ stream: StreamInfo | null; downloaded: boolean } | null>(
  null,
);
/** Hue of the current artwork (null for monochrome art), for player colours. */
export const currentHue = ref<number | null>(null);

export const currentSong = computed<Song | null>(() => queue.value[currentIndex.value] ?? null);
export const hasNext = computed(
  () => currentIndex.value < queue.value.length - 1 || repeatMode.value === "all",
);
export const progress = computed(() =>
  duration.value > 0 ? Math.min(1, position.value / duration.value) : 0,
);
/** The current song's chapters (empty for most songs: only long mixes and albums-in-one-file have them). */
export const chapters = shallowRef<Chapter[]>([]);
export const currentChapter = computed(() => {
  let found: Chapter | null = null;
  for (const chapter of chapters.value) if (chapter.start <= position.value + 0.5) found = chapter;
  return found;
});
/** Songs shorter than this aren't asked for chapters. */
const CHAPTERS_MIN_SECONDS = 360;
export const upNext = computed(() => queue.value.slice(currentIndex.value + 1));

/** The order before shuffling, so turning shuffle off restores it. */
let unshuffled: Song[] | null = null;
let continuation: { token?: string; playlistId?: string; source?: string } = {};
let fetchingMore = false;
let loadToken = 0;
let pendingSeek: number | null = null;
let retriedExpired = false;
/** Times the current song's stream was cut off and loaded again (see the 'ended' handler). */
let cutOffRetries = 0;
const MAX_CUT_OFF_RETRIES = 3;
/** The stream the current song plays from; null for downloads, local files and nothing loaded. */
let currentStream: StreamInfo | null = null;
let pausedAt = 0;
let resumeWatch: number | undefined;
/** Consecutive songs that failed to play. */
let failureStreak = 0;
const MAX_FAILURE_STREAK = 5;
/** Song waiting to count as played and seconds heard. */
let unrecorded: Song | null = null;
let listened = 0;
let lastTime = 0;
/** Heard this long (or the whole song, if it's shorter) before it shows up in Recently played. */
const RECORD_AFTER_SECONDS = 10;

/**
 * Paused longer than this, resuming fetches a fresh stream: the URL may have expired, the
 * network may have changed (some URLs only work from the address that asked for them),
 * and Android may have dropped the paused element's connection.
 */
const STALE_PAUSE_MS = 10 * 60_000;
/** A resume that has no audio to play after this long loads the stream again. */
const RESUME_TIMEOUT_MS = 8000;

let drmSession: MediaKeySession | null = null;
let drmKeys: MediaKeys | null = null;
let drmKeySystem = "";

async function closeDrm() {
  const session = drmSession;
  drmSession = null;
  if (session) await session.close().catch(() => {});
}

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.codePointAt(i)!;
  return bytes;
}

/** What the audio capabilities ask for by default; services can name their codecs. */
const DEFAULT_DRM_CODECS = ['audio/mp4; codecs="mp4a.40.2"', 'audio/mp4; codecs="mp4a.40.5"'];

/** The CDM asks for a license: POST its challenge, feed the answer back into the session. */
async function answerLicense(
  session: MediaKeySession,
  event: MediaKeyMessageEvent,
  drm: NonNullable<StreamInfo["drm"]>,
) {
  const { status, bytes } = await requestBytes(drm.licenseUrl, {
    method: "POST",
    headers: { "content-type": "application/octet-stream", ...drm.licenseHeaders },
    body: event.message,
  });
  if (status < 200 || status >= 300 || bytes.byteLength === 0)
    throw new Error(`the license server answered HTTP ${status || "none"}`);
  if (drmSession === session) await session.update(new Uint8Array(bytes));
}

/** Attach MediaKeys for a DRM stream and open its session; throws when the device can't. */
async function attachDrm(stream: StreamInfo) {
  const drm = stream.drm!;
  await closeDrm();
  if (typeof navigator.requestMediaKeySystemAccess !== "function") {
    throw new TypeError("this device has no content decryption module");
  }
  const codecs =
    drm.codecs ??
    (stream.mimeType.includes("flac")
      ? ['audio/mp4; codecs="flac"', ...DEFAULT_DRM_CODECS]
      : DEFAULT_DRM_CODECS);
  const base: MediaKeySystemConfiguration = {
    initDataTypes: ["cenc"],
    distinctiveIdentifier: "optional",
    persistentState: "optional",
    sessionTypes: ["temporary"],
  };
  let access: MediaKeySystemAccess;
  try {
    // Services ask for software crypto first; some devices only do it without the robustness level.
    access = await navigator.requestMediaKeySystemAccess(drm.system, [
      {
        ...base,
        audioCapabilities: codecs.map(contentType => ({
          contentType,
          robustness: "SW_SECURE_CRYPTO",
        })),
      },
      { ...base, audioCapabilities: codecs.map(contentType => ({ contentType })) },
    ]);
  } catch {
    throw new Error(`this device can't decrypt ${drm.system} audio`);
  }
  let keys = drmKeys;
  if (!keys || drmKeySystem !== drm.system) {
    if (audio.mediaKeys) await audio.setMediaKeys(null).catch(() => {});
    keys = await access.createMediaKeys();
    await audio.setMediaKeys(keys);
    drmKeys = keys;
    drmKeySystem = drm.system;
    if (drm.certificateUrl) {
      const { bytes } = await requestBytes(drm.certificateUrl, { headers: drm.licenseHeaders });
      if (bytes.byteLength > 0) await keys.setServerCertificate(new Uint8Array(bytes));
    }
  } else if (audio.mediaKeys !== keys) {
    await audio.setMediaKeys(keys);
  }
  const session = keys.createSession("temporary");
  session.addEventListener("message", event => {
    answerLicense(session, event, drm).catch(error => {
      writeLog("noctis", "warn", `DRM license failed: ${(error as Error).message}`);
    });
  });
  drmSession = session;
  await session.generateRequest("cenc", base64ToBytes(drm.initData));
}

function updateMediaSession(song: Song) {
  if (!("mediaSession" in navigator) || typeof MediaMetadata === "undefined") return;
  // "Lock screen controls" off: the system's media overlay shouldn't know about the song at all.
  if (!mediaControls.value) return;
  const art = thumbnailAt(song.thumbnail, 512);
  navigator.mediaSession.metadata = new MediaMetadata({
    title: song.title,
    artist: artistNames(song.artists),
    album: song.album?.name ?? "",
    artwork: art ? [{ src: art, sizes: "512x512" }] : [],
  });
}

async function load(index: number, autoplay = true, reload = false) {
  const song = queue.value[index];
  if (!song) return;

  if (autoplay && !reload) {
    // Plugins can skip songs (e.g. a filter): "stop" moves on to the next one.
    const outcome = await runBeforeHooks("onPlay", { song, index });
    if (outcome.stopped) {
      if (index < queue.value.length - 1) void load(index + 1, autoplay);
      return;
    }
  }

  // A station is a placeholder with seconds of audio: don't start it, go on to the next song.
  if (autoplay && isStationSong(song) && index < queue.value.length - 1) {
    writeLog("noctis", "info", `Skipping "${song.title}": it is a station`);
    void load(index + 1, autoplay);
    return;
  }

  if (!reload) reportListening(playbackError.value ? "stop" : "skip", listened, duration.value);
  const token = ++loadToken;
  writeLog(
    "noctis",
    "info",
    `Loading "${song.title}" (${index + 1}/${queue.value.length}) from ${song.source ?? "its service"}${reload ? " again" : ""}`,
  );
  currentIndex.value = index;
  position.value = 0;
  duration.value = song.duration ?? 0;
  playbackError.value = null;
  isLoading.value = true;
  retriedExpired = false;
  if (!reload) cutOffRetries = 0;
  currentStream = null;
  nowPlayingFrom.value = null;
  pausedAt = Date.now();
  window.clearTimeout(resumeWatch);
  audio.pause();
  // Release the old media pipeline before replacing its MediaKeys.
  audio.removeAttribute("src");
  audio.load();
  await closeDrm();

  updateMediaSession(song);
  if (!reload) {
    chapters.value = [];
    if (!song.duration || song.duration >= CHAPTERS_MIN_SECONDS) {
      void getChapters(song)
        .then(list => {
          if (token === loadToken) chapters.value = list;
        })
        .catch(() => {});
    }
    // Recently played only gets songs that actually played for a while (see the timeupdate handler).
    unrecorded = autoplay ? song : null;
    listened = 0;
    lastTime = 0;
  }
  void artworkHue(song.thumbnail).then(hue => {
    if (token === loadToken) {
      currentHue.value = hue;
      themeArtworkHue.value = hue;
    }
  });
  void maybeFetchMore();
  savePlaybackState();

  // A reload (another "Play from" source) skips downloads: the point is the new source.
  let source = reload ? null : await localSource(song.id);
  let streamed = false;

  if (!source) {
    try {
      const stream = await resolveStream(song);
      if (token !== loadToken) return;
      source = stream.url;
      currentStream = stream;
      streamed = true;
      writeLog("noctis", "info", `Stream for "${song.title}": ${describeStream(stream)}`);
    } catch (error) {
      if (token !== loadToken) return;
      writeLog("noctis", "warn", `No stream for "${song.title}":`, error);
      isLoading.value = false;
      haptic("reject");
      playbackError.value = (error as Error).message || "This song could not be played.";
      notify(`Couldn't play "${song.title}": ${playbackError.value}`);
      if (autoplay) skipFailed(index);
      return;
    }
  }

  if (token !== loadToken) return;
  audio.src = source;

  // A DRM session failure is a stream failure.
  if (currentStream?.drm) {
    try {
      await attachDrm(currentStream);
    } catch (error) {
      if (token !== loadToken) return;
      isLoading.value = false;
      haptic("reject");
      playbackError.value = `This song is DRM-protected and ${(error as Error).message}.`;
      notify(`Couldn't play "${song.title}": ${playbackError.value}`);
      if (autoplay) skipFailed(index);
      return;
    }
    if (token !== loadToken) return;
  }
  nowPlayingFrom.value = { stream: currentStream, downloaded: !streamed };

  if (autoplay) {
    try {
      await audio.play();
      if (!reload) runAfterHooks("onPlay", { song, index });
    } catch (error) {
      if (token === loadToken && (error as DOMException).name !== "AbortError") {
        isLoading.value = false;
      }
    }
  } else {
    isLoading.value = false;
  }

  // DRM and live streams cannot fill the cache.
  if (
    streamed &&
    cacheEnabled.value &&
    !offline.value[song.id] &&
    !currentStream?.drm &&
    !currentStream?.live
  ) {
    // Fill the cache in the background once playback is under way.
    const startCaching = () => {
      if (currentSong.value?.id === song.id) void download(song, "cache");
    };
    window.setTimeout(startCaching, 4000);
  }
}

/** A song that can't play: move on to the next one, still playing, unless the whole stretch is failing. */
function skipFailed(index: number) {
  if (
    !skipFailedSetting.value ||
    currentIndex.value !== index ||
    ++failureStreak > MAX_FAILURE_STREAK
  )
    return;
  if (index < queue.value.length - 1) void load(index + 1);
}

/** Autoplay and radio songs that pass the length limits. Unknown lengths stay. */
function withinLimits(songs: Song[]): Song[] {
  const shorter = autoSkipShorter.value;
  const longer = autoSkipLonger.value;
  if (!shorter && !longer) return songs;
  return songs.filter(
    song =>
      !song.duration ||
      ((!shorter || song.duration >= shorter) && (!longer || song.duration <= longer)),
  );
}

/** Keep the queue topped up from the radio/playlist continuation or related songs. */
async function maybeFetchMore() {
  if (fetchingMore || currentIndex.value < queue.value.length - 4) return;
  const last = queue.value.at(-1);
  if (!last) return;

  fetchingMore = true;
  try {
    let songs: Song[] = [];
    if (continuation.token) {
      const page = await queueMore(
        continuation.token,
        continuation.playlistId,
        continuation.source,
      );
      continuation = {
        token: page.continuation,
        playlistId: page.playlistId,
        source: continuation.source,
      };
      songs = page.songs;
    } else if (autoplayRelated.value && repeatMode.value !== "all") {
      const page = await radioFor(last);
      continuation = { token: page.continuation, playlistId: page.playlistId, source: last.source };
      songs = page.songs;
    }

    const known = new Set(queue.value.map(song => song.id));
    const fresh = withinLimits(songs).filter(song => !known.has(song.id));
    if (fresh.length > 0) {
      queue.value = [...queue.value, ...fresh];
      if (unshuffled) unshuffled = [...unshuffled, ...fresh];
      savePlaybackState();
    }
  } catch {
    /* related songs are a bonus; the queue still plays */
  } finally {
    fetchingMore = false;
  }
}

/**
 * Load the current song again where it is (playing or paused), e.g. after "Play from"
 * picked another source. Doesn't count as another play.
 */
export async function reloadCurrent(play = isPlaying.value) {
  const index = currentIndex.value;
  const song = queue.value[index];
  if (!song) return;
  const at = audio.src ? audio.currentTime || position.value : position.value;
  forgetStream(song.id);
  pendingSeek = at > 0 ? at : null;
  await load(index, play, true);
}

/** Whether resuming should fetch a fresh stream instead of trusting the paused one. */
function streamIsStale(): boolean {
  if (!currentStream) return false;
  return Date.now() - pausedAt > STALE_PAUSE_MS || currentStream.expiresAt - Date.now() < 60_000;
}

/**
 * Resuming a stream that never gets going (a dead connection after a long pause, a URL
 * that stopped working without an error) loads it again where it was.
 */
function watchResume() {
  window.clearTimeout(resumeWatch);
  if (!currentStream) return;
  const token = loadToken;
  resumeWatch = window.setTimeout(() => {
    if (
      token !== loadToken ||
      audio.paused ||
      audio.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA
    )
      return;
    void reloadCurrent(true);
  }, RESUME_TIMEOUT_MS);
}

function setQueue(
  songs: Song[],
  startIndex: number,
  title: string,
  next: { token?: string; playlistId?: string; source?: string } = {},
) {
  unshuffled = null;
  continuation = next;
  queueTitle.value = title;

  if (shuffleEnabled.value && songs.length > 1) {
    unshuffled = songs;
    const first = songs[startIndex];
    const rest = songs.filter((_, index) => index !== startIndex);
    queue.value = [first, ...shuffleArray(rest)];
    void load(0);
  } else {
    queue.value = songs;
    void load(startIndex);
  }
}

/** Play a list (album, playlist, search results) starting at one song. */
export function playSongs(songs: Song[], startIndex = 0, title = "") {
  if (songs.length === 0) return;
  setQueue(songs, Math.min(Math.max(startIndex, 0), songs.length - 1), title);
}

/**
 * Play one song, followed by its radio. If the song is the one playing, it keeps playing
 * where it is (restarting it would throw away its progress) and only what follows changes.
 */
export async function playSong(song: Song) {
  const current = currentSong.value;
  if (current && current.id === song.id && current.source === song.source && audio.src) {
    unshuffled = null;
    continuation = {};
    queueTitle.value = `Radio • ${song.title}`;
    queue.value = [current];
    currentIndex.value = 0;
  } else {
    setQueue([song], 0, `Radio • ${song.title}`);
  }
  const token = loadToken;
  try {
    const page = await radioFor(song);
    if (token !== loadToken && currentSong.value?.id !== song.id) return;
    const rest = withinLimits(page.songs.filter(item => item.id !== song.id));
    if (rest.length === 0) {
      notify(`No radio for "${song.title}"`);
      return;
    }
    // Whatever the queue held meanwhile (autoplay may have added songs) is replaced by the radio.
    queue.value = [...queue.value.slice(0, currentIndex.value + 1), ...rest];
    continuation = { token: page.continuation, playlistId: page.playlistId, source: song.source };
    savePlaybackState();
  } catch (error) {
    writeLog("noctis", "warn", `Couldn't start a radio from "${song.title}":`, error);
    notify(`Couldn't start a radio from "${song.title}"`);
  }
}

export const startRadio = playSong;

/** Mixes and radios from home rows. */
export async function playRadio(playlist: Playlist) {
  try {
    isLoading.value = true;
    const page = await startQueue(
      { playlistId: playlist.id, videoId: playlist.radio?.videoId, params: playlist.radio?.params },
      playlist.source,
    );
    const songs = withinLimits(page.songs);
    if (songs.length === 0) throw new Error("empty");
    setQueue(songs, 0, playlist.title, {
      token: page.continuation,
      playlistId: page.playlistId,
      source: playlist.source,
    });
  } catch {
    isLoading.value = false;
    notify(`Couldn't start "${playlist.title}"`);
  }
}

/** An opaque queue from a page, e.g. an artist's shuffle or radio. */
export async function playFromQueueSource(options: {
  playlistId: string;
  params?: string;
  title: string;
  source?: string;
}) {
  try {
    isLoading.value = true;
    const page = await startQueue(
      { playlistId: options.playlistId, params: options.params },
      options.source,
    );
    const songs = withinLimits(page.songs);
    if (songs.length === 0) throw new Error("empty");
    setQueue(songs, 0, options.title, {
      token: page.continuation,
      playlistId: page.playlistId,
      source: options.source,
    });
  } catch {
    isLoading.value = false;
    notify(`Couldn't play "${options.title}"`);
  }
}

/** A radio from an album or playlist page. */
export async function playRadioFrom(seed: RadioSeed, title: string, source?: string) {
  try {
    isLoading.value = true;
    const page = await radio(seed, source);
    const songs = withinLimits(page.songs);
    if (songs.length === 0) throw new Error("empty");
    setQueue(songs, 0, title, { token: page.continuation, playlistId: page.playlistId, source });
  } catch {
    isLoading.value = false;
    notify(`Couldn't start "${title}"`);
  }
}

export function playNext(song: Song) {
  if (!currentSong.value) return playSongs([song]);
  const list = queue.value.filter(
    (item, index) => item.id !== song.id || index === currentIndex.value,
  );
  const current = list.findIndex(item => item.id === currentSong.value?.id);
  list.splice(current + 1, 0, song);
  queue.value = list;
  currentIndex.value = current;
  savePlaybackState();
  notify(`"${song.title}" will play next`);
}

export function addToQueue(song: Song) {
  if (!currentSong.value) return playSongs([song]);
  if (queue.value.some(item => item.id === song.id)) {
    notify("Already in the queue");
    return;
  }
  queue.value = [...queue.value, song];
  savePlaybackState();
  notify(`Added "${song.title}" to the queue`);
}

export function removeFromQueue(index: number) {
  if (index === currentIndex.value) return;
  const list = [...queue.value];
  list.splice(index, 1);
  queue.value = list;
  if (index < currentIndex.value) currentIndex.value--;
  savePlaybackState();
}

export function moveInQueue(from: number, to: number) {
  if (from === to) return;
  const list = [...queue.value];
  const [moved] = list.splice(from, 1);
  list.splice(to, 0, moved);
  const currentId = currentSong.value?.id;
  queue.value = list;
  currentIndex.value = list.findIndex(song => song.id === currentId);
  savePlaybackState();
}

export function jumpTo(index: number) {
  if (index === currentIndex.value) return void togglePlay();
  void load(index);
}

export async function togglePlay() {
  if (!currentSong.value) return;

  if (!audio.src) {
    // Restored queue: nothing loaded yet.
    const resumeAt = position.value;
    pendingSeek = resumeAt > 0 ? resumeAt : null;
    await load(currentIndex.value);
    return;
  }

  if (audio.paused) {
    if (streamIsStale()) {
      await reloadCurrent(true);
      return;
    }
    watchResume();
    try {
      await audio.play();
    } catch (error) {
      if ((error as DOMException).name === "AbortError") return;
      // The paused stream may be gone; a fresh one usually plays.
      if (currentStream) await reloadCurrent(true);
      else notify("Playback could not start.");
    }
  } else {
    audio.pause();
  }
}

export function pause() {
  audio.pause();
}

/** Play if paused (for remote controls, which say "play" rather than "toggle"). */
export async function resume() {
  if (!currentSong.value || (audio.src && !audio.paused)) return;
  await togglePlay();
}

/** Bumped on every seek, so the lock screen can resync its progress bar. */
export const seekCount = ref(0);

/** Stop and clear the queue; the mini player disappears. */
export function stopPlayback() {
  reportListening("stop", listened, duration.value);
  loadToken++;
  currentStream = null;
  nowPlayingFrom.value = null;
  window.clearTimeout(resumeWatch);
  audio.pause();
  audio.removeAttribute("src");
  audio.load();
  queue.value = [];
  currentIndex.value = -1;
  queueTitle.value = "";
  unshuffled = null;
  continuation = {};
  isPlaying.value = false;
  isLoading.value = false;
  position.value = 0;
  duration.value = 0;
  currentHue.value = null;
  themeArtworkHue.value = null;
  if ("mediaSession" in navigator) navigator.mediaSession.metadata = null;
  writeJson(STATE_KEY, null);
}

export function next() {
  if (currentIndex.value < queue.value.length - 1) {
    void load(currentIndex.value + 1);
  } else if (repeatMode.value === "all" && queue.value.length > 0) {
    void load(0);
  }
}

export function previous() {
  // Past the configured point (Settings → Playback) Previous starts the song over.
  const limit = previousRestart.value;
  const restarts =
    limit === "off" ? false : audio.currentTime > (limit === "full" ? 1 : Number(limit));
  if (restarts || currentIndex.value <= 0) {
    seek(0);
    return;
  }
  void load(currentIndex.value - 1);
}

export function seek(seconds: number) {
  const max = Number.isFinite(audio.duration) ? audio.duration : duration.value;
  const target = Math.min(Math.max(seconds, 0), max || 0);
  if (audio.src) audio.currentTime = target;
  position.value = target;
  seekCount.value++;
}

export function seekToRatio(ratio: number) {
  seek(ratio * (duration.value || 0));
}

function shuffleArray<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const swap = copy[i];
    copy[i] = copy[j];
    copy[j] = swap;
  }
  return copy;
}

export function toggleShuffle() {
  shuffleEnabled.value = !shuffleEnabled.value;
  const current = currentSong.value;
  if (!current) return;

  if (shuffleEnabled.value) {
    unshuffled = queue.value;
    const before = queue.value.slice(0, currentIndex.value + 1);
    const after = shuffleArray(queue.value.slice(currentIndex.value + 1));
    queue.value = [...before, ...after];
  } else if (unshuffled) {
    queue.value = unshuffled;
    currentIndex.value = Math.max(
      0,
      unshuffled.findIndex(song => song.id === current.id),
    );
    unshuffled = null;
  }
  savePlaybackState();
}

export function cycleRepeat() {
  repeatMode.value =
    repeatMode.value === "off" ? "all" : repeatMode.value === "all" ? "one" : "off";
}

/** Play an entire list shuffled. */
export function shufflePlay(songs: Song[], title = "") {
  if (songs.length === 0) return;
  const start = Math.floor(Math.random() * songs.length);
  if (!shuffleEnabled.value) toggleShuffle();
  setQueue(songs, start, title);
}

function updateBuffered() {
  const ranges = audio.buffered;
  const at = audio.currentTime;
  let end = 0;
  // The range playback is in; seeking elsewhere starts a new one, so only that one counts.
  for (let i = 0; i < ranges.length; i++) {
    if (ranges.start(i) <= at + 0.25 && ranges.end(i) >= at) end = Math.max(end, ranges.end(i));
  }
  if (Math.abs(end - bufferedEnd.value) > 0.25) bufferedEnd.value = end;
}

for (const event of ["progress", "loadedmetadata", "seeked", "emptied", "canplay"] as const)
  audio.addEventListener(event, updateBuffered);

audio.addEventListener("timeupdate", () => {
  position.value = audio.currentTime;
  updateBuffered();
  if (audio.seeking) {
    lastTime = audio.currentTime;
    return;
  }
  // Only time actually heard counts: a seek is a jump, not listening.
  const step = audio.currentTime - lastTime;
  if (step > 0 && step < 2.5) listened += step;
  lastTime = audio.currentTime;
  if (
    unrecorded &&
    listened >= Math.min(RECORD_AFTER_SECONDS, duration.value || RECORD_AFTER_SECONDS)
  ) {
    reportListening("progress", listened, duration.value);
    recordPlay(unrecorded);
    unrecorded = null;
  }
});

/** One line about a stream for the log (no URL: it carries tokens). */
function describeStream(stream: StreamInfo): string {
  let host = "unknown host";
  try {
    host = new URL(stream.url).host;
  } catch {
    /* blob: and data: URLs have none */
  }
  return [
    stream.mimeType,
    `${Math.round(stream.bitrate / 1000)} kbps`,
    stream.contentLength ? `${(stream.contentLength / 1024 / 1024).toFixed(1)} MB` : "size unknown",
    stream.live ? "live" : undefined,
    stream.duration ? `${Math.round(stream.duration)} s` : undefined,
    stream.drm ? `DRM ${stream.drm.system}` : undefined,
    host,
  ]
    .filter(Boolean)
    .join(", ");
}

audio.addEventListener("loadedmetadata", () => {
  const song = currentSong.value;
  if (song)
    writeLog(
      "noctis",
      "info",
      `"${song.title}": the audio reports ${Number.isFinite(audio.duration) ? `${Math.round(audio.duration)} s` : audio.duration} (the song said ${song.duration ?? "nothing"})`,
    );
  if (song && Number.isFinite(audio.duration) && audio.duration >= STATION_SECONDS) {
    // Its length gave it away: remember it, and move on.
    markStation(song.id);
    writeLog(
      "noctis",
      "info",
      `"${song.title}" is a station (${Math.round(audio.duration / 3600)} h long)`,
    );
    notify(`"${song.title}" is a station: skipped`);
    if (currentIndex.value < queue.value.length - 1) next();
    else audio.pause();
    return;
  }
  if (Number.isFinite(audio.duration) && audio.duration > 0) duration.value = audio.duration;
  if (pendingSeek !== null) {
    audio.currentTime = Math.min(pendingSeek, audio.duration || pendingSeek);
    pendingSeek = null;
  }
});

audio.addEventListener("seeking", () => {
  if (
    audio.loop &&
    duration.value > 0 &&
    lastTime >= duration.value - 0.6 &&
    audio.currentTime < 0.6
  ) {
    reportListening("end", listened, duration.value);
    listened = 0;
    unrecorded = currentSong.value;
  }
});
audio.addEventListener("seeked", () => {
  lastTime = audio.currentTime;
});
audio.addEventListener("playing", () => {
  if (currentSong.value?.recordingId) beginListening(currentSong.value, listened);
  isLoading.value = false;
  isPlaying.value = true;
  // It plays again: a later expiry deserves its own retry.
  retriedExpired = false;
  failureStreak = 0;
  window.clearTimeout(resumeWatch);
});
audio.addEventListener("play", () => {
  isPlaying.value = true;
});
audio.addEventListener("pause", () => {
  if (listened >= 10) reportListening("progress", listened, duration.value);
  isPlaying.value = false;
  pausedAt = Date.now();
  savePlaybackState();
});
audio.addEventListener("waiting", () => {
  isLoading.value = true;
});
audio.addEventListener("stalled", () => {
  const song = currentSong.value;
  if (song)
    writeLog(
      "noctis",
      "warn",
      `"${song.title}" stalled at ${Math.round(audio.currentTime)} s (network state ${audio.networkState}, ready state ${audio.readyState})`,
    );
});
audio.addEventListener("canplay", () => {
  isLoading.value = false;
});

audio.addEventListener("ended", () => {
  // A short stream end can mean that the server cut the connection.
  // Reload it from the stopped position a few times.
  const song = currentSong.value;
  const length = audio.duration;
  if (
    song &&
    currentStream &&
    Number.isFinite(length) &&
    length > 0 &&
    audio.currentTime < length - 3
  ) {
    writeLog(
      "noctis",
      "warn",
      `"${song.title}" ended at ${Math.round(audio.currentTime)}s of ${Math.round(length)}s${cutOffRetries < MAX_CUT_OFF_RETRIES ? "; loading it again" : ""}`,
    );
    if (cutOffRetries < MAX_CUT_OFF_RETRIES) {
      cutOffRetries++;
      void reloadCurrent(true);
      return;
    }
  }
  if (song) {
    const early = Number.isFinite(length) && length > 0 && audio.currentTime < length - 3;
    writeLog(
      "noctis",
      early ? "warn" : "info",
      `"${song.title}" ended at ${Math.round(audio.currentTime)}s of ${Math.round(length)}s (${currentStream ? "streamed" : "from this device"})`,
    );
    // A saved copy that stops short is broken (an interrupted save): drop it and stream the song instead.
    if (early && !currentStream && offline.value[song.id] && cutOffRetries < MAX_CUT_OFF_RETRIES) {
      cutOffRetries++;
      void removeOffline(song.id).then(() => reloadCurrent(true));
      return;
    }
  }
  reportListening(audio.currentTime < length - 3 ? "stop" : "end", listened, duration.value);
  if (repeatMode.value === "one") return;
  if (currentIndex.value < queue.value.length - 1 || repeatMode.value === "all") {
    next();
  } else {
    isPlaying.value = false;
  }
});

audio.addEventListener("error", () => {
  const song = currentSong.value;
  if (!song || !audio.src) return;
  // MediaError codes: 1 aborted, 2 network, 3 decode, 4 source not supported.
  writeLog(
    "noctis",
    "warn",
    `Playback error for "${song.title}": code ${audio.error?.code ?? "?"}${audio.error?.message ? ` (${audio.error.message})` : ""} at ${Math.round(audio.currentTime)} s, network state ${audio.networkState}, ready state ${audio.readyState}${currentStream ? `, stream: ${describeStream(currentStream)}` : ", from this device"}`,
  );

  // Stream URLs expire after a few hours; get a fresh one once and resume.
  if (
    !retriedExpired &&
    !audio.src.startsWith("blob:") &&
    !audio.src.includes("_capacitor_file_")
  ) {
    retriedExpired = true;
    forgetStream(song.id);
    const resumeAt = audio.currentTime;
    void resolveStream(song)
      .then(stream => {
        if (currentSong.value?.id !== song.id) return;
        pendingSeek = resumeAt;
        currentStream = stream;
        nowPlayingFrom.value = { stream, downloaded: false };
        audio.src = stream.url;
        return audio.play();
      })
      .catch(() => {
        isLoading.value = false;
        playbackError.value = "The stream was refused.";
        notify(`Couldn't play "${song.title}".`);
        skipFailed(currentIndex.value);
      });
    return;
  }

  // A stream that can't play isn't kept: trying again resolves it afresh.
  forgetStream(song.id);
  isLoading.value = false;
  playbackError.value = "The stream was refused.";
  notify(`Couldn't play "${song.title}".`);
  skipFailed(currentIndex.value);
});

export const playbackVolume = computed({
  get: () => (muted.value ? 0 : volume.value),
  set(level: number) {
    muted.value = level === 0;
    if (level > 0) volume.value = level;
  },
});

export function toggleMute(): void {
  muted.value = !muted.value;
}

watch(
  playbackVolume,
  level => {
    audio.volume = level / 100;
    audio.muted = level === 0;
  },
  { immediate: true },
);

watch(repeatMode, mode => {
  audio.loop = mode === "one";
});

interface SavedPlayback {
  queue: Song[];
  index: number;
  position: number;
  title: string;
}

const STATE_KEY = "noctis:playback";
let lastSave = 0;

function savePlaybackState() {
  if (!persistentQueue.value) return;
  lastSave = Date.now();
  writeJson(STATE_KEY, {
    queue: queue.value.slice(0, 500),
    index: currentIndex.value,
    position: position.value,
    title: queueTitle.value,
  } satisfies SavedPlayback);
}

watch(position, () => {
  if (Date.now() - lastSave > 5000) savePlaybackState();
});

function setupMediaSession() {
  if (!("mediaSession" in navigator)) return;
  const handlers: [MediaSessionAction, MediaSessionActionHandler][] = [
    ["play", () => void togglePlay()],
    ["pause", () => audio.pause()],
    ["previoustrack", () => previous()],
    ["nexttrack", () => next()],
    ["seekto", details => seek(details.seekTime ?? 0)],
  ];
  for (const [action, handler] of handlers) {
    try {
      navigator.mediaSession.setActionHandler(action, mediaControls.value ? handler : null);
    } catch {
      /* unsupported action on this platform */
    }
  }
}

// The toggle takes effect at once: controls and metadata go away (or come back with the current song).
watch(mediaControls, enabled => {
  setupMediaSession();
  if (enabled && currentSong.value) updateMediaSession(currentSong.value);
  else if ("mediaSession" in navigator) navigator.mediaSession.metadata = null;
});

let initialized = false;

export function initPlayer() {
  if (initialized) return;
  initialized = true;
  audio.loop = repeatMode.value === "one";
  setupMediaSession();

  if (!persistentQueue.value) return;
  const saved = readJson<SavedPlayback | null>(STATE_KEY, null);
  if (!saved || !Array.isArray(saved.queue) || saved.queue.length === 0) return;

  queue.value = saved.queue;
  currentIndex.value = Math.min(Math.max(saved.index, 0), saved.queue.length - 1);
  queueTitle.value = saved.title ?? "";
  position.value = saved.position ?? 0;
  const song = currentSong.value;
  if (song) {
    duration.value = song.duration ?? 0;
    updateMediaSession(song);
    void artworkHue(song.thumbnail).then(hue => {
      currentHue.value = hue;
      themeArtworkHue.value = hue;
    });
  }
}
