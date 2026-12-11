import { listen } from "@tauri-apps/api/event";

import type { PluginScope, Song } from "./host";

const ID = "discord-rpc";
const APPLICATION_ID = /^\d{17,20}$/;
const TRACK_SWITCH_GRACE_MS = 1200;
const statusText = {
  sharing: "Sharing listening activity",
  unavailable: "Waiting for Discord to connect",
  rejected: "Discord rejected the activity. Check your application ID.",
  "rate-limited": "Waiting to send the latest track to Discord",
};

interface TrackActivity {
  details: string;
  state?: string;
  timestamps?: { start: number; end: number };
  artworkUrl?: string;
  artworkText?: string;
  trackUrl?: string;
}

function activityText(value: string): string {
  const text = value
    .trim()
    .slice(0, 128)
    .replace(/[\uD800-\uDFFF]/gu, "");
  // Discord requires two characters, even for a one-character title.
  return text.length === 1 ? `${text}\u200B` : text;
}

function trackActivity(
  song: Song,
  position: number,
  duration: number,
  rate: number,
): TrackActivity {
  const details = activityText(song.title) || "Unknown track";
  const state = activityText(song.artists.map(({ name }) => name).join(" • ")) || undefined;
  if (
    !Number.isFinite(duration) ||
    !Number.isFinite(position) ||
    position < 0 ||
    position >= duration ||
    rate <= 0
  )
    return { details, state };
  const start = Math.round(Date.now() / 1000 - position / rate);
  const end = start + Math.max(1, Math.round(duration / rate));
  return { details, state, timestamps: { start, end } };
}

export default function discordRpc({ Plugin, Noctis }: PluginScope): Promise<void> {
  const { player, snackbar, thumbnails, ui } = Noctis.libs;
  const audio = player.audioElement;
  const { ref, watch } = Noctis.packages.vue;
  const { invoke } = Noctis.packages.tauri.core;
  const storedId = Plugin.storage.get("applicationId");
  const applicationId = ref(
    typeof storedId === "string" && APPLICATION_ID.test(storedId) ? storedId : "",
  );
  const status = ref("");
  const bridgeError = ref("");
  const publishedId = ref("");
  let publishedSong: Song | undefined;
  let pendingClear: number | undefined;
  let stopWatching: (() => void) | undefined;
  let stopListening: (() => void) | undefined;

  const send = async (
    presence: { applicationId: string; track: TrackActivity | null } | null,
  ): Promise<void> => {
    try {
      await invoke("set_discord_presence", { presence });
      bridgeError.value = "";
    } catch (error) {
      const message = String(error).includes("Command set_discord_presence not found")
        ? "Update Noctis Desktop to a build with Discord RPC support."
        : "Could not reach the Discord RPC bridge.";
      if (bridgeError.value !== message) Plugin.warn(message, error);
      bridgeError.value = message;
    }
  };

  const cancelClear = (): void => {
    window.clearTimeout(pendingClear);
    pendingClear = undefined;
  };

  const clear = (id?: string): Promise<void> => {
    cancelClear();
    publishedId.value = "";
    publishedSong = undefined;
    return send(id ? { applicationId: id, track: null } : null);
  };

  const onPageHide = (): void => void clear();

  const publish = (): void => {
    const song = player.currentSong.value;
    const id = applicationId.value;
    if (!id) {
      void clear();
      return;
    }
    const playing = song && player.isPlaying.value && !audio.paused && !audio.ended;
    if (
      !playing ||
      player.isLoading.value ||
      audio.seeking ||
      audio.readyState < audio.HAVE_CURRENT_DATA
    ) {
      const advancing = audio.ended && player.hasNext.value;
      const changingSongs =
        player.isLoading.value &&
        publishedSong &&
        song &&
        (song.id !== publishedSong.id || song.source !== publishedSong.source);
      if (song && publishedId.value === id && (advancing || changingSongs)) {
        // A brief pause can precede both automatic advance and loading the new source.
        pendingClear ??= window.setTimeout(() => void clear(id), TRACK_SWITCH_GRACE_MS);
      } else if (!playing) {
        void clear(id);
      }
      return;
    }
    cancelClear();
    if (publishedId.value !== id) status.value = "Connecting to Discord…";
    publishedId.value = id;
    publishedSong = song;
    void send({
      applicationId: id,
      track: {
        ...trackActivity(song, audio.currentTime, player.duration.value, audio.playbackRate),
        artworkUrl: thumbnails.thumbnailAt(song.thumbnail, 512),
        artworkText: activityText(song.album?.name ?? "") || undefined,
        trackUrl: Noctis.api.shareLink(song) || undefined,
      },
    });
  };

  const editApplicationId = (): void => {
    ui.showTextDialog({
      title: "Discord application ID",
      description:
        "Copy the application ID from General Information in the Discord Developer Portal. Leave this blank to stop sharing.",
      initial: applicationId.value,
      placeholder: "Application ID",
      onConfirm(value) {
        const id = value.trim();
        if (id && !APPLICATION_ID.test(id)) {
          snackbar.notify("Enter the numeric Discord application ID.");
          return;
        }
        applicationId.value = id;
        if (id) Plugin.storage.set("applicationId", id);
        else Plugin.storage.remove("applicationId");
      },
    });
  };

  async function attach(): Promise<void> {
    try {
      stopListening = await listen<{ applicationId: string; status: keyof typeof statusText }>(
        "discord-rpc-status",
        ({ payload }) => {
          if (payload.applicationId === publishedId.value)
            status.value = statusText[payload.status];
        },
        { target: "main" },
      );
    } catch (error) {
      Plugin.warn("Could not listen for Discord RPC status:", error);
    }
    Plugin.defineSection({ id: ID, icon: "music", title: "Discord Rich Presence" }, [
      Noctis.group("main", [
        {
          id: "application-id",
          title: "Discord application ID",
          chevron: true,
          get value(): string {
            return applicationId.value || "Set up";
          },
          onClick: editApplicationId,
        },
        {
          id: "status",
          title: "Status",
          get description(): string {
            if (bridgeError.value) return bridgeError.value;
            if (!applicationId.value)
              return "Add an application ID to share your listening activity.";
            return publishedId.value ? status.value : "Waiting for playback";
          },
        },
      ]),
    ]);
    stopWatching = watch(
      [applicationId, player.currentSong, player.isPlaying, player.isLoading, player.duration],
      publish,
      { immediate: true },
    );
    audio.addEventListener("seeked", publish);
    audio.addEventListener("ratechange", publish);
    window.addEventListener("pagehide", onPageHide);
  }

  async function detach(): Promise<void> {
    stopWatching?.();
    stopListening?.();
    audio.removeEventListener("seeked", publish);
    audio.removeEventListener("ratechange", publish);
    window.removeEventListener("pagehide", onPageHide);
    Plugin.removeSection(ID);
    await clear();
  }

  Plugin.subscribe("lifecycle::disable", detach);
  Plugin.subscribe("lifecycle::dirty-enable", attach);
  return attach();
}
