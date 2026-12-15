<script setup lang="ts">
import { createColdStartToken } from "bgutils-js/webpo";
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import type { Innertube, YT } from "youtubei.js";

import { Noctis } from "../../youtube-music/src/host";
import { type Card, type Video, toAuthor } from "./catalog";
import type { YouTubeClient } from "./client";
import Comments from "./Comments.vue";
import PageEnd from "./PageEnd.vue";
import { usePages } from "./paging";
import { playVideo, videoSources } from "./playback";
import { type WatchRoute, openCard, openCollection } from "./routes";
import VideoGrid from "./VideoGrid.vue";
import { type Rating, type WatchPage, fetchWatchPage } from "./watchData";

const props = defineProps<{ route: WatchRoute; screenKey: number; client: YouTubeClient }>();
const { C } = Noctis;
const { navigation, player, snackbar, ui } = Noctis.libs;
const { autoplay, toggleAutoplay, session, region, signedIn } = props.client;
const item = shallowRef(props.route.video);
const opened = computed(() => navigation.currentEntry.value.key === props.screenKey);
const media = ref<HTMLVideoElement | null>(null);
const loading = ref(true);
const error = ref("");
const quality = shallowRef<number>();
const info = shallowRef<YT.VideoInfo>();
const sources = shallowRef<ReturnType<typeof videoSources>>();
const panel = ref<"related" | "comments">("related");
const rating = ref<Rating>(null);
const ratingBusy = ref(false);
const author = computed(() => {
  const basic = info.value?.basic_info;
  return (
    toAuthor(basic?.channel_id ?? basic?.channel?.id, basic?.author ?? basic?.channel?.name) ??
    item.value.channel
  );
});
const related = usePages<Video, WatchPage>(video => video.id);
const relatedCards = computed<Card[]>(() =>
  related.items.value.map(video => ({ ...video, kind: "video" })),
);

let controller: AbortController | undefined;
let timeout: ReturnType<typeof setTimeout> | undefined;
let yt: Innertube | undefined;
let resumeAt = 0;
let resumePlaying = true;
let recorded = false;
let advance: AbortController | undefined;
let relatedRequest: Promise<void> | undefined;
let ratingRevision = 0;

function stop() {
  clearTimeout(timeout);
  controller?.abort();
  advance?.abort();
  const video = media.value;
  if (!video?.hasAttribute("src")) return;
  video.pause();
  video.removeAttribute("src");
  video.load();
}

function fail(message: string) {
  stop();
  loading.value = false;
  error.value = message;
}

async function start() {
  const video = media.value;
  if (!video || !opened.value) return;
  stop();
  loading.value = true;
  error.value = "";
  const current = new AbortController();
  controller = current;
  timeout = setTimeout(() => fail("The video took too long to start."), 35_000);
  try {
    if (!yt || !info.value || !sources.value) {
      const sessionClient = await props.client.getYouTube(true);
      if (current.signal.aborted) return;
      const response = await sessionClient.getBasicInfo(item.value.id, {
        po_token: createColdStartToken(""),
      });
      if (current.signal.aborted) return;
      yt = sessionClient;
      info.value = response;
      sources.value = videoSources(yt, response, video);
    }
    await playVideo(yt, info.value, video, sources.value, {
      quality: quality.value,
      startAt: resumeAt,
      signal: current.signal,
      onError: fail,
    });
    if (!current.signal.aborted && resumePlaying) void video.play().catch(() => {});
  } catch (error_) {
    if (!current.signal.aborted)
      fail(error_ instanceof Error ? error_.message : "Couldn’t play this video.");
  }
}

function retry() {
  yt = undefined;
  info.value = undefined;
  sources.value = undefined;
  quality.value = undefined;
  void start();
}

function changeQuality(event: Event) {
  const selection = (event.target as HTMLSelectElement).value;
  const video = media.value;
  if (!video || loading.value) return;
  if (!error.value && video.hasAttribute("src")) {
    resumeAt = video.currentTime;
    resumePlaying = !video.paused;
  }
  quality.value = selection === "" ? undefined : Number(selection);
  void start();
}

function ready() {
  if (controller?.signal.aborted) return;
  clearTimeout(timeout);
  loading.value = false;
}

function playing() {
  ready();
  if (player.isPlaying.value) player.pause();
  const videoInfo = info.value;
  if (recorded || !signedIn.value || !videoInfo) return;
  recorded = true;
  void videoInfo.addToWatchHistory().catch(() => {});
}

function mediaError() {
  if (controller && !controller.signal.aborted)
    fail("The device could not play this video stream.");
}

function loadRelated() {
  const id = item.value.id;
  const revision = ratingRevision;
  relatedRequest = related.begin(async () => fetchWatchPage(await props.client.getYouTube(), id));
  void relatedRequest.then(() => {
    if (revision === ratingRevision && id === item.value.id)
      rating.value = related.first.value?.rating ?? null;
  });
}

async function ended() {
  if (!autoplay.value || !opened.value || (advance && !advance.signal.aborted)) return;
  const pending = new AbortController();
  advance = pending;
  const id = item.value.id;
  try {
    let next: Video | undefined;
    if (props.route.getNext) {
      next = await props.route.getNext(id);
    } else {
      await relatedRequest;
      const autoplayId = related.first.value?.autoplayId;
      next = autoplayId
        ? (related.items.value.find(video => video.id === autoplayId) ?? {
            id: autoplayId,
            title: "YouTube video",
          })
        : related.items.value[0];
    }
    if (
      !next ||
      next.id === id ||
      pending.signal.aborted ||
      !autoplay.value ||
      !opened.value ||
      !media.value?.ended
    )
      return;
    item.value = next;
    media.value.closest(".screen-layer")?.scrollTo({ top: 0 });
  } catch {
    if (!pending.signal.aborted) snackbar.notify("Couldn’t load the next YouTube video.");
  } finally {
    if (advance === pending) advance = undefined;
  }
}

async function setRating(wanted: Exclude<Rating, null>) {
  if (!signedIn.value) {
    void navigation.navigate({ name: "settings-page", page: "accounts" });
    return;
  }
  if (ratingBusy.value) return;
  const id = item.value.id;
  const previous = rating.value;
  const next = previous === wanted ? null : wanted;
  const revision = ++ratingRevision;
  rating.value = next;
  ratingBusy.value = true;
  try {
    const yt = await props.client.getYouTube();
    if (revision !== ratingRevision) return;
    // The library's rating shortcuts use the TV client. Cookies authenticate the web session.
    const action = next ?? "removelike";
    const result = await yt.actions.execute(`/like/${action}`, { target: { videoId: id } });
    if (!result.success) throw new Error("YouTube rejected the rating.");
  } catch {
    if (revision === ratingRevision) {
      rating.value = previous;
      snackbar.notify("Couldn’t update your YouTube rating.");
    }
  } finally {
    if (revision === ratingRevision) ratingBusy.value = false;
  }
}

const link = computed(() => `https://www.youtube.com/watch?v=${item.value.id}`);
async function shareLink() {
  const url = link.value;
  if (typeof navigator.share === "function") {
    try {
      await navigator.share({ title: info.value?.basic_info.title ?? item.value.title, url });
      return;
    } catch (error_) {
      if (error_ instanceof DOMException && error_.name === "AbortError") return;
    }
  }
  try {
    await navigator.clipboard.writeText(url);
    snackbar.notify("YouTube link copied");
  } catch {
    ui.showTextDialog({
      title: "Share link",
      initial: url,
      confirmLabel: "Done",
      onConfirm: () => {},
    });
  }
}

watch(
  [opened, media, () => item.value.id, session, region],
  ([isOpen, video, id, account, locale], old) => {
    if (id !== old?.[2] || account !== old?.[3] || locale !== old?.[4]) {
      yt = undefined;
      info.value = undefined;
      sources.value = undefined;
      quality.value = undefined;
      resumeAt = 0;
      resumePlaying = true;
      recorded = false;
      ratingRevision++;
      rating.value = null;
      ratingBusy.value = false;
      panel.value = "related";
      loadRelated();
    }
    if (isOpen && video) void start();
    else {
      if (video?.hasAttribute("src")) {
        resumeAt = video.ended ? 0 : video.currentTime;
        resumePlaying = !video.paused;
      }
      stop();
    }
  },
  { flush: "post", immediate: true },
);
watch(player.isPlaying, playingMusic => {
  if (playingMusic) media.value?.pause();
});
watch(autoplay, active => {
  if (!active) advance?.abort();
});
onBeforeUnmount(() => {
  ratingRevision++;
  stop();
});
</script>

<template>
  <div class="screen youtube-watch">
    <C.TopAppBar title="YouTube" back />
    <div class="youtube-watch-content">
      <div class="youtube-player">
        <video
          ref="media"
          controls
          playsinline
          preload="auto"
          :poster="item.thumbnail"
          :aria-label="info?.basic_info.title ?? item.title"
          @loadeddata="ready"
          @playing="playing"
          @error="mediaError"
          @ended="ended"
        />
        <div v-if="loading" class="youtube-player-status" role="status">
          <span class="loading-indicator" aria-hidden="true" />
          <span class="youtube-visually-hidden">Loading video</span>
        </div>
      </div>
      <h2 class="type-headline-medium">{{ info?.basic_info.title ?? item.title }}</h2>
      <button
        v-if="author"
        type="button"
        class="youtube-channel-link"
        @click="openCollection({ ...author, kind: 'channel' })"
      >
        {{ author.title }}
      </button>
      <p v-else-if="info?.basic_info.author" class="muted">{{ info.basic_info.author }}</p>

      <div class="youtube-watch-actions">
        <button
          class="chip"
          type="button"
          :aria-pressed="rating === 'like'"
          :disabled="ratingBusy || (signedIn && related.loading.value && !related.first.value)"
          @click="setRating('like')"
        >
          <C.MIcon name="youtube-like" :size="18" :filled="rating === 'like'" />
          Like
        </button>
        <button
          class="chip"
          type="button"
          :aria-pressed="rating === 'dislike'"
          :disabled="ratingBusy || (signedIn && related.loading.value && !related.first.value)"
          @click="setRating('dislike')"
        >
          <C.MIcon name="youtube-dislike" :size="18" :filled="rating === 'dislike'" />
          Dislike
        </button>
        <button class="chip" type="button" @click="shareLink">
          <C.MIcon name="share" :size="18" />Share link
        </button>
        <button class="chip" type="button" :aria-pressed="autoplay" @click="toggleAutoplay">
          Autoplay {{ autoplay ? "on" : "off" }}
        </button>
        <label
          v-if="sources && (sources.qualities.length > 0 || sources.hls)"
          class="youtube-quality"
        >
          <span>Quality</span>
          <select
            class="youtube-select"
            :value="quality ?? ''"
            :disabled="loading || sources.qualities.length === 0"
            @change="changeQuality"
          >
            <option value="">
              {{ sources.hls ? "Auto" : `Default (${sources.defaultQuality}p)` }}
            </option>
            <option v-for="height in sources.qualities" :key="height" :value="height">
              {{ height }}p
            </option>
          </select>
        </label>
      </div>

      <div v-if="error" class="youtube-playback-error" role="alert">
        <p>{{ error }}</p>
        <button type="button" class="tonal-button" @click="retry">Try again</button>
        <button type="button" class="tonal-button" @click="ui.openLink(link)">
          Open on YouTube
        </button>
      </div>
      <details v-if="info?.basic_info.short_description" class="youtube-description" :key="item.id">
        <summary>Description</summary>
        <p>{{ info.basic_info.short_description }}</p>
      </details>

      <div class="youtube-tabs youtube-watch-tabs" role="group" aria-label="Video details">
        <button
          class="chip"
          type="button"
          :aria-pressed="panel === 'related'"
          @click="panel = 'related'"
        >
          Similar videos
        </button>
        <button
          class="chip"
          type="button"
          :aria-pressed="panel === 'comments'"
          @click="panel = 'comments'"
        >
          Comments
        </button>
      </div>
      <Comments v-if="panel === 'comments'" :key="item.id" :video-id="item.id" :client="client" />
      <template v-else>
        <C.StateView
          v-if="related.loading.value && !related.first.value"
          class="youtube-loading"
          kind="loading"
        />
        <C.StateView
          v-else-if="related.failed.value && !related.first.value"
          kind="error"
          title="Similar videos unavailable"
          action="Try again"
          @action="loadRelated"
        />
        <template v-else-if="related.first.value">
          <VideoGrid v-if="relatedCards.length > 0" :cards="relatedCards" @open="openCard" />
          <C.StateView v-else-if="!related.next.value" icon="play" title="No similar videos" />
          <PageEnd
            v-if="related.next.value"
            :loading="related.loading.value"
            :failed="related.failed.value"
            :empty-pages="related.emptyPages.value"
            @more="related.more"
          />
        </template>
      </template>
    </div>
  </div>
</template>
