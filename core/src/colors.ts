// The colours of the dashboard page, in every host the same: the `claudestrator.colors`,
// `claudestrator.themeColor` and `claudestrator.buttonColor` settings. Dark or light follows
// the editor (or the system, in the desktop app) whichever is set; the palettes are in page/app.css.

/**
 * `graphite`: neutral greys. `slate`: cool ones. `warm`: warm ones. `editor`: the editor's own theme.
 * `custom`: greys made of a colour you pick (`claudestrator.themeColor`).
 */
type PageColors = 'graphite' | 'slate' | 'warm' | 'editor' | 'custom';
const PAGE_COLORS: readonly PageColors[] = ['graphite', 'slate', 'warm', 'editor', 'custom'];

/** The setting as stored, as one of its values; anything else is graphite. */
const pageColors = (v: unknown): PageColors => PAGE_COLORS.find((c) => c === v) ?? 'graphite';

const THEME_COLOR = /^#[0-9a-f]{6}$/i;
/** The colour `custom` starts from (the default of `claudestrator.themeColor`). */
const THEME_START = '#2f66e0';

/** The setting as stored: a hex; anything else is the one it starts from. */
const themeColor = (v: unknown): string => (typeof v === 'string' && THEME_COLOR.test(v) ? v.toLowerCase() : THEME_START);

/** What `claudestrator.buttonColor` holds: a colour of your own for the buttons, or nothing for the palette's. */
const BUTTON_COLOR = /^(#[0-9a-f]{6})?$/i;

/** The setting as stored: a hex, or empty; anything else is empty. */
const buttonColor = (v: unknown): string => (typeof v === 'string' && BUTTON_COLOR.test(v) ? v.toLowerCase() : '');

export type { PageColors };
export { BUTTON_COLOR, PAGE_COLORS, THEME_COLOR, buttonColor, pageColors, themeColor };
