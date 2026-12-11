<script setup lang="ts">
import { computed, ref } from "vue";

import { Noctis } from "../../youtube-music/src/host";
import { toAuthor } from "./catalog";
import type { YouTubeClient } from "./client";
import PageEnd from "./PageEnd.vue";
import { usePages } from "./paging";
import { openCollection } from "./routes";
import { type CommentEntry, fetchReplies } from "./watchData";

const props = withDefaults(
  defineProps<{ entry: CommentEntry; client: YouTubeClient; depth?: number }>(),
  { depth: 0 },
);
const { C } = Noctis;
const comment = computed(() => props.entry.view);
const thread = computed(() => props.entry.thread);
const author = computed(() => {
  const data = comment.value.author;
  return toAuthor(data?.id, data?.name, data?.thumbnails[0]?.url);
});
const expanded = ref(false);
const replies = usePages<CommentEntry>(entry => entry.view.comment_id);
const { items, first, next, loading, failed, emptyPages, more } = replies;

function toggleReplies() {
  const parent = thread.value;
  if (!parent || (loading.value && !first.value)) return;
  if (expanded.value && first.value) {
    expanded.value = false;
    return;
  }
  expanded.value = true;
  if (!first.value)
    void replies.begin(async () => fetchReplies(await props.client.getYouTube(), parent));
}
</script>

<template>
  <article class="youtube-comment" :class="{ 'youtube-comment-compact': depth >= 2 }">
    <C.Thumb :src="comment.author?.thumbnails[0]?.url" shape="circle" :size="40" icon="person" />
    <div class="youtube-comment-text">
      <div class="youtube-comment-byline type-body-small">
        <button
          v-if="author"
          type="button"
          class="youtube-channel-link"
          @click="openCollection({ ...author, kind: 'channel' })"
        >
          {{ author.title }}
        </button>
        <strong v-else>{{ comment.author?.name || "YouTube viewer" }}</strong>
        <span v-if="comment.published_time" class="muted">{{ comment.published_time }}</span>
        <span v-if="comment.is_pinned" class="muted">Pinned</span>
      </div>
      <p>{{ comment.content?.toString() }}</p>
      <button
        v-if="thread?.has_replies"
        type="button"
        class="youtube-channel-link"
        :disabled="loading && !first"
        :aria-expanded="expanded"
        @click="toggleReplies"
      >
        <template v-if="loading && !first">Loading replies…</template>
        <template v-else-if="failed && !first">Retry replies</template>
        <template v-else-if="expanded && first">Hide replies</template>
        <template v-else>{{ comment.reply_count_a11y || "Show replies" }}</template>
      </button>
      <template v-if="expanded && first">
        <p v-if="items.length === 0 && !next" class="muted">No replies available</p>
        <CommentRow
          v-for="item in items"
          :key="item.view.comment_id"
          :entry="item"
          :client="client"
          :depth="depth + 1"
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
  </article>
</template>
