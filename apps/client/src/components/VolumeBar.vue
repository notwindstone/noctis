<script setup lang="ts">
import { playbackVolume as volume, toggleMute } from "../player";
import { C } from "../plugins/components";

defineProps<{ popup?: boolean }>();
</script>

<template>
  <div
    class="volume-bar no-drag"
    :class="{ 'volume-popup': popup }"
    @pointerdown.stop
    @touchstart.stop
  >
    <button
      class="icon-button"
      type="button"
      :aria-label="volume ? 'Mute' : 'Unmute'"
      @click="toggleMute"
    >
      <C.MIcon :name="volume ? 'volume_up' : 'volume_off'" :size="22" />
    </button>
    <div class="volume-level">
      <input
        v-model.number="volume"
        type="range"
        min="0"
        max="100"
        aria-label="Volume"
        :aria-valuetext="`${volume}%`"
        :aria-orientation="popup ? 'vertical' : 'horizontal'"
        @keydown.stop
      />
      <span class="type-label-medium" aria-hidden="true">{{ volume }}%</span>
    </div>
  </div>
</template>
