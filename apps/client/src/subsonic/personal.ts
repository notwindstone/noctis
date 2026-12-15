import { computed, ref, shallowRef, watch } from "vue";

import type { Item, Song } from "../models";
import { pauseHistory } from "../preferences";
import { ServerError, serverKind, serverRequest, serverUrl, serverStatus } from "../server";
import { notify } from "../snackbar";
import { credentials, type SubsonicPayload } from "./client";

type Preference = "save" | "album" | "follow" | "dislike" | "block" | "source";
export type Shelf = "saved" | "albums" | "following" | "history" | "disliked" | "blocked";
interface Entry {
  kind: Preference;
  id: string;
  recording?: string;
  choice?: string;
}
type Library = Record<Shelf, SubsonicPayload[]> & {
  entries: Entry[];
  likedIds: string[];
  stats: { plays: number; seconds: number; completed: number; skipped: number };
};
export const personal = shallowRef<Library | null>(null);
export const preferenceVersion = ref(0);
export const unsupported = ref(false);
export const libraryError = ref(false);
export const personalAccount = computed(
  () => serverKind.value === "noctis" && Boolean(credentials.value?.username),
);
let revision = 0;

export async function refreshPersonal() {
  const request = ++revision;
  if (!personalAccount.value || unsupported.value) return;
  try {
    const result = await serverRequest<Library>("/api/noctis/v1/library");
    if (revision === request) {
      personal.value = result;
      libraryError.value = false;
    }
  } catch (error) {
    if (revision !== request) return;
    if (error instanceof ServerError && error.status === 404) {
      unsupported.value = true;
      return;
    }
    libraryError.value = true;
  }
}

export function initPersonal() {
  watch(
    [credentials, serverUrl, serverKind],
    () => {
      unsupported.value = false;
      personal.value = null;
      libraryError.value = false;
      listening = null;
      revision++;
      void refreshPersonal();
    },
    { immediate: true, flush: "sync" },
  );
  watch(
    pauseHistory,
    paused => {
      if (paused) listening = null;
    },
    { flush: "sync" },
  );
  watch(serverStatus, status => {
    if (status === "connected") void refreshPersonal();
  });
  window.addEventListener("focus", () => {
    if (personalAccount.value) void refreshPersonal();
  });
}

export function canPersonal(item: { source?: string }) {
  return item.source === "noctis-server" && Boolean(personal.value);
}

export function contains(kind: Preference, item: { id: string; recordingId?: string }) {
  return Boolean(
    personal.value?.entries.some(
      entry =>
        entry.kind === kind &&
        (entry.id === item.id ||
          ((kind === "dislike" || kind === "save") &&
            item.recordingId &&
            entry.recording === item.recordingId)),
    ),
  );
}

export function savedEdition(item: Song) {
  return personal.value?.entries.find(
    entry => entry.kind === "save" && item.recordingId && entry.recording === item.recordingId,
  )?.id;
}

export function sourceChoice(id: string) {
  return (
    personal.value?.entries.find(entry => entry.kind === "source" && entry.id === id)?.choice ??
    null
  );
}

export async function changePreference(
  kind: Preference,
  id: string,
  enabled: boolean,
  choice?: string,
) {
  const account = credentials.value;
  const url = serverUrl.value;
  if (!personal.value) return;
  if (kind === "source") {
    const entries = personal.value.entries.filter(
      entry => entry.kind !== "source" || entry.id !== id,
    );
    if (enabled) entries.push({ kind, id, choice });
    personal.value = { ...personal.value, entries };
  }
  try {
    await serverRequest("/api/noctis/v1/library", {
      method: "POST",
      body: { kind, id, enabled, choice },
    });
    if (account !== credentials.value || url !== serverUrl.value) return;
    await refreshPersonal();
    if (kind !== "source") preferenceVersion.value++;
  } catch {
    void refreshPersonal();
    notify("Couldn't update your server library");
  }
}

export function togglePreference(
  kind: Preference,
  item: Pick<Item, "id"> & { recordingId?: string },
) {
  return changePreference(kind, item.id, !contains(kind, item));
}

let listening: { songId: string; eventId: string; baseline: number } | null = null;
export function beginListening(song: Song, baseline: number) {
  if (listening || song.source !== "noctis-server" || !personalAccount.value || pauseHistory.value)
    return;
  listening = {
    songId: song.id,
    baseline,
    eventId: crypto.randomUUID?.() ?? [...crypto.getRandomValues(new Uint32Array(4))].join("-"),
  };
}

export function reportListening(
  outcome: "progress" | "skip" | "stop" | "end",
  heard: number,
  duration: number,
) {
  const event = listening;
  const elapsed = heard - (event?.baseline ?? 0);
  if (outcome !== "progress" || pauseHistory.value) listening = null;
  if (!event || !personalAccount.value || pauseHistory.value || elapsed <= 0) return;
  void serverRequest("/api/noctis/v1/listening", {
    method: "POST",
    body: {
      eventId: event.eventId,
      songId: event.songId,
      outcome,
      heard: elapsed,
      duration: Number.isFinite(duration) ? duration : 0,
    },
  }).catch(() => {});
}

export const shelves = [
  {
    id: "saved",
    title: "Saved recordings",
    icon: "favorite",
    empty: "Choose Save recording from a song’s menu.",
  },
  {
    id: "albums",
    title: "Saved albums",
    icon: "album",
    empty: "Open an album and tap Save album.",
  },
  {
    id: "following",
    title: "Following",
    icon: "artist",
    empty: "Follow artists from their artist pages.",
  },
  {
    id: "history",
    title: "Server history",
    icon: "history",
    empty: "Songs you listen to on this server will appear here.",
  },
  {
    id: "disliked",
    title: "Hidden songs",
    icon: "block",
    empty: "Songs you hide from recommendations will appear here.",
  },
  {
    id: "blocked",
    title: "Hidden artists",
    icon: "block",
    empty: "Artists you hide from recommendations will appear here.",
  },
] as const;
