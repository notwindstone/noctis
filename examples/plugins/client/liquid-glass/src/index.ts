import { ref, watch, type WatchStopHandle } from "vue";

import type { Theme, ThemesApi } from "../../themes/src/types";
import { mountFilters, unmountFilters } from "./glass";
import type { PluginScope } from "./host";
import TabBar from "./TabBar.vue";
import { mountWall, setWallArt, unmountWall } from "./wall";

import iosCss from "./ios.css?raw";
import glassCore from "@sohumsuthar/liquid-glass/css/liquid-glass-core.css?raw";

/**
 * Liquid Glass: an iOS-style skin for Noctis.
 *
 * - The tab bar becomes a floating glass capsule (registry: BottomNav), with the mini
 *   player sitting on glass of its own.
 * - Everything else is restyled with CSS scoped to `html.lg-ios`: iOS colours (by
 *   overriding the Material colour roles the app's CSS uses), typography, grouped
 *   lists, switches, sheets and alerts.
 *
 * All of it is undone on disable.
 */

const ROOT_CLASS = "lg-ios";

/** Apple's system colours (dark, light). */
const ACCENTS: Record<string, { label: string; dark: string; light: string }> = {
  red: { label: "Music red", dark: "#fa2d48", light: "#fa233b" },
  pink: { label: "Pink", dark: "#ff375f", light: "#ff2d55" },
  blue: { label: "Blue", dark: "#0a84ff", light: "#007aff" },
  purple: { label: "Purple", dark: "#bf5af2", light: "#af52de" },
  orange: { label: "Orange", dark: "#ff9f0a", light: "#ff9500" },
  green: { label: "Green", dark: "#30d158", light: "#34c759" },
};

const isMac = /Mac/.test(navigator.platform);
const isDesktopApp = "isTauri" in window || "__TAURI__" in window;

const BACKGROUNDS = [
  ...(isDesktopApp && isMac
    ? [
        {
          value: "window",
          label: "Behind Noctis",
          description: "Whatever is behind the window, blurred by the system",
        },
      ]
    : []),
  {
    value: "artwork",
    label: "Album art",
    description: "The song that plays, blurred; a gradient when nothing does",
  },
  { value: "gradient", label: "Gradient", description: "Colours from the accent" },
  { value: "black", label: "Black", description: "Solid, and the lightest on the battery and GPU" },
];

interface TauriWindow {
  setEffects(effects: { effects: string[]; state?: string }): Promise<void>;
  clearEffects(): Promise<void>;
  setBackgroundColor(color: [number, number, number, number]): Promise<void>;
}

interface SystemAppearance {
  accent: string | null;
  glassTint: number | null;
}

/** The Mac's accent and Liquid Glass slider (appearance.rs); null where the app can't say. */
async function readSystemAppearance(): Promise<SystemAppearance | null> {
  const tauri = (
    window as unknown as {
      __TAURI__?: { core?: { invoke(command: string): Promise<SystemAppearance> } };
    }
  ).__TAURI__;
  if (!isDesktopApp || !isMac || !tauri?.core) return null;
  return tauri.core.invoke("system_appearance").catch(() => null);
}

export default function liquidGlass({ Plugin, Noctis }: PluginScope) {
  const { isDark } = Noctis.libs.theme;
  const { currentSong } = Noctis.libs.player;
  const { thumbnailAt } = Noctis.libs.thumbnails;
  const { playerExpansion } = Noctis.libs.ui;
  const { group } = Noctis;

  const accent = ref<string>(
    Plugin.storage.get("accent", isDesktopApp && isMac ? "system" : "red") as string,
  );
  const systemColours = ref<SystemAppearance | null>(null);
  // The full-screen blur is heavy on phones, so Android starts without it.
  const background = ref<string>(
    Plugin.storage.get(
      "background",
      Noctis.libs.native.platform === "android" ? "black" : "artwork",
    ) as string,
  );
  /** SVG lensing at the glass edges. Costs GPU time on every frame the glass moves over. */
  const refraction = ref(Plugin.storage.get("refraction", true) as boolean);
  /** Colour fringes in the lensing (three filter passes instead of one). */
  const dispersion = ref(Plugin.storage.get("dispersion", false) as boolean);

  let style: HTMLStyleElement | null = null;
  let stops: WatchStopHandle[] = [];

  const root = document.documentElement;

  function applyAccent() {
    const system = accent.value === "system" ? systemColours.value?.accent : null;
    const colours = system
      ? { dark: system, light: system }
      : (ACCENTS[accent.value] ?? ACCENTS.red);
    root.style.setProperty("--ios-accent-dark", colours.dark);
    root.style.setProperty("--ios-accent-light", colours.light);
  }

  /** The system's "Reduce transparency" wins over whatever background is chosen. */
  const solidQuery = window.matchMedia("(prefers-reduced-transparency: reduce)");
  const solid = ref(solidQuery.matches);
  const onSolid = (event: MediaQueryListEvent) => (solid.value = event.matches);
  /** macOS accent changes reach open windows when they're next focused. */
  const onFocus = () => void syncSystem();

  /** System Settings tells nobody, so it's read again whenever the window comes back. */
  async function syncSystem() {
    const appearance = await readSystemAppearance();
    if (!style) return;
    systemColours.value = appearance;
    const tint = appearance?.glassTint;
    root.classList.toggle("lg-system-glass", typeof tint === "number");
    if (typeof tint === "number")
      root.style.setProperty("--lg-glass-t", String(Math.min(1, Math.max(0, tint))));
    else root.style.removeProperty("--lg-glass-t");
  }

  let seeThrough = false;

  /** The app window's own see-through and vibrancy, off whenever the theme isn't using them. */
  function setSeeThrough(on: boolean) {
    root.classList.toggle("lg-see-through", on);
    // Called on every song change: the window is only asked when something changed.
    if (!isDesktopApp || !isMac || on === seeThrough) return;
    seeThrough = on;
    const tauriWindow = (
      window as unknown as { __TAURI__?: { window?: { getCurrentWindow(): TauriWindow } } }
    ).__TAURI__?.window?.getCurrentWindow();
    if (!tauriWindow) return;
    // Off: the opaque colour tauri.macos.conf.json starts the window with.
    const done = on
      ? Promise.all([
          tauriWindow.setBackgroundColor([0, 0, 0, 0]),
          tauriWindow.setEffects({ effects: ["underWindowBackground"], state: "active" }),
        ])
      : Promise.all([
          tauriWindow.clearEffects(),
          tauriWindow.setBackgroundColor([17, 19, 24, 255]),
        ]);
    done.catch((error: unknown) => Plugin.warn("Could not change the window background:", error));
  }

  function syncWall() {
    const chosen = solid.value ? "black" : background.value;
    const on = chosen !== "black";
    root.classList.toggle("lg-has-wall", on);
    setSeeThrough(on && chosen === "window");
    if (!on || chosen === "window") return unmountWall();
    mountWall();
    const art = chosen === "artwork" ? thumbnailAt(currentSong.value?.thumbnail, 256) : undefined;
    setWallArt(art ?? null);
  }

  function attach() {
    style = document.createElement("style");
    style.dataset.plugin = Plugin.id;
    style.textContent = `${glassCore}\n${iosCss}`;
    document.head.append(style);

    root.classList.add(ROOT_CLASS);
    solidQuery.addEventListener("change", onSolid);
    window.addEventListener("focus", onFocus);
    stops = [
      // The glass CSS keys its light/dark looks off html.dark.
      watch(isDark, dark => root.classList.toggle("dark", dark), { immediate: true }),
      watch(accent, applyAccent, { immediate: true }),
      watch(refraction, on => root.classList.toggle("lg-refract", on), { immediate: true }),
      watch(dispersion, on => mountFilters(on ? 6 : 0), { immediate: true }),
      watch([background, solid, () => currentSong.value?.thumbnail], syncWall, { immediate: true }),
      watch(systemColours, applyAccent),
      watch(
        () => playerExpansion.value > 0.5,
        open => root.classList.toggle("lg-player-open", open),
        { immediate: true },
      ),
    ];

    Plugin.registerComponent("BottomNav", TabBar);
    Plugin.defineSection(SECTION, blocks);
    void syncSystem();
  }

  function detach() {
    for (const stop of stops) stop();
    stops = [];
    solidQuery.removeEventListener("change", onSolid);
    window.removeEventListener("focus", onFocus);
    setSeeThrough(false);
    Plugin.restoreComponent("BottomNav");
    Plugin.removeSection(SECTION.id);
    unmountFilters();
    unmountWall();
    style?.remove();
    style = null;
    root.classList.remove(
      ROOT_CLASS,
      "dark",
      "lg-refract",
      "lg-has-wall",
      "lg-player-open",
      "lg-system-glass",
    );
    root.style.removeProperty("--lg-glass-t");
    root.style.removeProperty("--ios-accent-dark");
    root.style.removeProperty("--ios-accent-light");
  }

  const SECTION = {
    id: "liquid-glass",
    icon: "palette",
    title: "Liquid Glass",
    description: "iOS look, glass and accent colour",
  };

  const blocks = [
    group("look", [
      {
        id: "accent",
        icon: "palette",
        title: "Accent colour",
        select: {
          options: [
            ...(isDesktopApp && isMac
              ? [
                  {
                    value: "system",
                    label: "System",
                    description: "The accent colour from your Mac settings",
                  },
                ]
              : []),
            ...Object.entries(ACCENTS).map(([value, { label }]) => ({ value, label })),
          ],
          get value() {
            return accent.value;
          },
          set(value: string) {
            accent.value = value;
            Plugin.storage.set("accent", value);
          },
        },
      },
      {
        id: "background",
        icon: "wallpaper",
        title: "Background",
        select: {
          options: BACKGROUNDS,
          get value() {
            return background.value;
          },
          set(value: string) {
            background.value = value;
            Plugin.storage.set("background", value);
          },
        },
      },
    ]),
    { id: "glass-header", type: "header" as const, title: "Glass" },
    group("glass", [
      {
        id: "refraction",
        icon: "contrast",
        title: "Refraction",
        description: "Bend what is behind the glass at its edges. Turn off if scrolling stutters.",
        toggle: {
          get value() {
            return refraction.value;
          },
          set(value: boolean) {
            refraction.value = value;
            Plugin.storage.set("refraction", value);
          },
        },
      },
      {
        id: "dispersion",
        icon: "paint",
        title: "Colour fringes",
        description: "Split the refraction into colours, like real glass. Heavier on the GPU.",
        get disabled() {
          return !refraction.value;
        },
        toggle: {
          get value() {
            return dispersion.value;
          },
          set(value: boolean) {
            dispersion.value = value;
            Plugin.storage.set("dispersion", value);
          },
        },
      },
    ]),
    {
      id: "note",
      type: "note" as const,
      text: "Glass by @sohumsuthar/liquid-glass (MIT). Material You colour settings have no effect while this plugin is on.",
    },
  ];

  // Themes decides when this is on, so several theme plugins can stay enabled.
  // Looked up on every call: updating the Themes plugin replaces `Noctis.themes`.
  const themes = {
    register: (theme: Theme) => (Noctis as unknown as { themes: ThemesApi }).themes.register(theme),
    unregister: (id: string) => (Noctis as unknown as { themes: ThemesApi }).themes.unregister(id),
  };
  const theme: Theme = {
    id: Plugin.id,
    name: "Liquid Glass",
    description: "iOS look with a glass tab bar",
    section: SECTION.id,
    get preview() {
      const colours = ACCENTS[accent.value] ?? ACCENTS.red;
      return isDark.value
        ? { background: "#000000", surface: "#1c1c1e", accent: colours.dark, text: "#ffffff" }
        : { background: "#f2f2f7", surface: "#ffffff", accent: colours.light, text: "#000000" };
    },
    apply: attach,
    remove: detach,
  };

  Plugin.subscribe("lifecycle::disable", () => themes.unregister(theme.id));
  Plugin.subscribe("lifecycle::dirty-enable", () => themes.register(theme));
  themes.register(theme);
}
