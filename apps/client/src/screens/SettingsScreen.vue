<script setup lang="ts">
import { accountEntries, signedInCount } from "../accounts";
import { tap } from "../haptics";
import { t } from "../i18n";
import { navigate, type Route } from "../navigation";
import { C } from "../plugins/components";
import { isMainSection, Sections } from "../plugins/rows";
import { account, openAccountSettings, signedIn, signInTitle } from "../services/session";

defineProps<{ route: Route; screenKey: number; isRoot: boolean }>();

/** Settings home with the account card and visible sections. */
function open(page: string) {
  void navigate({ name: "settings-page", page });
}

function openAccount() {
  tap();
  openAccountSettings();
}
</script>

<template>
  <div class="screen settings-screen">
    <C.TopAppBar :title="t('Settings')" :reveal-at="56" />
    <h1 class="screen-headline type-headline-large">{{ t("Settings") }}</h1>

    <button
      v-if="accountEntries.length > 0"
      class="account-card"
      type="button"
      @click="openAccount"
    >
      <C.Thumb
        v-if="account?.photo"
        :src="account.photo"
        :size="56"
        shape="circle"
        icon="account"
      />
      <span v-else class="account-card-icon"><C.MIcon name="account" :size="32" /></span>
      <span class="account-card-text">
        <strong class="type-title-medium">{{
          signedIn ? (account?.name ?? "Signed in") : signedInCount > 0 ? "Accounts" : signInTitle
        }}</strong>
        <span class="type-body-medium muted">
          {{
            `${signedInCount} of ${accountEntries.length} ${accountEntries.length === 1 ? "account" : "accounts"} signed in`
          }}
        </span>
      </span>
      <C.MIcon name="chevron-right" class="settings-row-chevron" />
    </button>

    <div class="settings-group">
      <template v-for="section in Sections" :key="section.id">
        <component
          :is="C.SettingsRow"
          v-if="!section.hidden && isMainSection(section)"
          :icon="section.icon"
          :title="section.title"
          :description="section.description"
          chevron
          @click="open(section.id)"
        />
      </template>
    </div>
  </div>
</template>
