import * as Capacitor from "@capacitor/core";
import * as TauriCore from "@tauri-apps/api/core";
import * as TauriHttp from "@tauri-apps/plugin-http";
import * as Vue from "vue";

import * as accounts from "../accounts";
import * as analysis from "../analysis";
import * as auth from "../auth";
import * as back from "../back";
import * as haptics from "../haptics";
import * as http from "../http";
import * as i18n from "../i18n";
import { registerIcon, ICONS } from "../icons";
import * as library from "../library";
import * as local from "../local/library";
import * as matching from "../matching";
import * as models from "../models";
import * as native from "../native";
import * as navigation from "../navigation";
import * as notifications from "../notifications";
import * as offline from "../offline";
import * as player from "../player";
import * as playFrom from "../playFrom";
import * as preferences from "../preferences";
import * as server from "../server";
import * as api from "../services/api";
import {
  activeService,
  activeServiceId,
  defineService,
  removeService,
  services,
} from "../services/registry";
import * as session from "../services/session";
import * as stream from "../services/stream";
import * as snackbar from "../snackbar";
import * as storage from "../storage";
import * as theme from "../theme";
import * as thumbnails from "../thumbnails";
import * as tray from "../tray";
import * as ui from "../ui";
import {
  ActionCollections,
  Actions,
  defineCollection,
  executeAction,
  registerAction,
  resolveEntry,
  unregisterAction,
  visibleEntries,
} from "./actions";
import { C, registerComponent, restoreComponent } from "./components";
import { HOOK_NAMES, hooks, withHooks } from "./hooks";
import { pluginLog, writeLog } from "./log";
import { PluginAPI } from "./plugin-api";
import { defineSection, group, removeSection, Rows, Sections } from "./rows";

/**
 * `window.__NOCTIS__`: everything plugins can reach. Unrestricted plugins can of course
 * import nothing and touch anything; this is the supported, documented surface.
 */
function build() {
  return {
    version: "0.2.0",
    /**
     * The app's own Vue (so plugin components share its reactivity), Capacitor (so
     * native plugins like CapacitorHttp are the app's instances) and Tauri's API (desktop
     * only: `window.__TAURI__` has the rest of it; calling it elsewhere fails).
     */
    packages: { vue: Vue, capacitor: Capacitor, tauri: { core: TauriCore, http: TauriHttp } },

    /* Component registry */
    C,
    registerComponent,
    restoreComponent,

    /* Actions and action collections */
    Actions,
    ActionCollections,
    registerAction,
    unregisterAction,
    executeAction,
    defineCollection,
    resolveEntry,
    visibleEntries,

    /* Settings rows */
    Rows,
    Sections,
    defineSection,
    removeSection,
    group,

    /* Services: streaming backends, each defined by a plugin */
    services,
    defineService,
    removeService,
    activeService,
    activeServiceId,
    /** request(service, "albums.get", { id }) etc.; plus helpers screens use. */
    api,

    /* Hooks */
    hooks,
    hookNames: HOOK_NAMES,
    withHooks,

    /* Icons */
    icons: ICONS,
    registerIcon,

    /* Logging */
    log: pluginLog,
    writeLog,

    /* The app */
    libs: {
      accounts,
      /** `use({ bands, fps })` → live levels/spectrum/waveform of the playing audio; see PLUGINS.md. */
      analysis,
      auth,
      back,
      haptics,
      /** The app's language (a ref: "en", "ru"…) and its name; changes also fire the onLanguageChange hook. */
      i18n: { language: i18n.language, languageName: i18n.languageName },
      http,
      library,
      matching,
      models,
      native,
      navigation,
      notifications,
      offline,
      player,
      preferences,
      playFrom,
      local,
      server,
      session,
      snackbar,
      storage,
      stream,
      theme,
      /** Desktop: `registerTrayItem({ id, label, onClick })`; the `onTrayClick` hook handles clicks on the icon. */
      tray,
      thumbnails,
      ui,
    },

    PluginAPI,
  };
}

export type NoctisNamespace = ReturnType<typeof build>;

declare global {
  interface Window {
    __NOCTIS__: NoctisNamespace;
  }
}

let namespace: NoctisNamespace | null = null;

export function noctisNamespace(): NoctisNamespace {
  namespace ??= build();
  return namespace;
}

export function exposeNamespace() {
  window.__NOCTIS__ = noctisNamespace();
}
