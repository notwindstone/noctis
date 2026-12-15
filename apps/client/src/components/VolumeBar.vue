<script setup lang="ts">
import { playbackVolume as volume, toggleMute } from "../player";
import { C } from "../plugins/components";
</script>

<template>
  <div class="volume-bar no-drag" @pointerdown.stop @touchstart.stop>
    <button
      class="icon-button"
      type="button"
      :aria-label="volume ? 'Mute' : 'Unmute'"
      @click="toggleMute"
    >
      <C.MIcon :name="volume ? 'volume_up' : 'volume_off'" :size="22" />
    </button>
    <input
      v-model.number="volume"
      type="range"
      min="0"
      max="100"
      aria-label="Volume"
      :aria-valuetext="`${volume}%`"
      :title="`${volume}%`"
      @keydown.stop
    />
    <span class="type-label-medium" aria-hidden="true">{{ volume }}%</span>
  </div>
</template>
