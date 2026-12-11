<script setup lang="ts">
import { computed, onMounted } from "vue";

import { useAsync } from "../composables";
import type { Route } from "../navigation";
import { C } from "../plugins/components";
import { browse } from "../services/api";

const props = defineProps<{ route: Route; screenKey: number; isRoot: boolean }>();

const target = computed(() =>
  props.route.name === "browse" ? props.route.target : { browseId: "" },
);
const fallbackTitle = computed(() =>
  props.route.name === "browse" ? (props.route.title ?? "") : "",
);

const { data, loading, error, run } = useAsync(() => browse(target.value));
onMounted(run);

const title = computed(() => data.value?.title || fallbackTitle.value);
</script>

<template>
  <div class="screen browse-screen">
    <C.TopAppBar :title="title" back />
    <h1 v-if="title" class="screen-headline type-headline-medium">{{ title }}</h1>
    <C.StateView v-if="loading && !data" kind="loading" />
    <C.StateView
      v-else-if="error && !data"
      kind="error"
      title="Couldn't load this page"
      :message="error"
      action="Try again"
      @action="run"
    />
    <template v-else-if="data">
      <C.SectionView v-for="section in data.sections" :key="section.id" :section="section" />
      <C.StateView v-if="data.sections.length === 0" title="Nothing to show" />
    </template>
  </div>
</template>
