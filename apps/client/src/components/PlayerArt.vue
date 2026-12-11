<script setup lang="ts">
import type { Song } from "../models";
import { C } from "../plugins/components";

/**
 * The artwork area of the full player. It is its own registry entry so a plugin can put
 * something else here (the lyrics plugin shows synced lyrics in its place).
 */
defineProps<{ song: Song }>();
</script>

<template>
  <C.Thumb :src="song.thumbnail" :size="560" shape="rounded" eager />
</template>
