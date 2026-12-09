// Narrowing what arrives as `unknown` (JSON from a file, a socket, a webview, Telegram): the checks every boundary uses.

/** A plain object: not null, not an array. Its fields are still `unknown`, each narrowed where it is read. */
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export { isRecord };
