<script setup lang="ts">
import { computed, onMounted, ref } from "vue";

import { describeError } from "../composables";
import { relativeTime } from "../format";
import type { IconName } from "../icons";
import { clearHistory, history, likedSongs } from "../library";
import { loadLocalLibrary, localTracks } from "../local/library";
import { toSong } from "../local/service";
import { artistNames, type Song } from "../models";
import { navigate, type CollectionId, type Route } from "../navigation";
import {
  batch,
  batchFraction,
  batchPosition,
  cached,
  clearCache,
  downloads,
  formatBytes,
  usage,
} from "../offline";
import { C } from "../plugins/components";
import { serverRequest, serverUrl } from "../server";
import { getLikedSongs, loadMoreLikedSongs } from "../services/api";
import { activeService, servicesReady } from "../services/registry";
import { onSessionChange, serviceName, syncsLikes } from "../services/session";
import { notify } from "../snackbar";
import { credentials } from "../subsonic/client";
import { personal, refreshPersonal, preferenceVersion } from "../subsonic/personal";
import { confirm } from "../ui";

const props = defineProps<{ route: Route; screenKey: number; isRoot: boolean }>();
const id = computed<CollectionId>(() =>
  props.route.name === "collection" ? props.route.id : "liked",
);

const META: Record<CollectionId, { title: string; icon: IconName; empty: string }> = {
  liked: { title: "Liked songs", icon: "favorite", empty: "Songs you like will show up here." },
  downloads: {
    title: "Downloads",
    icon: "downloaded",
    empty: "Download songs to listen without a connection.",
  },
  cached: {
    title: "Cached",
    icon: "cached",
    empty: "Songs you play are cached here automatically.",
  },
  history: {
    title: "Recently played",
    icon: "history",
    empty: "Songs you play will show up here.",
  },
  local: {
    title: "Local music",
    icon: "device-music",
    empty: "Add music in Settings → Local music.",
  },
};

const meta = computed(() => META[id.value]);

/* Use the service's liked songs when available. Use local likes otherwise. */
const remoteLiked = ref<Song[] | null>(null);
const remoteHasMore = ref(false);
const loading = ref(false);
const error = ref<string | null>(null);

const importing = ref(false);
let requestVersion = 0;

function importLikes() {
  const service = activeService.value?.id;
  const account = credentials.value;
  const url = serverUrl.value;
  const ids = [...new Set(remoteLiked.value?.map(song => song.id))];
  if (!service || !account || ids.length === 0) return;
  confirm({
    title: "Save matching recordings?",
    message: `Send ${ids.length} loaded track IDs from ${serviceName.value} to ${url}. Only exact catalog matches will be saved. Existing editions stay selected.`,
    confirmLabel: "Import",
    onConfirm: async () => {
      importing.value = true;
      let added = 0;
      try {
        for (let i = 0; i < ids.length; i += 500) {
          if (account !== credentials.value || url !== serverUrl.value) return;
          const result = await serverRequest<{ added: number }>("/api/noctis/v1/library/import", {
            method: "POST",
            body: { service, ids: ids.slice(i, i + 500) },
          });
          added += result.added;
        }
        notify(`Saved ${added} new recordings`);
      } catch {
        notify(`Import stopped after ${added} new recordings`);
      } finally {
        importing.value = false;
        if (added && account === credentials.value && url === serverUrl.value) {
          await refreshPersonal();
          preferenceVersion.value++;
        }
      }
    },
  });
}

async function loadRemote() {
  const version = ++requestVersion;
  remoteLiked.value = null;
  remoteHasMore.value = false;
  loading.value = false;
  await servicesReady();
  if (version !== requestVersion) return;
  if (id.value !== "liked" || !syncsLikes.value) {
    remoteLiked.value = null;
    return;
  }
  loading.value = true;
  error.value = null;
  try {
    const page = await getLikedSongs();
    if (version !== requestVersion) return;
    remoteLiked.value = page?.songs ?? null;
    if (!page) return;
    remoteHasMore.value = page.hasMore;
  } catch (error_) {
    if (version === requestVersion) error.value = describeError(error_);
  } finally {
    if (version === requestVersion) loading.value = false;
  }
}

async function loadMore() {
  const version = requestVersion;
  if (!remoteHasMore.value || loading.value) return;
  loading.value = true;
  try {
    const page = await loadMoreLikedSongs();
    if (version !== requestVersion) return;
    remoteLiked.value = [...(remoteLiked.value ?? []), ...page.songs];
    remoteHasMore.value = page.hasMore;
  } catch {
    if (version === requestVersion) remoteHasMore.value = false;
  } finally {
    if (version === requestVersion) loading.value = false;
  }
}

onMounted(() => {
  void loadRemote();
  void loadLocalLibrary();
});
onSessionChange(loadRemote);

const songs = computed<Song[]>(() => {
  switch (id.value) {
    case "liked": {
      if (personal.value && activeService.value?.id === "noctis-server")
        return remoteLiked.value?.filter(song => personal.value?.likedIds.includes(song.id)) ?? [];
      if (!remoteLiked.value) return likedSongs.value;
      // Show local likes that haven't reached the service yet first.
      const remoteIds = new Set(remoteLiked.value.map(song => song.id));
      return [...likedSongs.value.filter(song => !remoteIds.has(song.id)), ...remoteLiked.value];
    }
    case "downloads": {
      return downloads.value.map(entry => entry.song);
    }
    case "cached": {
      return cached.value.map(entry => entry.song);
    }
    case "history": {
      return history.value.map(entry => entry.song);
    }
    case "local": {
      return [...localTracks.value]
        .sort(
          (a, b) =>
            a.artist.localeCompare(b.artist) ||
            a.album.localeCompare(b.album) ||
            (a.disc ?? 1) - (b.disc ?? 1) ||
            (a.track ?? 999) - (b.track ?? 999) ||
            a.title.localeCompare(b.title),
        )
        .map(track => toSong(track));
    }
  }
  return [];
});

const subtitle = computed(() => {
  switch (id.value) {
    case "liked": {
      return syncsLikes.value ? `Synced with ${serviceName.value}` : "On this device";
    }
    case "downloads": {
      return `${formatBytes(usage.value.download)} on this device`;
    }
    case "cached": {
      return `${formatBytes(usage.value.cache)} • cleared automatically when full`;
    }
    case "history":
    case "local": {
      return "On this device";
    }
  }
  return "";
});

/** The first song with artwork; without any, the collection's own icon tile (not a stand-in album). */
const artwork = computed(() => songs.value.find(song => song.thumbnail)?.thumbnail);

const playedAt = computed(
  () => new Map(history.value.map(entry => [entry.song.id, entry.playedAt])),
);

const rowSubtitle = computed(() =>
  id.value === "history"
    ? (song: Song) => {
        const time = playedAt.value.get(song.id);
        return [artistNames(song.artists), time ? relativeTime(time) : ""]
          .filter(Boolean)
          .join(" • ");
      }
    : undefined,
);

function clearAll() {
  if (id.value === "history") {
    confirm({
      title: "Clear listening history?",
      message:
        "This removes your on-device history. History kept by streaming services is not affected.",
      confirmLabel: "Clear",
      destructive: true,
      onConfirm: clearHistory,
    });
  } else if (id.value === "cached") {
    confirm({
      title: "Clear cache?",
      message: "Cached songs will be streamed again next time you play them.",
      confirmLabel: "Clear",
      destructive: true,
      onConfirm: clearCache,
    });
  }
}
</script>

<template>
  <C.CollectionView
    :title="meta.title"
    :subtitle="subtitle"
    :thumbnail="artwork"
    :icon="artwork ? undefined : meta.icon"
    :badge="meta.icon"
    :songs="songs"
    :loading="loading"
    :error="error"
    :has-more="remoteHasMore"
    :empty-message="
      id === 'downloads' && batch.active
        ? 'Songs show up here as they finish downloading.'
        : meta.empty
    "
    :row-subtitle="rowSubtitle"
    @retry="loadRemote"
    @load-more="loadMore"
  >
    <template #actions>
      <!-- What's still downloading is a page of its own; this is the way there. -->
      <button
        v-if="id === 'downloads'"
        class="icon-button"
        type="button"
        :aria-label="batch.active ? `Downloading: ${batchPosition}` : 'Download queue'"
        :title="batch.active ? batchPosition : 'Download queue'"
        @click="navigate({ name: 'downloads-queue' })"
      >
        <C.MIcon name="downloading" :filled="batch.active" />
      </button>
      <button
        v-if="id === 'local'"
        class="icon-button"
        type="button"
        aria-label="Local music settings"
        @click="navigate({ name: 'settings-page', page: 'local-music' })"
      >
        <C.MIcon name="settings" />
      </button>
      <button
        v-if="(id === 'history' || id === 'cached') && songs.length > 0"
        class="icon-button"
        type="button"
        :aria-label="id === 'history' ? 'Clear history' : 'Clear cache'"
        @click="clearAll"
      >
        <C.MIcon name="delete" />
      </button>
    </template>
    <template #extra-actions>
      <button
        v-if="
          id === 'liked' && personal && activeService?.id !== 'noctis-server' && remoteLiked?.length
        "
        class="link-button"
        type="button"
        :disabled="importing || loading"
        @click="importLikes"
      >
        {{ importing ? "Importing…" : "Import to server" }}
      </button>
      <span v-else />
    </template>
    <!-- What's on its way, so an empty page mid-download doesn't look like nothing happened. -->
    <template v-if="id === 'downloads' && batch.active" #before-songs>
      <button class="downloads-banner" type="button" @click="navigate({ name: 'downloads-queue' })">
        <svg
          class="progress-ring large"
          viewBox="0 0 20 20"
          :style="{ '--p': batchFraction }"
          aria-hidden="true"
        >
          <circle class="progress-ring-track" cx="10" cy="10" r="8" />
          <circle class="progress-ring-arc" cx="10" cy="10" r="8" />
        </svg>
        <span class="downloads-banner-text">
          <span class="type-title-small">Downloading</span>
          <span class="type-body-medium muted">{{ batchPosition }}</span>
        </span>
        <C.MIcon name="chevron-right" />
      </button>
    </template>
  </C.CollectionView>
</template>
