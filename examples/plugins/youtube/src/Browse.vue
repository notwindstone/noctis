<script setup lang="ts">
import { computed, ref, shallowRef, watch } from "vue";

import { Noctis } from "../../youtube-music/src/host";
import {
  type Card,
  type CatalogPage,
  type ChannelTab,
  type Collection,
  type CollectionHeader,
  type FeedTarget,
  type SearchFilter,
  channelTabs,
  fetchFeed,
  itemFromLink,
  searchFilters,
} from "./catalog";
import type { YouTubeClient } from "./client";
import PageEnd from "./PageEnd.vue";
import { usePages } from "./paging";
import { openCard, openCollection, openVideo } from "./routes";
import VideoGrid from "./VideoGrid.vue";

const props = defineProps<{ client: YouTubeClient; collection?: Collection }>();
const { C } = Noctis;
const { navigation } = Noctis.libs;
const { session, region, signedIn } = props.client;
const tabs = [
  { id: "home", title: "Home" },
  { id: "subscriptions", title: "Subscriptions" },
  { id: "playlists", title: "Playlists" },
  { id: "history", title: "History" },
] as const;

const text = ref("");
const collection = props.collection;
const target = ref<FeedTarget>("home");
if (collection?.kind === "playlist") target.value = { playlistId: collection.id };
if (collection?.kind === "channel") target.value = { channelId: collection.id };
const searchTarget = computed(() =>
  typeof target.value === "object" && "query" in target.value ? target.value : undefined,
);
const inSubscriptions = computed(
  () => target.value === "subscriptions" || target.value === "subscribed-channels",
);
const needsAccount = computed(() => {
  const feed = target.value;
  if (signedIn.value) return false;
  if (typeof feed === "string") return feed !== "home";
  return "playlistId" in feed && ["WL", "VLWL", "LL", "VLLL"].includes(feed.playlistId);
});
const header = shallowRef<CollectionHeader>();
const selectedChannelTab = computed(() =>
  typeof target.value === "object" && "channelId" in target.value
    ? (target.value.tab ?? header.value?.activeTab)
    : undefined,
);
const availableTabs = computed(() =>
  channelTabs.filter(tab => header.value?.channelTabs?.includes(tab.id)),
);
const pager = usePages<Card, CatalogPage>(card => `${card.kind}:${card.id}`);
const { items, first, next, loading, failed, emptyPages, more } = pager;

function showAccounts() {
  void navigation.navigate({ name: "settings-page", page: "accounts" });
}

function load() {
  void pager.begin(async () =>
    needsAccount.value ? { items: [] } : fetchFeed(props.client, target.value),
  );
}

function search() {
  const query = text.value.trim();
  if (!query) return;
  const item = itemFromLink(query);
  if (item) openCard(item);
  else target.value = { query, filter: searchTarget.value?.filter ?? "video" };
}

function selectSearchFilter(filter: SearchFilter) {
  const current = searchTarget.value;
  if (current && current.filter !== filter) target.value = { ...current, filter };
}

function selectTab(id: (typeof tabs)[number]["id"]) {
  text.value = "";
  if (target.value !== id) target.value = id;
}

function selectChannelTab(tab: ChannelTab) {
  if (collection?.kind === "channel" && header.value?.activeTab !== tab) {
    target.value = { channelId: collection.id, tab };
  }
}

function after(id: string) {
  const index = items.value.findIndex(item => item.kind === "video" && item.id === id);
  if (index === -1) return;
  return items.value.slice(index + 1).find(item => item.kind === "video");
}

function open(card: Card) {
  if (card.kind !== "video" || collection?.kind !== "playlist") {
    openCard(card);
    return;
  }
  const key = props.client.account.sessionKey;
  openVideo(card, async id => {
    if (key !== props.client.account.sessionKey) return;
    let following = after(id);
    while (!following && next.value && !failed.value && emptyPages.value < 3) {
      await more();
      if (key !== props.client.account.sessionKey) return;
      following = after(id);
    }
    return following;
  });
}

watch(first, page => {
  if (page?.header) header.value = page.header;
});
watch(
  [session, region],
  () => {
    header.value = undefined;
  },
  { flush: "sync" },
);
watch([session, region, target], load, { immediate: true });
</script>

<template>
  <div :class="{ screen: collection }">
    <C.TopAppBar v-if="collection" :title="header?.title || collection.title" back />
    <div class="youtube-browse">
      <template v-if="collection">
        <div v-if="header" class="youtube-collection">
          <C.Thumb
            v-if="header.thumbnail || collection.thumbnail"
            :src="header.thumbnail || collection.thumbnail"
            :size="112"
            :shape="collection.kind === 'channel' ? 'circle' : 'rounded'"
          />
          <div class="youtube-collection-text">
            <h2 class="type-headline-medium">{{ header.title || collection.title }}</h2>
            <p v-if="header.details" class="muted">{{ header.details }}</p>
            <button
              v-if="header.channel"
              class="youtube-channel-link"
              type="button"
              @click="openCollection({ ...header.channel, kind: 'channel' })"
            >
              {{ header.channel.title }}
            </button>
          </div>
        </div>
        <details
          v-if="header?.description"
          class="youtube-description youtube-collection-description"
        >
          <summary>Description</summary>
          <p>{{ header.description }}</p>
        </details>
        <div
          v-if="availableTabs.length > 1"
          class="youtube-tabs"
          role="group"
          aria-label="Channel sections"
        >
          <button
            v-for="tab in availableTabs"
            :key="tab.id"
            class="chip"
            type="button"
            :aria-pressed="selectedChannelTab === tab.id"
            @click="selectChannelTab(tab.id)"
          >
            {{ tab.title }}
          </button>
        </div>
      </template>

      <template v-else>
        <form class="search-field youtube-search" role="search" @submit.prevent="search">
          <input
            v-model="text"
            type="search"
            aria-label="Search YouTube"
            placeholder="Search or paste a YouTube link"
          />
          <button class="icon-button" type="submit" aria-label="Submit YouTube search">
            <C.MIcon name="search" />
          </button>
        </form>
        <div class="youtube-tabs" role="group" aria-label="YouTube feeds">
          <button
            v-for="tab in tabs"
            :key="tab.id"
            class="chip"
            type="button"
            :aria-pressed="tab.id === 'subscriptions' ? inSubscriptions : target === tab.id"
            @click="selectTab(tab.id)"
          >
            {{ tab.title }}
          </button>
          <button
            class="icon-button youtube-account"
            type="button"
            :aria-label="signedIn ? 'Manage YouTube account' : 'Sign in to YouTube'"
            @click="showAccounts"
          >
            <C.Thumb
              v-if="client.account.info?.photo"
              :src="client.account.info.photo"
              :size="32"
              shape="circle"
              icon="account"
            />
            <C.MIcon v-else name="account" />
          </button>
        </div>
        <div v-if="searchTarget" class="youtube-tabs" role="group" aria-label="Search result type">
          <button
            v-for="filter in searchFilters"
            :key="filter.id"
            class="chip"
            type="button"
            :aria-pressed="searchTarget.filter === filter.id"
            @click="selectSearchFilter(filter.id)"
          >
            {{ filter.title }}
          </button>
        </div>
        <div
          v-if="inSubscriptions && signedIn"
          class="youtube-tabs"
          role="group"
          aria-label="Subscriptions"
        >
          <button
            class="chip"
            type="button"
            :aria-pressed="target === 'subscriptions'"
            @click="target = 'subscriptions'"
          >
            Videos
          </button>
          <button
            class="chip"
            type="button"
            :aria-pressed="target === 'subscribed-channels'"
            @click="target = 'subscribed-channels'"
          >
            Channels
          </button>
        </div>
        <div v-if="target === 'playlists' && signedIn" class="youtube-tabs">
          <button
            class="tonal-button"
            type="button"
            @click="openCollection({ id: 'WL', title: 'Watch later', kind: 'playlist' })"
          >
            <C.MIcon name="schedule" :size="20" />Watch later
          </button>
          <button
            class="tonal-button"
            type="button"
            @click="openCollection({ id: 'LL', title: 'Liked videos', kind: 'playlist' })"
          >
            Liked videos
          </button>
        </div>
      </template>

      <C.StateView
        v-if="needsAccount"
        icon="account"
        title="Sign in to YouTube"
        action="Open Accounts"
        @action="showAccounts"
      />
      <C.StateView v-else-if="loading && !first" class="youtube-loading" kind="loading" />
      <C.StateView
        v-else-if="failed && !first"
        kind="error"
        title="Couldn’t load this YouTube page"
        action="Try again"
        @action="load"
      />
      <template v-else-if="first">
        <VideoGrid v-if="items.length > 0" :cards="items" @open="open" />
        <C.StateView
          v-else-if="!next"
          icon="play"
          title="Nothing here yet"
          :message="
            target === 'home' && !signedIn
              ? 'Search for a video or sign in for your personal feed.'
              : ''
          "
        />
        <PageEnd
          v-if="next"
          :loading="loading"
          :failed="failed"
          :empty-pages="emptyPages"
          @more="more"
        />
      </template>
    </div>
  </div>
</template>
