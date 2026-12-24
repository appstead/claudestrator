// The colours of the dashboard page, in every host the same: the `claudestrator.colors`,
// `claudestrator.themeColor`, `claudestrator.buttonColor` and `claudestrator.theme` settings; the palettes are in
// page/app.css.

/**
 * `plum`: greys with a touch of violet, the design's own. `midnight`: deep blue with green buttons. `graphite`: neutral
 * greys. `slate`: cool ones. `warm`: warm ones. `editor`: the editor's own theme.
 * `custom`: greys made of a colour you pick (`claudestrator.themeColor`).
 */
type PageColors = 'plum' | 'midnight' | 'graphite' | 'slate' | 'warm' | 'editor' | 'custom';
const PAGE_COLORS: readonly PageColors[] = ['plum', 'midnight', 'graphite', 'slate', 'warm', 'editor', 'custom'];

/**
 * Dark or light: `auto`, as the editor's theme is (the system's, in the desktop app); `system`, the system's under any
 * editor theme; or one of them always. With the editor's own colours it is the editor's; so is high contrast always.
 */
type PageTheme = 'auto' | 'system' | 'dark' | 'light';
const PAGE_THEMES: readonly PageTheme[] = ['auto', 'system', 'dark', 'light'];
const pageTheme = (v: unknown): PageTheme => PAGE_THEMES.find((t) => t === v) ?? DEFAULT_LOOK.theme;

/** How the page looks until you choose: the defaults of the four settings (vscode/package.json; LOOK in page/app.ts). */
const DEFAULT_LOOK = { colors: 'plum', themeColor: '#49629c', buttonColor: '', theme: 'auto' } as const;

/** The setting as stored, as one of its values; anything else is the default. */
const pageColors = (v: unknown): PageColors => PAGE_COLORS.find((c) => c === v) ?? DEFAULT_LOOK.colors;

const THEME_COLOR = /^#[0-9a-f]{6}$/i;

/** The setting as stored: a hex; anything else is the default. */
const themeColor = (v: unknown): string => (typeof v === 'string' && THEME_COLOR.test(v) ? v.toLowerCase() : DEFAULT_LOOK.themeColor);

/** What `claudestrator.buttonColor` holds: a colour of your own for the buttons, or empty for the palette's. */
const BUTTON_COLOR = /^(#[0-9a-f]{6})?$/i;

/** The setting as stored: a hex, or empty; anything else is the default. */
const buttonColor = (v: unknown): string => (typeof v === 'string' && BUTTON_COLOR.test(v) ? v.toLowerCase() : DEFAULT_LOOK.buttonColor);

export type { PageColors, PageTheme };
export { BUTTON_COLOR, DEFAULT_LOOK, PAGE_COLORS, PAGE_THEMES, THEME_COLOR, buttonColor, pageColors, pageTheme, themeColor };
