import { Capacitor } from "@capacitor/core";
import { StatusBar, Style } from "@capacitor/status-bar";
import {
  computed,
  defineComponent,
  h,
  onBeforeUnmount,
  ref,
  shallowReactive,
  watch,
  type WatchStopHandle,
} from "vue";

import type { PluginScope } from "./host";
import { PRESETS } from "./presets";
import {
  CORNERS,
  isDarkColor,
  isFont,
  NO_CUSTOMISATION,
  renderCss,
  sanitize,
  surfaceOf,
  type Customisation,
  type Preset,
} from "./tokens";
import type { Theme, ThemesApi } from "./types";

import uiCss from "./ui.css?raw";

/**
 * Themes: one place to choose how Noctis looks.
 *
 * - Plain Noctis and the presets here are colours, so they share the customisation rows.
 * - Theme plugins stay enabled and register themselves through `Noctis.themes`; choosing
 *   one calls its `apply`, leaving it its `remove`. Nothing is switched on or off in the
 *   plugin list, so no consent dialogs and exactly one theme at a time.
 *
 * Tapping a theme applies it to the whole app straight away; it's only remembered once
 * "Keep" is pressed, and leaving the page undoes it.
 */

const DEFAULT_ID = "default";
const SECTION = {
  id: "themes",
  icon: "palette",
  title: "Themes",
  description: "Pick a theme and customise Noctis",
};
const FONTS = [
  { value: "", label: "Default" },
  { value: "system-ui", label: "System" },
  { value: "Georgia, serif", label: "Serif" },
  { value: "ui-monospace, Menlo, Consolas, monospace", label: "Monospace" },
];

type Host = { themes?: ThemesApi & { registered: Theme[] } };

let stopUi = () => {};

export default function themes({ Plugin, Noctis }: PluginScope) {
  const { isDark, activeHue, schemeStyle } = Noctis.libs.theme;
  const { pureBlack } = Noctis.libs.preferences;
  const { group } = Noctis;
  const host = Noctis as unknown as Host;
  const root = document.documentElement;
  const native = Capacitor.isNativePlatform();

  /** Updates run new code while old theme registrations remain. */
  const registered = shallowReactive<Theme[]>(host.themes?.registered ?? []);

  const saved = ref(Plugin.storage.get<string>("theme", DEFAULT_ID) ?? DEFAULT_ID);
  const custom = ref<Customisation>(sanitize(Plugin.storage.get("custom", NO_CUSTOMISATION)));
  const known = new Set(Plugin.storage.get<string[]>("known", []) ?? []);

  /** What's on the screen right now: `saved`, or what's being previewed. */
  const current = ref(DEFAULT_ID);
  /** The built-in look in use; null while a theme plugin has the app. */
  const builtin = ref<Preset | null | undefined>(null);

  let attached = false;
  let style: HTMLStyleElement | null = null;
  let stops: WatchStopHandle[] = [];
  let queue: Promise<unknown> = Promise.resolve();

  const builtins: Theme[] = [
    {
      id: DEFAULT_ID,
      name: "Noctis",
      description: "The colours from Settings → Appearance",
      // The app's scheme, not the live tokens: those are whatever theme is on right now.
      get preview() {
        const scheme = schemeStyle(activeHue.value, isDark.value);
        return {
          background: scheme["--md-sys-color-surface"],
          surface: scheme["--md-sys-color-surface-container-high"],
          accent: scheme["--md-sys-color-primary"],
          text: scheme["--md-sys-color-on-surface"],
        };
      },
      apply() {
        builtin.value = null;
      },
      remove() {
        builtin.value = undefined;
      },
    },
    ...PRESETS.map((preset): Theme => ({
      id: preset.id,
      name: preset.name,
      description: preset.description,
      get preview() {
        const palette = isDark.value ? preset.dark : preset.light;
        return {
          background: palette.surface,
          surface: palette.high,
          accent: palette.primary,
          text: palette.text,
        };
      },
      apply() {
        builtin.value = preset;
      },
      remove() {
        builtin.value = undefined;
      },
    })),
  ];

  const allThemes = computed(() => [...builtins, ...registered]);
  const find = (id: string) => allThemes.value.find(theme => theme.id === id);
  const isBuiltin = computed(() => builtins.some(theme => theme.id === current.value));
  const pending = computed(() => current.value !== (find(saved.value) ? saved.value : DEFAULT_ID));

  /** One theme's `remove` and the next one's `apply` never overlap, however fast the taps. */
  function show(id: string) {
    queue = queue.then(() => swap(id));
    return queue;
  }

  async function swap(id: string) {
    const next = find(id) ?? find(DEFAULT_ID)!;
    const previous = find(current.value);
    try {
      if (previous && previous.id !== next.id) await previous.remove();
      // A theme plugin that leaves these alone must not inherit the last theme's.
      if (!builtins.includes(next)) resetChrome();
      current.value = next.id;
      await next.apply();
    } catch (error) {
      Plugin.error(`Theme "${next.name}" failed:`, error);
      Noctis.libs.snackbar.notify(
        `${next.name} failed to apply. The Themes plugin's log has details.`,
      );
      current.value = DEFAULT_ID;
      await find(DEFAULT_ID)!.apply();
    }
  }

  function keep() {
    saved.value = current.value;
    Plugin.storage.set("theme", saved.value);
  }

  const cancel = () => show(saved.value);

  function setCustom(change: Partial<Customisation>) {
    custom.value = { ...custom.value, ...change };
    Plugin.storage.set("custom", custom.value);
  }

  const api: Host["themes"] = {
    registered,
    get list() {
      return allThemes.value;
    },
    register(theme) {
      const existing = registered.findIndex(item => item.id === theme.id);
      if (existing === -1) registered.push(theme);
      else registered.splice(existing, 1, theme);
      // A theme enabled for the first time is what the user just asked for.
      if (!known.has(theme.id)) {
        known.add(theme.id);
        Plugin.storage.set("known", [...known]);
        saved.value = theme.id;
        Plugin.storage.set("theme", saved.value);
      }
      if (attached && saved.value === theme.id) void show(theme.id);
    },
    unregister(id) {
      const index = registered.findIndex(item => item.id === id);
      if (index === -1) return;
      const theme = registered[index];
      const wasOn = current.value === id;
      queue = queue.then(async () => {
        if (wasOn) await theme.remove();
      });
      registered.splice(index, 1);
      if (wasOn) {
        current.value = "";
        void show(DEFAULT_ID);
      }
    },
  };
  host.themes = api;

  /** Back to what the app itself would show (it writes its scheme inline on <html>). */
  function resetChrome() {
    const surface = root.style.getPropertyValue("--md-sys-color-surface").trim();
    if (surface)
      document.querySelector('meta[name="theme-color"]')?.setAttribute("content", surface);
    if (native)
      StatusBar.setStyle({ style: isDark.value ? Style.Dark : Style.Light }).catch(() => {});
  }

  function syncChrome() {
    if (builtin.value === undefined) return; // A theme plugin has these.
    const surface =
      surfaceOf(builtin.value, custom.value, isDark.value) ??
      getComputedStyle(root).getPropertyValue("--md-sys-color-surface").trim();
    if (surface)
      document.querySelector('meta[name="theme-color"]')?.setAttribute("content", surface);
    if (native) {
      const lightGlyphs = /^#[0-9a-f]{6}$/i.test(surface) ? isDarkColor(surface) : isDark.value;
      StatusBar.setStyle({ style: lightGlyphs ? Style.Dark : Style.Light }).catch(() => {});
    }
  }

  const ThemeCard = defineComponent({
    props: { theme: { type: Object as () => Theme, required: true } },
    setup(props) {
      return () => {
        const { theme } = props;
        const { preview } = theme;
        const active = current.value === theme.id;
        return h(
          "button",
          {
            class: "themes-card",
            type: "button",
            "aria-pressed": active,
            onClick: () => void show(theme.id),
          },
          [
            h(
              "span",
              {
                class: "themes-art",
                style: { background: preview.background, color: preview.text },
              },
              [
                h("span", { class: "themes-art-title" }),
                h("span", { class: "themes-art-row", style: { background: preview.surface } }, [
                  h("span", { class: "themes-art-dot", style: { background: preview.accent } }),
                  h("span", { class: "themes-art-line" }),
                ]),
                h("span", { class: "themes-art-row", style: { background: preview.surface } }, [
                  h("span", { class: "themes-art-dot", style: { background: preview.accent } }),
                  h("span", { class: "themes-art-line" }),
                ]),
                active
                  ? h(Noctis.C.MIcon, { class: "themes-art-check", name: "check", size: 18 })
                  : null,
              ],
            ),
            h("span", { class: "themes-name" }, theme.name),
            theme.description
              ? h("span", { class: "themes-description" }, theme.description)
              : null,
          ],
        );
      };
    },
  });

  const Picker = defineComponent({
    setup() {
      // Leaving the page is a "no": only "Keep" makes a preview stick.
      onBeforeUnmount(() => {
        if (pending.value) void cancel();
      });
      return () => {
        const theme = find(current.value);
        return h("div", { class: "themes-picker" }, [
          h(
            "div",
            { class: "themes-grid" },
            allThemes.value.map(item => h(ThemeCard, { key: item.id, theme: item })),
          ),
          pending.value
            ? h("div", { class: "themes-confirm" }, [
                h("span", { class: "themes-confirm-text" }, `Previewing ${theme?.name ?? ""}`),
                h(
                  "button",
                  { class: "themes-button", type: "button", onClick: () => void cancel() },
                  "Cancel",
                ),
                h(
                  "button",
                  { class: "themes-button themes-button-primary", type: "button", onClick: keep },
                  "Keep",
                ),
              ])
            : null,
        ]);
      };
    },
  });

  /** A row with the native colour chooser and a way back to "not set". */
  const ColorRow = defineComponent({
    props: {
      title: { type: String, required: true },
      field: { type: String as () => "accent" | "background", required: true },
      fallback: { type: String, required: true },
    },
    setup(props) {
      return () => {
        const value = custom.value[props.field];
        return h("div", { class: "themes-color-row" }, [
          h("span", { class: "themes-color-text" }, [
            h("span", { class: "themes-name" }, props.title),
            h("span", { class: "themes-description" }, value || "From the theme"),
          ]),
          value
            ? h(
                "button",
                {
                  class: "themes-button",
                  type: "button",
                  onClick: () => setCustom({ [props.field]: "" }),
                },
                "Clear",
              )
            : null,
          h("input", {
            class: "themes-color-input",
            type: "color",
            "aria-label": props.title,
            value: value || props.fallback,
            onInput: (event: Event) =>
              setCustom({ [props.field]: (event.target as HTMLInputElement).value.toLowerCase() }),
          }),
        ]);
      };
    },
  });

  const blocks = [
    { id: "picker", type: "component" as const, component: Picker },
    {
      id: "theme-settings",
      type: "group" as const,
      rows: [
        {
          id: "theme-settings",
          icon: "tune",
          get title() {
            return `${find(current.value)?.name ?? "Theme"} settings`;
          },
          chevron: true,
          onClick() {
            const page = find(current.value)?.section;
            if (page) void Noctis.libs.navigation.navigate({ name: "settings-page", page });
          },
        },
      ],
      get hidden() {
        return !find(current.value)?.section;
      },
    },
    {
      id: "custom-header",
      type: "header" as const,
      title: "Customise",
      get hidden() {
        return !isBuiltin.value;
      },
    },
    {
      id: "colours",
      type: "component" as const,
      component: defineComponent(
        () => () =>
          h("div", { class: "settings-group" }, [
            h(ColorRow, { title: "Accent", field: "accent", fallback: "#b388eb" }),
            h(ColorRow, { title: "Background", field: "background", fallback: "#141218" }),
          ]),
      ),
      get hidden() {
        return !isBuiltin.value;
      },
    },
    group(
      "shape",
      [
        {
          id: "corners",
          icon: "grid",
          title: "Corners",
          select: {
            options: Object.entries(CORNERS).map(([value, { label }]) => ({ value, label })),
            get value() {
              return custom.value.corners;
            },
            set(value: string) {
              setCustom({ corners: value });
            },
          },
        },
        {
          id: "flat",
          icon: "contrast",
          title: "No shadows",
          toggle: {
            get value() {
              return custom.value.flat;
            },
            set(value: boolean) {
              setCustom({ flat: value });
            },
          },
        },
        {
          id: "font",
          icon: "edit",
          title: "Font",
          select: {
            options: FONTS,
            get value() {
              return custom.value.font;
            },
            set(value: string) {
              setCustom({ font: value });
            },
            custom: {
              title: "Font name",
              description: "A font installed on this device",
              placeholder: "Inter",
              label: (value: string) => value,
              parse: (text: string) => (isFont(text) ? text : null),
            },
          },
        },
        {
          id: "reset",
          icon: "refresh",
          title: "Reset customisation",
          get disabled() {
            return JSON.stringify(custom.value) === JSON.stringify(NO_CUSTOMISATION);
          },
          onClick() {
            setCustom(NO_CUSTOMISATION);
          },
        },
      ],
      {
        get hidden() {
          return !isBuiltin.value;
        },
      },
    ),
    {
      id: "custom-note",
      type: "note" as const,
      text: "Customisation applies to Noctis and the built-in themes. Theme plugins have settings of their own.",
    },
  ];

  /** Under Appearance too, where people look for it first. */
  const appearanceLink = group("themes-link", [
    {
      id: "themes",
      icon: "palette",
      title: "Theme",
      get value() {
        return find(saved.value)?.name ?? "Noctis";
      },
      chevron: true,
      onClick() {
        void Noctis.libs.navigation.navigate({ name: "settings-page", page: SECTION.id });
      },
    },
  ]);

  function attach() {
    attached = true;
    style = document.createElement("style");
    style.dataset.plugin = Plugin.id;
    document.head.append(style);
    const ui = document.createElement("style");
    ui.dataset.plugin = Plugin.id;
    ui.textContent = uiCss;
    document.head.append(ui);

    stops = [
      watch(
        [builtin, custom],
        () => {
          if (style)
            style.textContent =
              builtin.value === undefined ? "" : renderCss(builtin.value, custom.value);
        },
        { immediate: true },
      ),
      // After the app's own effect, which writes both of these whenever its scheme changes.
      watch([builtin, custom, isDark, activeHue, pureBlack], syncChrome, {
        immediate: true,
        flush: "post",
      }),
    ];

    Plugin.defineSection(SECTION, blocks);
    Noctis.Rows.appearance?.unshift(appearanceLink);
    void show(find(saved.value) ? saved.value : DEFAULT_ID);
    stopUi = () => ui.remove();
  }

  function detach() {
    attached = false;
    for (const stop of stops) stop();
    stops = [];
    const previous = find(current.value);
    queue = queue.then(() => previous?.remove());
    current.value = DEFAULT_ID;
    builtin.value = null;
    Plugin.removeSection(SECTION.id);
    const appearance = Noctis.Rows.appearance;
    const link = appearance?.indexOf(appearanceLink) ?? -1;
    if (link !== -1) appearance.splice(link, 1);
    style?.remove();
    style = null;
    stopUi();
    stopUi = () => {};
    resetChrome();
  }

  Plugin.subscribe("lifecycle::disable", detach);
  Plugin.subscribe("lifecycle::dirty-enable", attach);
  attach();
  Plugin.log("Ready. Pick a theme in Settings → Themes.");
}
