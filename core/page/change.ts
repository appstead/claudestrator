// What a push would send, as its question shows it: the files with what each adds and removes, and one file's change
// line by line. Apart from the page, so it is tested on its own. Exposes window.changes: { files, patch }.
(function () {
  const esc = window.escapeHtml;

  /** More lines of one file are not drawn: the combined diff in the editor has them. */
  const MAX_LINES = 1500;
  const STATE: Readonly<Record<ChangedFile['state'], string>> = { new: 'new file', changed: '', deleted: 'deleted', renamed: 'renamed' };

  const counts = ({ added, removed }: Pick<ChangedFile, 'added' | 'removed'>): string =>
    added === null || removed === null ? '<span class="muted">binary</span>' : `<span class="cf-add">+${added}</span><span class="cf-del">−${removed}</span>`;

  /** The files as a list, under their repo's branch where the change is in several; `open` is the one on screen. */
  function files({ changes, repos, open, icon }: ChangeFilesArgs): string {
    const row = (f: RepoFile) =>
      `<button class="cf-file${open && open.repo === f.repo && open.path === f.path ? ' on' : ''}" data-action="push-file" data-repo="${esc(f.repo)}" data-path="${esc(f.path)}" title="${esc(f.from ? `${f.from} → ${f.path}` : f.path)}">${icon('doc')}<span class="cf-name">${esc(f.path.split('/').pop())}</span><span class="cf-n">${counts(f)}</span></button>`;
    return repos
      .map((r) => {
        const mine = changes.filter((f) => f.repo === r.name);
        const head = repos.length > 1 ? `<h3>${icon('repo')}${esc(r.name)}<span class="muted small">→ ${esc(r.base)}</span></h3>` : '';
        return `<div class="cf-repo">${head}${mine.map(row).join('') || '<p class="muted small">No change</p>'}</div>`;
      })
      .join('');
  }

  interface Line {
    kind: 'add' | 'del' | 'same' | 'gap';
    n: number | null;
    text: string;
  }

  /** The lines of a patch, each with its number: in the file as it becomes, or as it was for one that goes. */
  function linesOf(patch: string): Line[] {
    const out: Line[] = [];
    let was = 0;
    let now = 0;
    let inside = false;
    for (const line of patch.replace(/\n$/, '').split('\n')) {
      const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/);
      if (hunk) {
        inside = true;
        was = Number(hunk[1]);
        now = Number(hunk[2]);
        // The first line of a file needs no word on what is above it.
        if (out.length || now > 1) out.push({ kind: 'gap', n: null, text: hunk[3]! });
      } else if (!inside || line.startsWith('\\')) continue;
      else if (line.startsWith('+')) out.push({ kind: 'add', n: now++, text: line.slice(1) });
      else if (line.startsWith('-')) out.push({ kind: 'del', n: was++, text: line.slice(1) });
      else {
        out.push({ kind: 'same', n: now++, text: line.slice(1) });
        was++;
      }
    }
    return out;
  }

  const MARK: Readonly<Record<Line['kind'], string>> = { add: '+', del: '−', same: '', gap: '' };

  /** One file's change. `patch` is not there while it is being read, and says why when it could not be. */
  function patch({ file, patch: p }: ChangePatchArgs): string {
    const head = `<header><code>${esc(file.path)}</code><span class="muted small">${esc(file.from ? `was ${file.from}` : STATE[file.state])}</span></header>`;
    const says = (text: string) => `<section class="cf-diff">${head}<p class="muted cf-says">${text}</p></section>`;
    if (!p) return says('Reading the change…');
    if ('error' in p) return says(esc(p.error));
    const lines = linesOf(p.patch);
    if (!lines.length) return says(file.added === null ? 'Not a text file: its change is not shown.' : file.from ? 'Only its name changes.' : 'No line changes.');
    const row = (l: Line) => `<div class="cf-line ${l.kind}"><span class="cf-no">${l.n ?? ''}</span><span class="cf-mark">${MARK[l.kind]}</span><span class="cf-text">${l.kind === 'gap' ? `⋯ ${esc(l.text)}` : esc(l.text)}</span></div>`;
    const more = p.cut || lines.length > MAX_LINES ? '<p class="muted cf-says">The rest is too long to show here: the combined diff has all of it.</p>' : '';
    return `<section class="cf-diff">${head}<div class="cf-lines"><div>${lines.slice(0, MAX_LINES).map(row).join('')}</div></div>${more}</section>`;
  }

  window.changes = { files, patch };
})();
