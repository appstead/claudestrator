// Start: which Claude account the agents run under, as a browser's profile picker asks whose it is. The desktop app
// opens on it (Claudestrator → Switch Account… brings it back); the first time there is only the tile that adds an account.
// An account is a Claude Code config folder (~/.claude, ~/.claude-*), or several signed in to one email: one tile.
// Adding one makes a new folder and signs in to it in a terminal. A tile can get a short name (an alias), be signed
// out of and removed, and swap places with another (drag it onto it, or Alt+← →); the host keeps all of that.

interface StartView extends View {
  data: Rpc['accounts']['result'] | null;
  /** The key of the tile you picked; null: the one in use. */
  picked: string | null;
  /** Whether the app passes this screen by from now on, in this workspace. */
  keep: boolean;
  /** The key of the tile whose alias is being written, or null. */
  editing: string | null;
  load(): Promise<void>;
  render(): void;
}

// Merged into the Views of globals.d.ts: the compiler sees `views.start` as a StartView.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
interface Views {
  start: StartView;
}

interface SwappedArgs {
  keys: readonly string[];
  a: string;
  b: string;
}

(function () {
  const { call, attempt, icon, esc, $, $$, views, go, patch, LOGO, accountKey, tilde, meter, resetIn } = window.CS;

  const ALIAS_MAX = 40;

  /** A Claude account, which may be signed in to in more than one config folder (~/.claude and ~/.claude-work). */
  interface AccountTile {
    key: string;
    /** Its email, else its folder's label. */
    name: string;
    alias: string | undefined;
    /** The folder the agents work under when the tile is picked. */
    dir: string;
    dirs: string[];
    current: boolean;
    loggedIn: boolean | undefined;
    plan: string | undefined;
    /** Its limits as last seen; undefined when nothing ran under it here. */
    limits: StoredLimits | undefined;
  }

  /**
   * One tile per account: the folders of one email together; a folder whose email is not known yet is a tile of its
   * own. A tile works under the folder in use now, else one signed in to, else the first.
   */
  function tilesOf(entries: readonly AccountEntry[], aliases: Readonly<Record<string, string>>, limits: Readonly<Record<string, StoredLimits>>): AccountTile[] {
    const groups = new Map<string, AccountEntry[]>();
    for (const e of entries) {
      const key = accountKey(e);
      groups.set(key, [...(groups.get(key) ?? []), e]);
    }
    return [...groups].map(([key, list]) => {
      const pick = list.find((e) => e.current) ?? list.find((e) => e.loggedIn) ?? list[0]!;
      return { key, name: pick.email || pick.label, alias: aliases[key] || undefined, dir: pick.dir, dirs: list.map((e) => e.dir), current: list.some((e) => e.current), loggedIn: pick.loggedIn, plan: list.find((e) => e.plan)?.plan, limits: list.map((e) => limits[e.dir]).sort((a, b) => (b?.at ?? 0) - (a?.at ?? 0))[0] };
    });
  }

  /** The tiles in the order you put them (`order`, their keys); tiles it does not name follow, as they came. */
  function ordered(tiles: AccountTile[], order: readonly string[]): AccountTile[] {
    const at = (t: AccountTile) => {
      const i = order.indexOf(t.key);
      return i === -1 ? order.length : i;
    };
    return tiles.map((t, i) => ({ t, i })).sort((a, b) => at(a.t) - at(b.t) || a.i - b.i).map((x) => x.t);
  }

  /** `keys` with the two named swapped. */
  function swapped({ keys, a, b }: SwappedArgs): string[] {
    const i = keys.indexOf(a);
    const j = keys.indexOf(b);
    if (i === -1 || j === -1 || i === j) return [...keys];
    const out = [...keys];
    [out[i], out[j]] = [out[j]!, out[i]!];
    return out;
  }

  /** The tiles as they show now, in order. */
  const shown = (d: Rpc['accounts']['result']) => ordered(tilesOf(d.accounts, d.aliases, d.limits), d.order);
  const tileByKey = (key: string | undefined) => {
    const d = views.start.data;
    return d && key ? shown(d).find((t) => t.key === key) : undefined;
  };

  /** The tile Continue takes: the one you picked, else the one in use, else the first. */
  const chosen = (d: Rpc['accounts']['result']): AccountTile | undefined => {
    const tiles = shown(d);
    return tiles.find((t) => t.key === views.start.picked) ?? tiles.find((t) => t.current) ?? tiles[0];
  };

  /** Puts the tiles in this order, at once on the page, and has the host keep it. */
  function arrange(keys: string[]) {
    const v = views.start;
    if (!v.data) return;
    v.data = { ...v.data, order: keys };
    v.render();
    void attempt('setAccountOrder', { order: keys }, null);
  }

  /** The account tile an event happened in (not the add tile, which stays last). */
  const tileOf = (target: EventTarget | null) => (target instanceof Element ? target.closest<HTMLElement>('.acc-tile[data-key]') : null);

  /** Drag a tile onto another to swap them; Alt+← → swaps the focused one with its neighbour; Esc leaves an alias. */
  function listen(region: HTMLElement) {
    let dragged: string | null = null;
    const clear = () => $$('.acc-tile.drop-target, .acc-tile.dragging', region).forEach((t) => t.classList.remove('drop-target', 'dragging'));
    region.addEventListener('dragstart', (e) => {
      const t = tileOf(e.target);
      if (!t || !e.dataTransfer) return;
      dragged = t.dataset.key!;
      t.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', dragged);
    });
    region.addEventListener('dragover', (e) => {
      const t = tileOf(e.target);
      if (!dragged || !t || t.dataset.key === dragged) return;
      e.preventDefault();
      if (!t.classList.contains('drop-target')) {
        $$('.acc-tile.drop-target', region).forEach((x) => x.classList.remove('drop-target'));
        t.classList.add('drop-target');
      }
    });
    region.addEventListener('drop', (e) => {
      const t = tileOf(e.target);
      const d = views.start.data;
      if (!dragged || !t || !d) return;
      e.preventDefault();
      const from = dragged;
      dragged = null;
      clear();
      arrange(swapped({ keys: shown(d).map((x) => x.key), a: from, b: t.dataset.key! }));
    });
    region.addEventListener('dragend', () => {
      dragged = null;
      clear();
    });
    region.addEventListener('keydown', (e) => {
      const v = views.start;
      if (e.key === 'Escape' && v.editing) {
        v.editing = null;
        v.render();
        return;
      }
      if (!e.altKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
      const t = tileOf(e.target);
      const d = v.data;
      if (!t || !d) return;
      const keys = shown(d).map((x) => x.key);
      const other = keys[keys.indexOf(t.dataset.key!) + (e.key === 'ArrowLeft' ? -1 : 1)];
      if (!other) return;
      e.preventDefault();
      // The tile keeps the focus as it moves: patch finds it again by its folder.
      arrange(swapped({ keys, a: t.dataset.key!, b: other }));
    });
  }

  function accountTile(a: AccountTile, { editing, on }: { editing: boolean; on: boolean }) {
    const shownName = a.alias || a.name;
    const avatar = `<span class="acc-avatar" aria-hidden="true">${esc(shownName.charAt(0).toUpperCase())}</span>`;
    if (editing) {
      return `<div class="acc-tile editing" data-key="${esc(a.key)}">
        <div class="acc-main">
          ${avatar}
          <input class="input sm acc-alias" data-change="start-alias" data-key="${esc(a.key)}" value="${esc(a.alias || '')}" placeholder="${esc(a.name.split('@')[0] || 'Alias')}" maxlength="${ALIAS_MAX}" aria-label="A short name for ${esc(a.name)}">
          <span class="acc-meta wrap">Enter to keep · Esc to leave</span>
        </div>
      </div>`;
    }
    const more = a.dirs.length > 1 ? ` +${a.dirs.length - 1}` : '';
    const who = [a.plan ? a.plan[0]!.toUpperCase() + a.plan.slice(1) : '', a.alias ? a.name : `${tilde(a.dir)}${more}`].filter(Boolean).join(', ');
    const row = (label: string, w: LimitWindow | undefined) => (w ? `<span class="acc-limit"><span>${label}</span>${meter(w.pct)}<span>${w.pct}%</span></span>` : '');
    const resets = a.limits?.fiveHour?.resetsAt;
    const use = a.loggedIn === false
      ? '<span class="acc-state warn">Signed out</span><span class="acc-meta wrap">Continue signs you in first.</span>'
      : a.limits && (a.limits.fiveHour || a.limits.sevenDay)
        ? `${row('Session', a.limits.fiveHour)}${row('Week', a.limits.sevenDay)}${resets ? `<span class="acc-meta">Session resets in ${resetIn(resets)}</span>` : ''}`
        : '<span class="acc-meta wrap">Its limits show once agents run under it.</span>';
    const title = [a.name, ...a.dirs.map((d) => `${d}${d === a.dir ? ' (used)' : ''}`), 'Drag onto another to swap them, or Alt+← →'].join('\n');
    return `<div class="acc-tile ${on ? 'on' : ''}" data-key="${esc(a.key)}" draggable="true">
      <button class="acc-main" data-action="start-pick" data-key="${esc(a.key)}" aria-pressed="${on}" title="${esc(title)}">
        ${avatar}
        <span class="acc-name">${esc(shownName)}</span>
        <span class="acc-meta">${esc(who)}</span>
        <span class="acc-use">${use}</span>
      </button>
      <span class="menu-wrap acc-tools"><button class="icon-btn" data-action="eff-menu" aria-haspopup="menu" aria-label="More for ${esc(a.name)}" title="More">${icon('dots')}</button>
        <div class="menu" role="menu">
          <button data-action="start-rename" data-key="${esc(a.key)}">${icon('edit')}${a.alias ? 'Rename' : 'Give it a short name'}</button>
          <button class="danger" data-action="start-remove" data-key="${esc(a.key)}">${icon('trash')}Sign out and remove</button>
        </div></span>
    </div>`;
  }

  function addTile(signingIn: boolean, alone: boolean) {
    if (signingIn) {
      return `<div class="acc-tile pending" role="status">
        <span class="acc-avatar" aria-hidden="true"><span class="spinner"></span></span>
        <span class="acc-name">Signing in…</span>
        <span class="acc-meta wrap">Finish in the terminal window that opened</span>
        <button class="btn ghost sm" data-action="start-cancel">Cancel</button>
      </div>`;
    }
    return `<button class="acc-tile add ${alone ? 'alone' : ''}" data-action="start-add">
      ${icon('plus')}
      <span>Add an account</span>
    </button>`;
  }

  views.start = {
    data: null,
    editing: null,
    picked: null,
    keep: true,
    async enter(route) {
      this.editing = null;
      this.picked = null;
      $('#view')!.innerHTML = `<div class="start" data-region="start"><div class="loading"><div class="spinner"></div></div></div>`;
      listen($('[data-region="start"]')!);
      const data = await call('accounts');
      // You had it remember the account here, and it can be worked under: nothing to ask.
      if (route.launch && data.kept && data.accounts.some((a) => a.current && a.loggedIn !== false)) return go({ name: 'home' });
      this.data = data;
      this.keep = data.kept || Boolean(route.launch);
      this.render();
      // Whether each account is signed in is known once Claude Code was found (the checks run when first needed);
      // the tiles say so as soon as they are done, and again when the sign-in states come in (a `changed`).
      void call('health', {}).then(() => this.load(), () => undefined);
    },
    async load() {
      this.data = await call('accounts');
      this.render();
    },
    // A sign-in that ended, an account checked again: the tiles say so.
    refresh() {
      return this.load();
    },
    render() {
      const d = this.data;
      if (!d) return;
      const first = !d.accounts.length;
      const pick = chosen(d);
      patch(
        'start',
        `${first ? '' : `<button class="btn ghost sm start-back" data-action="go-home" title="Back, under the account in use">${icon('back')}Back</button>`}
        <span class="logo start-logo">${LOGO}</span>
        <h1>${first ? 'Welcome to Claudestrator' : 'Who is working today?'}</h1>
        <p class="start-sub">${first ? 'Sign in to a Claude account to start. Agents work under it.' : 'Agents use the account you pick. You can switch at any time.'}</p>
        <div class="start-tiles">${shown(d).map((t) => accountTile(t, { editing: t.key === this.editing, on: t === pick || t.key === pick?.key })).join('')}${addTile(d.signingIn, first)}</div>
        ${pick ? `<button class="btn primary lg start-go" data-action="start-go">Continue as ${esc(pick.alias || pick.name)}</button>
        <label class="start-keep"><input type="checkbox" class="tick" data-change="start-keep" ${this.keep ? 'checked' : ''}><span>Remember for this workspace</span></label>` : ''}`
      );
    },
    actions: {
      'start-pick': (el) => {
        views.start.picked = el.dataset.key ?? null;
        views.start.render();
      },
      // A signed-in account: work under it. A signed-out one is signed in to first, here.
      'start-go': async () => {
        const v = views.start;
        const tile = v.data && chosen(v.data);
        if (!tile) return;
        if ((await attempt('setAccount', { dir: tile.dir, keep: v.keep })) === undefined) return;
        if (tile.loggedIn === false) {
          await attempt('claudeLogin');
          return v.load();
        }
        return go({ name: 'home' });
      },
      'start-rename': (el) => {
        const v = views.start;
        v.editing = el.dataset.key ?? null;
        v.render();
        const input = $<HTMLInputElement>('.acc-alias');
        if (input) {
          input.focus();
          input.select();
        }
      },
      // The host asks you first (Claude Code signs out in the account's folders); the tile goes once it did.
      'start-remove': async (el) => {
        const tile = tileByKey(el.dataset.key);
        if (!tile) return;
        const r = await attempt('removeAccount', { dirs: tile.dirs }, null);
        if (r && r.removed) await views.start.load();
      },
      'start-add': async () => {
        await attempt('addAccount');
        return views.start.load();
      },
      'start-cancel': async () => {
        await attempt('cancelClaudeLogin');
        return views.start.load();
      },
    },
    changes: {
      'start-keep': (el) => {
        views.start.keep = el.checked;
      },
      // Enter (or leaving the field) keeps the alias; an empty one takes it off.
      'start-alias': (el) => {
        const v = views.start;
        const key = el.dataset.key;
        if (!v.data || !key || v.editing !== key) return;
        const alias = el.value.trim().slice(0, ALIAS_MAX);
        const { [key]: _old, ...rest } = v.data.aliases;
        v.data = { ...v.data, aliases: alias ? { ...rest, [key]: alias } : rest };
        v.editing = null;
        v.render();
        void attempt('setAccountAlias', { key, alias }, null);
      },
    },
  };
})();
