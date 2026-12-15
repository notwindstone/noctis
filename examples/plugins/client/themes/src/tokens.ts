/**
 * Turns palettes and the user's customisation into CSS. No app imports, so `bun test` can
 * run it. Everything comes down to the tokens main.css is written against.
 */

export interface Palette {
  primary: string;
  onPrimary: string;
  tertiary: string;
  error: string;
  surface: string;
  lowest: string;
  low: string;
  container: string;
  high: string;
  highest: string;
  text: string;
  subtext: string;
  outline: string;
}

export interface Preset {
  id: string;
  name: string;
  description: string;
  dark: Palette;
  light: Palette;
}

export interface Customisation {
  accent: string;
  background: string;
  corners: string;
  flat: boolean;
  font: string;
}

export const NO_CUSTOMISATION: Customisation = {
  accent: "",
  background: "",
  corners: "default",
  flat: false,
  font: "",
};

export const CORNERS: Record<
  string,
  { label: string; radii?: [number, number, number, number, number] }
> = {
  default: { label: "Default" },
  square: { label: "Square", radii: [0, 0, 0, 0, 0] },
  small: { label: "Small", radii: [2, 4, 6, 8, 12] },
  large: { label: "Large", radii: [8, 14, 20, 24, 36] },
};

export const isHex = (value: unknown): value is string =>
  typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);

/** Font names only: the value ends up in a stylesheet, so nothing that could close the rule. */
export const isFont = (value: unknown): value is string =>
  typeof value === "string" && /^[\w\s,'"-]{1,120}$/.test(value);

/** Stored values may be from an older version or edited by hand; keep only what's usable. */
export function sanitize(value: unknown): Customisation {
  const stored = (
    typeof value === "object" && value !== null ? value : {}
  ) as Partial<Customisation>;
  return {
    accent: isHex(stored.accent) ? stored.accent : "",
    background: isHex(stored.background) ? stored.background : "",
    corners:
      typeof stored.corners === "string" && Object.hasOwn(CORNERS, stored.corners)
        ? stored.corners
        : "default",
    flat: stored.flat === true,
    font: isFont(stored.font) ? stored.font : "",
  };
}

export function isDarkColor(hex: string): boolean {
  const value = Number.parseInt(hex.slice(1), 16);
  const channel = (shift: number) => {
    const c = ((value >> shift) & 255) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(16) + 0.7152 * channel(8) + 0.0722 * channel(0) < 0.18;
}

const onColor = (hex: string) => (isDarkColor(hex) ? "#ffffff" : "#111111");
const mix = (color: string, percent: number, other: string) =>
  `color-mix(in srgb, ${color} ${percent}%, ${other})`;

function paletteTokens(palette: Palette): Record<string, string> {
  return {
    primary: palette.primary,
    "on-primary": palette.onPrimary,
    "primary-container": mix(palette.primary, 24, palette.surface),
    "on-primary-container": palette.text,
    "inverse-primary": palette.primary,
    secondary: palette.subtext,
    "on-secondary": palette.surface,
    "secondary-container": mix(palette.primary, 16, palette.container),
    "on-secondary-container": palette.text,
    tertiary: palette.tertiary,
    "on-tertiary": palette.surface,
    "tertiary-container": mix(palette.tertiary, 24, palette.surface),
    "on-tertiary-container": palette.text,
    error: palette.error,
    "on-error": palette.surface,
    "error-container": mix(palette.error, 24, palette.surface),
    "on-error-container": palette.text,
    background: palette.surface,
    "on-background": palette.text,
    surface: palette.surface,
    "on-surface": palette.text,
    "surface-variant": palette.high,
    "on-surface-variant": palette.subtext,
    "surface-dim": palette.surface,
    "surface-bright": palette.highest,
    "surface-container-lowest": palette.lowest,
    "surface-container-low": palette.low,
    "surface-container": palette.container,
    "surface-container-high": palette.high,
    "surface-container-highest": palette.highest,
    outline: palette.outline,
    "outline-variant": palette.highest,
    "inverse-surface": palette.text,
    "inverse-on-surface": palette.surface,
  };
}

function accentTokens(accent: string, surface: string): Record<string, string> {
  return {
    primary: accent,
    "on-primary": onColor(accent),
    "primary-container": mix(accent, 24, surface),
    "secondary-container": mix(accent, 16, surface),
    "inverse-primary": accent,
  };
}

function backgroundTokens(background: string): Record<string, string> {
  const dark = isDarkColor(background);
  const text = dark ? "#f2f2f2" : "#1a1a1a";
  const toward = (percent: number) => mix(text, percent, background);
  return {
    background,
    surface: background,
    "surface-dim": background,
    "surface-bright": toward(22),
    "surface-container-lowest": mix("#000000", dark ? 20 : 0, background),
    "surface-container-low": toward(4),
    "surface-container": toward(7),
    "surface-container-high": toward(11),
    "surface-container-highest": toward(16),
    "surface-variant": toward(11),
    "on-background": text,
    "on-surface": text,
    "on-surface-variant": toward(70),
    outline: toward(45),
    "outline-variant": toward(18),
    "inverse-surface": text,
    "inverse-on-surface": background,
  };
}

function declarations(tokens: Record<string, string>): string {
  return Object.entries(tokens)
    .map(([name, value]) => `  --md-sys-color-${name}: ${value} !important;`)
    .join("\n");
}

/**
 * The app writes its scheme inline: on <html>, and on the player, album and artist pages for
 * their artwork colours. `!important` beats those, but only on the element itself, so the
 * tinted elements have to be named too or they'd keep Material colours inside a theme.
 */
function colourRule(scope: string, tokens: Record<string, string>): string {
  return `${scope}, ${scope} [style*='--md-sys-color-surface'] {\n${declarations(tokens)}\n}\n${scope} { background: ${tokens.surface ?? "var(--md-sys-color-surface)"} !important; }`;
}

const DARK = "html[data-theme='dark']";
const LIGHT = "html[data-theme='light']";

/** The whole stylesheet for a preset (or plain Noctis, without one) plus the customisation. */
export function renderCss(preset: Preset | null, custom: Customisation): string {
  const rules: string[] = [];

  for (const [scope, palette] of [
    [DARK, preset?.dark],
    [LIGHT, preset?.light],
  ] as const) {
    const tokens = palette ? paletteTokens(palette) : {};
    if (custom.background) Object.assign(tokens, backgroundTokens(custom.background));
    if (custom.accent) {
      Object.assign(
        tokens,
        accentTokens(
          custom.accent,
          custom.background || palette?.surface || "var(--md-sys-color-surface)",
        ),
      );
    }
    if (Object.keys(tokens).length > 0) rules.push(colourRule(scope, tokens));
  }

  const radii = CORNERS[custom.corners]?.radii;
  if (radii) {
    const names = ["xs", "sm", "md", "lg", "xl"];
    rules.push(
      `html {\n${names.map((name, i) => `  --md-sys-shape-${name}: ${radii[i]}px !important;`).join("\n")}\n}`,
    );
  }
  if (custom.flat) {
    rules.push(
      `html {\n${[1, 2, 3, 4].map(level => `  --md-sys-elevation-${level}: none !important;`).join("\n")}\n}`,
    );
  }
  if (custom.font)
    rules.push(`body { font-family: ${custom.font}, system-ui, sans-serif !important; }`);

  return rules.join("\n");
}

/** Current solid background for the status bar and `theme-color`. */
export function surfaceOf(
  preset: Preset | null,
  custom: Customisation,
  dark: boolean,
): string | null {
  return custom.background || (preset ? (dark ? preset.dark : preset.light).surface : null);
}
