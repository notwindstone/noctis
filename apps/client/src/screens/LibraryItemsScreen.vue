<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";

import { describeError } from "../composables";
import { useItemDelegation } from "../itemActions";
import { listenedArtists } from "../library";
import type { Item } from "../models";
import type { Route } from "../navigation";
import { newPlaylistDialog, ownPlaylists, playlistsVersion } from "../playlists";
import { C } from "../plugins/components";
import { getLibraryArtists, getLibraryPlaylists } from "../services/api";
import { activeService, servicesReady } from "../services/registry";
import { hasLibrary, onSessionChange, serviceName } from "../services/session";
import { personal, shelves, refreshPersonal, libraryError } from "../subsonic/personal";
import { toArtist, toAlbum, toSong } from "../subsonic/service";

const props = defineProps<{ route: Route; screenKey: number; isRoot: boolean }>();

const shelf = computed(() => (props.route.name === "personal-library" ? props.route.shelf : null));
const info = computed(() => shelves.find(row => row.id === shelf.value));
const isArtists = computed(
  () =>
    props.route.name === "library-artists" ||
    shelf.value === "following" ||
    shelf.value === "blocked",
);
const title = computed(
  () => info.value?.title ?? (isArtists.value ? "Your artists" : "Your playlists"),
);

const remote = ref<Item[]>([]);
const items = computed<Item[]>(() => {
  const key = shelf.value;
  if (!key) return remote.value;
  const values = personal.value?.[key] ?? [];
  if (key === "albums") return values.map(row => toAlbum(row));
  if (isArtists.value) return values.map(row => toArtist(row));
  return values.map(row => toSong(row));
});
const loading = ref(false);
const error = ref<string | null>(null);

const actions = useItemDelegation(() => ({ items: items.value, play: "list", title: title.value }));

async function load() {
  await servicesReady();
  loading.value = true;
  error.value = null;
  try {
    if (shelf.value) {
      await refreshPersonal();
      if (libraryError.value) error.value = "Couldn’t refresh your server library";
      return;
    }
    if (isArtists.value) {
      remote.value = hasLibrary.value ? await getLibraryArtists() : [];
      if (items.value.length === 0) remote.value = listenedArtists.value;
    } else {
      // Yours first: made on this device, or on the server when another service's library is shown.
      const own = await ownPlaylists(activeService.value?.id === "noctis-server");
      remote.value = [...own, ...(hasLibrary.value ? await getLibraryPlaylists() : [])];
    }
  } catch (error_) {
    error.value = describeError(error_);
  } finally {
    loading.value = false;
  }
}

onMounted(load);
onSessionChange(load);
watch(playlistsVersion, load);
</script>

<template>
  <div class="screen">
    <C.TopAppBar :title="title" back :reveal-at="48">
      <template v-if="!isArtists && !shelf" #actions>
        <button
          class="icon-button"
          type="button"
          aria-label="New playlist"
          @click="newPlaylistDialog()"
        >
          <C.MIcon name="add" />
        </button>
      </template>
    </C.TopAppBar>
    <h1 class="screen-headline type-headline-medium">{{ title }}</h1>
    <C.StateView v-if="loading && items.length === 0" kind="loading" />
    <C.StateView
      v-else-if="error"
      kind="error"
      :message="error"
      action="Try again"
      @action="load"
    />
    <C.StateView
      v-else-if="info && items.length === 0"
      :icon="info.icon"
      :title="info.title"
      :message="info.empty"
    />
    <div
      v-else-if="shelf && items[0]?.type === 'song'"
      class="section-list"
      @click="actions.onClick"
      @contextmenu="actions.onContextmenu"
    >
      <C.ItemRow v-for="(item, index) in items" :key="item.id" :item="item" :index="index" />
    </div>
    <div
      v-else-if="items.length > 0"
      class="item-grid"
      :class="{ 'is-artists': isArtists }"
      @click="actions.onClick"
      @contextmenu="actions.onContextmenu"
    >
      <C.ItemCard
        v-for="(item, index) in items"
        :key="`${item.type}:${item.source}:${item.id}`"
        :item="item"
        :index="index"
        :width="isArtists ? 120 : 156"
      />
    </div>
    <C.StateView
      v-else
      :icon="isArtists ? 'artist' : 'playlist'"
      :title="isArtists ? 'No artists yet' : 'No playlists yet'"
      :message="
        isArtists
          ? hasLibrary
            ? ''
            : `Sign in to ${serviceName} to see your library.`
          : 'Make one with the + button, or add songs to a playlist from their menu.'
      "
    />
  </div>
</template>
