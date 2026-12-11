/** The colours a theme's card in the picker is drawn with. */
export interface ThemePreview {
  background: string;
  surface: string;
  accent: string;
  text: string;
}

/**
 * A theme in the picker. Registering one doesn't turn it on: `apply` runs when it's chosen
 * (or being previewed) and `remove` when another one takes over, so both must be safe to
 * call repeatedly and `remove` must undo everything `apply` did.
 */
export interface Theme {
  id: string;
  name: string;
  description?: string;
  preview: ThemePreview;
  /** A settings section of the theme's own; the picker links to it while the theme is on. */
  section?: string;
  apply(): void | Promise<void>;
  remove(): void | Promise<void>;
}

/** `Noctis.themes`, for plugins that declare `"dependencies": { "themes": "^1.0.0" }`. */
export interface ThemesApi {
  readonly list: readonly Theme[];
  /** Adds the theme, or replaces the one with its id. */
  register(theme: Theme): void;
  /** Takes it out of the list (and turns it off if it's on), keeping the user's choice for when it returns. */
  unregister(id: string): void;
}
