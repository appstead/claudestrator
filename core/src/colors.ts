// The colours of the dashboard page, in every host the same: the `claudestrator.colors` setting. Dark or light follows
// the editor (or the system, in the desktop app) whichever is set; the palettes are in page/app.css.

/** `graphite`: neutral greys. `slate`: cool ones. `warm`: warm ones. `editor`: the editor's own theme. */
type PageColors = 'graphite' | 'slate' | 'warm' | 'editor';
const PAGE_COLORS: readonly PageColors[] = ['graphite', 'slate', 'warm', 'editor'];

/** The setting as stored, as one of its values; anything else is graphite. */
const pageColors = (v: unknown): PageColors => PAGE_COLORS.find((c) => c === v) ?? 'graphite';

export type { PageColors };
export { PAGE_COLORS, pageColors };
