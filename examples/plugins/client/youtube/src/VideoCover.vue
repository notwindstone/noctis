<script setup lang="ts">
import { computed, ref, watch } from "vue";

import { Noctis } from "../../youtube-music/src/host";
import { VIDEO_ID, type Video } from "./catalog";

const props = defineProps<{ video: Video }>();
const { C } = Noctis;

const candidates = computed(() => {
  // Keep the variant YouTube supplied. Noctis's Music service tries to resize /vi/ URLs to hq720.
  const cdn = "https://img.youtube.com/vi/";
  const supplied = props.video.thumbnail?.replace(/^(?:https:)?\/\/i\.ytimg\.com\/vi\//i, cdn);
  const id = props.video.id;
  const urls = supplied ? [supplied] : [];
  if (VIDEO_ID.test(id)) {
    urls.push(
      `${cdn}${id}/mqdefault.jpg`,
      `${cdn}${id}/hqdefault.jpg`,
      `https://i.ytimg.com/vi_webp/${id}/mqdefault.webp`,
    );
  }
  return [...new Set(urls)];
});
const index = ref(0);
const source = computed(() => candidates.value[index.value]);

watch(candidates, () => {
  index.value = 0;
});

function useFallback() {
  if (source.value) index.value++;
}

function checkImage(event: Event) {
  const image = event.target;
  // YouTube sometimes serves a 120×90 placeholder as a successful response.
  if (
    image instanceof HTMLImageElement &&
    image.naturalWidth === 120 &&
    image.naturalHeight === 90
  ) {
    useFallback();
  }
}
</script>

<template>
  <span class="youtube-cover" @load.capture="checkImage">
    <C.Thumb :key="source" :src="source" :size="360" icon="play" @failed="useFallback" />
  </span>
</template>
