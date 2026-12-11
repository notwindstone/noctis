<script setup lang="ts">
import { ref, watch } from "vue";

import { Noctis } from "../../youtube-music/src/host";

const props = defineProps<{ loading: boolean; failed: boolean; emptyPages: number }>();
const emit = defineEmits<{ more: [] }>();
const sentinel = ref<HTMLElement>();
const { currentEntry } = Noctis.libs.navigation;

watch(
  [
    sentinel,
    () => props.loading,
    () => props.failed,
    () => props.emptyPages,
    () => currentEntry.value.key,
  ],
  ([element, loading, failed, emptyPages, screenKey], _, onCleanup) => {
    if (!element || loading || failed || emptyPages >= 3) return;
    const root = element.closest<HTMLElement>(".screen-layer");
    if (root && root.dataset.screenKey !== String(screenKey)) return;
    const observer = new IntersectionObserver(
      entries => {
        if (!entries.some(entry => entry.isIntersecting)) return;
        observer.disconnect();
        emit("more");
      },
      { root, rootMargin: "320px 0px" },
    );
    observer.observe(element);
    onCleanup(() => observer.disconnect());
  },
  { flush: "post" },
);
</script>

<template>
  <div ref="sentinel" class="youtube-more" :aria-busy="loading">
    <span v-if="loading" class="loading-indicator small" role="status" aria-label="Loading more" />
    <template v-else-if="failed">
      <p role="alert" class="muted">Couldn’t load more.</p>
      <button class="tonal-button" type="button" @click="emit('more')">Try again</button>
    </template>
    <button v-else-if="emptyPages >= 3" class="tonal-button" type="button" @click="emit('more')">
      Load more
    </button>
  </div>
</template>
