<script setup lang="ts">
import { Noctis } from "../../youtube-music/src/host";
import type { Card } from "./catalog";
import VideoCover from "./VideoCover.vue";

defineProps<{ cards: Card[] }>();
const emit = defineEmits<{ open: [card: Card] }>();
const { C } = Noctis;
</script>

<template>
  <ul class="youtube-grid">
    <li v-for="card in cards" :key="`${card.kind}:${card.id}`">
      <button type="button" class="youtube-card" @click="emit('open', card)">
        <span
          class="youtube-thumbnail"
          :class="{ 'youtube-channel-thumb': card.kind === 'channel' }"
        >
          <VideoCover v-if="card.kind === 'video'" :video="card" />
          <C.Thumb
            v-else
            :src="card.thumbnail"
            :size="360"
            :shape="card.kind === 'channel' ? 'circle' : 'rounded'"
            :icon="card.kind === 'playlist' ? 'playlist' : 'person'"
          />
          <span v-if="card.kind === 'video' && card.duration" class="youtube-duration">{{
            card.duration
          }}</span>
          <span v-if="card.kind === 'playlist'" class="youtube-duration"
            ><C.MIcon name="playlist" :size="18"
          /></span>
        </span>
        <span class="youtube-card-title type-title-medium">{{ card.title }}</span>
        <span v-if="card.details" class="youtube-card-details type-body-small muted">{{
          card.details
        }}</span>
      </button>
    </li>
  </ul>
</template>
