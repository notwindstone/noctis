<script setup lang="ts">
import { ref, watch } from "vue";

import { Noctis } from "../../youtube-music/src/host";
import type { YouTubeClient } from "./client";
import CommentRow from "./CommentRow.vue";
import PageEnd from "./PageEnd.vue";
import { usePages } from "./paging";
import { type CommentEntry, type CommentSort, commentsPage } from "./watchData";

const props = defineProps<{ videoId: string; client: YouTubeClient }>();
const { C } = Noctis;
const { snackbar, ui } = Noctis.libs;
const sort = ref<CommentSort>("TOP_COMMENTS");
const { signedIn } = props.client;
const pager = usePages<CommentEntry, ReturnType<typeof commentsPage>>(
  entry => entry.view.comment_id,
);
const { items, first, next, loading, failed, emptyPages, more } = pager;

function load() {
  const id = props.videoId;
  const order = sort.value;
  void pager.begin(async () => {
    const yt = await props.client.getYouTube();
    return commentsPage(await yt.getComments(id, order));
  });
}

function writeComment() {
  const id = props.videoId;
  const account = props.client.account.sessionKey;
  ui.showTextDialog({
    title: "Write a YouTube comment",
    multiline: true,
    confirmLabel: "Post",
    async onConfirm(input) {
      const text = input.trim();
      if (!text || account !== props.client.account.sessionKey || !signedIn.value) return;
      try {
        const yt = await props.client.getYouTube();
        if (account !== props.client.account.sessionKey) return;
        const result = await yt.interact.comment(id, text);
        if (!result.success) throw new Error("YouTube rejected the comment.");
        snackbar.notify("Comment posted");
        if (props.videoId !== id || account !== props.client.account.sessionKey) return;
        if (sort.value === "NEWEST_FIRST") load();
        else sort.value = "NEWEST_FIRST";
      } catch {
        snackbar.notify("Couldn’t post your YouTube comment.");
      }
    },
  });
}

watch([() => props.videoId, props.client.session, props.client.region, sort], load, {
  immediate: true,
});
</script>

<template>
  <div class="youtube-comments">
    <div class="youtube-comment-controls">
      <select v-model="sort" class="youtube-select" aria-label="Sort comments">
        <option value="TOP_COMMENTS">Top comments</option>
        <option value="NEWEST_FIRST">Newest first</option>
      </select>
      <button
        v-if="signedIn && first?.canPost"
        class="tonal-button"
        type="button"
        @click="writeComment"
      >
        Write a comment
      </button>
    </div>
    <C.StateView v-if="loading && !first" class="youtube-loading" kind="loading" />
    <C.StateView
      v-else-if="failed && !first"
      kind="error"
      title="Comments unavailable"
      action="Try again"
      @action="load"
    />
    <C.StateView
      v-else-if="first && items.length === 0 && !next"
      icon="info"
      title="No comments here"
    />
    <CommentRow v-for="item in items" :key="item.view.comment_id" :entry="item" :client="client" />
    <PageEnd
      v-if="next"
      :loading="loading"
      :failed="failed"
      :empty-pages="emptyPages"
      @more="more"
    />
  </div>
</template>
