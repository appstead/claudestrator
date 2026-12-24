// Phone & machines: the Telegram bot that brings what needs you to your phone (its token, the phone it answers, what it
// writes about, the way the dashboard reaches the phone) and your other machines, reached over ssh. Registers
// `views.phone` on window.CS (app.js).

/** The Phone & machines page. */
interface PhoneView extends View {
  s: SettingsData | null;
  /** Another token is being typed over the saved one. */
  changing: boolean;
  /** The machine whose fields are open: '' is a new one, null none. */
  editing: string | null;
  /** The machines whose tasks show. */
  open: Set<string>;
  load(): Promise<void>;
  render(): void;
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
interface Views {
  phone: PhoneView;
}

(function () {
  const { call, save, attempt, toast, icon, esc, $, plural, views, patch, clock, S, debounce, onScreen, machineTasks } = window.CS;
  const SECRET_STORE = window.__csHost === 'desktop' ? 'your system keychain' : "VS Code's secret storage";
  /** How soon the page looks again whether the code it shows was sent. */
  const PAIR_POLL_MS = 3000;

  // ---------- your phone ----------

  const NEWS: [PhoneNews, string][] = [
    ['needsYou', 'A task needs me'],
    ['finished', 'A task finishes'],
    ['permission', 'An agent asks to use a tool'],
    ['limit', 'A limit is almost used up'],
  ];

  const TUNNEL_LABEL: Record<TunnelChoice, string> = { cloudflared: 'Cloudflare tunnel', ngrok: 'ngrok', ssh: 'My own server, over SSH' };
  /** What each way needs before the phone reaches the dashboard. */
  const TUNNEL_NEEDS: Record<TunnelChoice, string> = {
    cloudflared: 'cloudflared must be installed (<code>brew install cloudflared</code>). It needs no account, and has a new address on each start.',
    ngrok: 'ngrok must be installed (<code>brew install ngrok</code>), up to date and signed in (<code>ngrok config add-authtoken</code>). On its free plan the phone shows ngrok\'s warning page the first time: tap Visit Site.',
    ssh: 'Your server must let <code>ssh</code> in with a key, and its web server must serve your address from the port below.',
  };

  /** Your own server, for the ssh tunnel: where ssh goes, the address, the port; and what to set up there once. */
  function serverFields(s: ServerTunnel) {
    const host = (() => {
      try {
        return new URL(s.url).host;
      } catch {
        return 'cs.example.com';
      }
    })();
    return `<div class="field-row three">
        <label class="field"><span>SSH host <span class="muted">user@host, or a Host of ~/.ssh/config</span></span><input id="tg-ssh-host" class="input mono" value="${esc(s.host)}" placeholder="root@203.0.113.5"></label>
        <label class="field"><span>Address</span><input id="tg-ssh-url" class="input mono" value="${esc(s.url)}" placeholder="https://cs.example.com"></label>
        <label class="field"><span>Port on the server</span><input id="tg-ssh-port" class="input mono" type="number" min="1024" max="65535" value="${s.port}"></label>
      </div>
      <div class="row"><button class="btn primary sm" data-action="tg-ssh-save">Save the server</button></div>
      <details class="ph-server" data-key="tg-server"><summary>What to set up on the server</summary>
      <p class="muted small">Claudestrator keeps <code>ssh -N -R 127.0.0.1:${s.port}:127.0.0.1:…</code> open to the server, and opens it again when it drops. ssh must let you in with a key, without a password: run <code>ssh ${esc(s.host || 'user@host')}</code> once in a terminal to accept the server's key. On the server, point the address's DNS at it, open ports 80 and 443, and let a web server with a certificate proxy the address to the port, e.g. Caddy (it gets the certificate itself):</p>
      <pre class="log small">${esc(`${host} {\n  reverse_proxy 127.0.0.1:${s.port}\n}`)}</pre>
      <p class="muted small">No domain? <code>&lt;your-ip-with-dashes&gt;.sslip.io</code> resolves to your server and gets a certificate too. The encryption ends on your server, so only you see what passes.</p></details>`;
  }

  /** What keeps the bot from working, or null. */
  function trouble(t: TelegramSettings, bot: string): string | null {
    if (t.state === 'rejected') return 'Telegram does not know the saved token: copy it again from @BotFather.';
    if (t.state === 'conflict') return `Something else polls ${bot} (another computer, or another program with its token), so Claudestrator does not.`;
    return null;
  }

  function phonePill(t: TelegramSettings, wrong: string | null) {
    if (!t.hasToken) return '';
    if (wrong) return `<span class="badge tone-error">${icon('circle-x')}Not working</span>`;
    return t.paired ? `<span class="badge tone-ok">${icon('circle-check')}Connected</span>` : `<span class="badge tone-warn">${icon('circle-alert')}No phone yet</span>`;
  }

  /** How the dashboard itself reaches the phone, once a phone is paired and this window runs the bot. */
  function appLine(t: TelegramSettings, bot: string) {
    if (!t.paired) return '';
    if (t.state === 'elsewhere') return `<p class="muted small">Another Claudestrator window or the background engine answers as ${esc(bot)} now.</p>`;
    if (t.state !== 'polling') return '';
    return t.app
      ? `<p class="muted small">The menu button of ${esc(bot)} opens this dashboard on the phone, and each message has an Open button.</p>`
      : '<p class="small ph-wrong">The dashboard does not reach the phone yet. What went wrong shows as a notice.</p>';
  }

  function phoneCard(t: TelegramSettings, changing: boolean) {
    const bot = t.bot ? `@${t.bot}` : 'your bot';
    const wrong = t.hasToken ? trouble(t, bot) : null;
    const typing = !t.hasToken || changing || t.state === 'rejected';
    const token = typing
      ? `<label class="field"><span>Bot token <span class="muted">kept in ${SECRET_STORE}</span></span><span class="ph-token"><input id="tg-token" class="input mono" type="password" placeholder="123456789:AAH…"><button class="btn primary sm" data-action="tg-save">Save</button></span></label>`
      : `<div class="field"><span>Bot</span><span class="input ph-bot"><span class="grow">${esc(bot)}</span><button class="link small" data-action="tg-change">Change</button></span></div>`;
    const news = NEWS.map(([id, text]) => `<label class="switch ph-news"><span class="grow">${text}</span><input type="checkbox" data-change="tg-news" data-news="${id}" ${t.news.includes(id) ? 'checked' : ''}><span class="track"></span></label>`).join('');
    return `<section class="card ph-card" id="sec-telegram">
      <div class="ph-head"><h2>Your phone</h2>${phonePill(t, wrong)}</div>
      <p class="ph-lead">Approve plans, answer questions and confirm pushes in Telegram, wherever you are.</p>
      ${wrong ? `<p class="small ph-wrong">${esc(wrong)}</p>` : ''}
      <div class="field-row two">${token}
        <label class="field"><span>Way to the phone</span><select class="input" data-change="tg-tunnel">${(Object.keys(TUNNEL_LABEL) as TunnelChoice[]).map((k) => `<option value="${k}" ${t.tunnel === k ? 'selected' : ''}>${TUNNEL_LABEL[k]}</option>`).join('')}</select></label>
      </div>
      <p class="muted small">${TUNNEL_NEEDS[t.tunnel]}</p>
      ${t.tunnel === 'ssh' ? serverFields(t.server) : ''}
      ${appLine(t, bot)}
      ${t.hasToken ? `<h4>Write to me when</h4>${news}
      ${t.news.includes('permission') ? '' : '<p class="muted small">A tool nobody answers for is denied: look at the dashboard while agents work.</p>'}` : ''}
      <div class="row ph-actions">${t.paired ? `<button class="btn sm" data-action="tg-test">Send a test message</button><button class="btn ghost sm danger" data-action="tg-unpair" title="${esc(`${bot} answers ${t.paired} no more`)}">Forget this phone</button>` : ''}${t.hasToken ? '<button class="btn ghost sm danger" data-action="tg-forget">Forget the bot</button>' : ''}</div>
      <details class="ph-about" data-key="tg-about"><summary>What passes through Telegram</summary><p class="muted small">The bot answers you alone. Its messages carry a task's title, its question and what an agent's tool would do, never a plan or a diff: they pass through Telegram's servers. The dashboard on the phone comes from this computer through the way you choose above, and only you can sign in to it. Cloudflare and ngrok end the encryption at their servers, so what it shows passes through them readable. Both run while Claudestrator does, here or in the background engine.</p></details>
    </section>`;
  }

  /** Beside the card: the bot to make first, then the code for the phone's camera, then another phone. */
  function pairCard(t: TelegramSettings) {
    if (!t.hasToken) return `<aside class="card ph-pair"><span class="ph-pic">${icon('send')}</span><b>Make your bot</b><p class="muted small">In Telegram, send <code>/newbot</code> to <a data-href="https://t.me/BotFather">@BotFather</a> and paste the token it gives you here.</p></aside>`;
    const { code } = t;
    if (code) {
      const bot = t.bot ? `@${esc(t.bot)}` : 'the bot';
      return `<aside class="card ph-pair">
        ${code.qr ? `<svg class="ph-qr" viewBox="0 0 ${code.qr.side} ${code.qr.side}" role="img" aria-label="QR code with the link that connects a phone"><path d="${esc(code.qr.path)}"/></svg>` : `<span class="ph-pic">${icon('phone')}</span>`}
        <b>${code.qr ? 'Scan it with the camera' : 'Send the code'}</b>
        <p class="muted small">${code.qr ? `The link works once, until ${esc(clock(code.expiresAt))}. Or send` : `Until ${esc(clock(code.expiresAt))}, send`} ${bot} <code>/start ${esc(code.code)}</code>${t.bot ? `, or <a data-href="https://t.me/${esc(t.bot)}?start=${esc(code.code)}">open it on this computer</a>` : ''}.</p>
      </aside>`;
    }
    return `<aside class="card ph-pair"><span class="ph-pic">${icon('phone')}</span><b>${t.paired ? `${esc(t.paired)} is connected` : 'Add your phone'}</b>
      <p class="muted small">${t.paired ? 'The bot answers one person. Another phone of the same Telegram account works already; somebody else takes this place.' : 'You get a code to scan with the camera of your phone.'}</p>
      <button class="btn ${t.paired ? '' : 'primary'} sm" data-action="tg-pair">${t.paired ? 'Connect somebody else' : 'Show the code'}</button></aside>`;
  }

  // ---------- your other machines ----------

  /** The fields of a machine: a new one, or one you change. */
  function machineForm(m: MachineView | null) {
    return `<div class="card ph-form">
      <div class="field-row three">
        <label class="field"><span>Name</span><input id="mc-name" class="input" value="${esc(m?.name ?? '')}" placeholder="build-box"></label>
        <label class="field"><span>SSH host <span class="muted">user@host, or a Host of ~/.ssh/config</span></span><input id="mc-ssh" class="input mono" value="${esc(m?.ssh ?? '')}" placeholder="dev@build-box"></label>
        <label class="field"><span>Workspace folder there</span><input id="mc-workspace" class="input mono" value="${esc(m?.workspace ?? '')}" placeholder="~/projects/app"></label>
      </div>
      <p class="muted small">ssh must let you in with a key, without a password. Claudestrator must be there too, with its command-line tool installed at <code>~/.local/bin/claudestrator</code>.</p>
      <div class="row"><button class="btn primary sm" data-action="mc-save">${m ? 'Save' : 'Connect'}</button><button class="btn ghost sm" data-action="mc-cancel">Cancel</button></div>
    </div>`;
  }

  const WORKING = ['running', 'elsewhere', 'queued'];

  function machineState(m: MachineView) {
    if (m.state === 'connecting') return '<span class="badge tone-muted">Connecting…</span>';
    if (m.state === 'unreachable') return '<span class="badge tone-error">Does not answer</span>';
    const waiting = m.tasks.filter((t) => t.state === 'waiting').length;
    if (waiting) return `<span class="badge tone-warn">${plural(waiting, 'task')} ${waiting === 1 ? 'needs' : 'need'} you</span>`;
    const working = m.tasks.filter((t) => WORKING.includes(t.state)).length;
    return working ? `<span class="badge tone-accent">${plural(working, 'task')} working</span>` : '<span class="badge tone-ok">Connected</span>';
  }

  function machineRow(m: MachineView, open: boolean) {
    const why = m.state === 'unreachable' && m.error ? `${m.error}${m.retryAt ? ` · tries again at ${clock(m.retryAt)}` : ''}` : `ssh ${m.ssh}, ${m.workspace}`;
    const name = esc(m.name);
    return `<div class="ph-machine">
      <div class="ph-row">${icon('server')}<div class="grow"><b>${name}</b><span class="muted" title="${esc(why)}">${esc(why)}</span></div>${machineState(m)}
        ${m.tasks.length ? `<button class="btn ${open ? 'ghost' : ''} sm" data-action="mc-open" data-name="${name}" aria-expanded="${open}">${open ? 'Close' : 'Open'}</button>` : ''}
        <span class="menu-wrap"><button class="icon-btn" data-action="eff-menu" aria-label="More for ${name}" title="More">${icon('dots')}</button><div class="menu"><button data-action="mc-edit" data-name="${name}">${icon('edit')}Edit</button><button class="danger" data-action="mc-remove" data-name="${name}">${icon('trash')}Remove</button></div></span>
      </div>
      ${open && m.tasks.length ? `<div class="ph-tasks">${machineTasks(m)}</div>` : ''}
    </div>`;
  }

  function machinesHead(view: PhoneView) {
    return `<div class="in-title"><h2>Other machines</h2>${view.editing === null ? `<button class="btn sm" data-action="mc-add">${icon('plus')}Add over SSH</button>` : ''}</div>
      ${view.editing === null ? '' : machineForm(machineNamed(view.editing))}`;
  }

  function machineRows(machines: MachineView[], view: PhoneView) {
    const active = (S.overview?.tasks ?? []).filter((t) => t.status.group === 'running' || t.status.group === 'attention').length;
    return `<div class="ph-machine"><div class="ph-row">${icon('laptop')}<div class="grow"><b>This computer</b><span class="muted">${active ? plural(active, 'active task') : 'No task is active'}</span></div><span class="badge tone-muted">Here</span></div></div>
      ${machines.map((m) => machineRow(m, view.open.has(m.name))).join('')}`;
  }

  const machineNamed = (name: string | null | undefined) => S.overview?.machines?.find((m) => m.name === name) ?? null;

  views.phone = {
    s: null,
    changing: false,
    editing: null,
    open: new Set(),
    async enter() {
      $('#view')!.innerHTML = `<div class="page ph-page"><div class="page-head"><h1>Phone & machines</h1></div>
        <div class="ph-top"><div data-region="phone-bot"></div><div data-region="phone-pair"></div></div>
        <div data-region="machines-head"></div><div data-region="machines-list"></div></div>`;
      this.changing = false;
      this.editing = null;
      await this.load();
    },
    async load() {
      this.s = await call('settings');
      if (onScreen(this)) this.render();
    },
    refresh() {
      return Promise.all([window.CS.loadOverview(), this.load()]);
    },
    render() {
      if (!this.s) return;
      const t = this.s.telegram;
      const machines = S.overview?.machines ?? null;
      patch('phone-bot', phoneCard(t, this.changing));
      patch('phone-pair', pairCard(t));
      patch('machines-head', machines ? machinesHead(this) : '');
      patch('machines-list', machines ? machineRows(machines, this) : '');
      // The code is sent on the phone: the page sees it by looking again.
      if (t.code) debounce('phone-pair', () => onScreen(views.phone) && views.phone.load(), PAIR_POLL_MS);
    },
    changes: {
      'tg-tunnel': async (el) => {
        await save({ method: 'updateSetting', params: { key: 'telegramTunnel', value: el.value }, ok: 'Saved: the way to the phone changes' });
        await views.phone.load();
      },
      'tg-news': async (el) => {
        await save({ method: 'telegramNews', params: { news: el.dataset.news as PhoneNews, on: el.checked } });
        await views.phone.load();
      },
    },
    actions: {
      'tg-change': () => {
        views.phone.changing = true;
        views.phone.render();
        $('#tg-token')?.focus();
      },
      'tg-save': async () => {
        const token = $<HTMLInputElement>('#tg-token')!.value.trim();
        if (!token) return toast('Paste the token @BotFather gave you', 'warn');
        if (!(await save({ method: 'saveTelegram', params: { token } }))) return;
        views.phone.changing = false;
        await views.phone.load();
      },
      'tg-forget': async () => {
        if (await save({ method: 'saveTelegram', params: { token: '' }, ok: 'Token removed: the bot stops' })) await views.phone.load();
      },
      'tg-pair': async () => {
        if (await save({ method: 'telegramPair', params: undefined, ok: null })) await views.phone.load();
      },
      'tg-unpair': async () => {
        if (await save({ method: 'telegramUnpair', params: undefined, ok: 'The bot answers no one now' })) await views.phone.load();
      },
      'tg-test': () => attempt('telegramTest', undefined, 'Sent: look at your phone'),
      'tg-ssh-save': async () => {
        const host = $<HTMLInputElement>('#tg-ssh-host')!.value.trim();
        const url = $<HTMLInputElement>('#tg-ssh-url')!.value.trim();
        const port = Number($<HTMLInputElement>('#tg-ssh-port')!.value);
        for (const [key, value] of [['telegramTunnelHost', host], ['telegramTunnelUrl', url], ['telegramTunnelPort', port]] as const) {
          if (!(await save({ method: 'updateSetting', params: { key, value }, ok: null }))) return;
        }
        toast('Saved: the tunnel to your server starts', 'ok');
        await views.phone.load();
      },
      'mc-add': () => {
        views.phone.editing = '';
        views.phone.render();
        $('#mc-name')?.focus();
      },
      'mc-edit': (el) => {
        views.phone.editing = el.dataset.name ?? null;
        views.phone.render();
      },
      'mc-cancel': () => {
        views.phone.editing = null;
        views.phone.render();
      },
      'mc-open': (el) => {
        const { open } = views.phone;
        const name = el.dataset.name ?? '';
        if (!open.delete(name)) open.add(name);
        views.phone.render();
      },
      'mc-save': async () => {
        const v = views.phone;
        const was = machineNamed(v.editing);
        const field = (id: string) => $<HTMLInputElement>(id)!.value.trim();
        const machine = { name: field('#mc-name'), ssh: field('#mc-ssh'), workspace: field('#mc-workspace') };
        if (!machine.name || !machine.ssh || !machine.workspace) return toast('Fill in the name, the SSH host and the folder there', 'warn');
        if (!(await save({ method: 'saveMachine', params: { ...(was && { was: was.name }), machine }, ok: was ? 'Saved' : `Connecting to ${machine.name}` }))) return;
        v.editing = null;
        await v.refresh!();
      },
      'mc-remove': async (el) => {
        if ((await attempt('removeMachine', { name: el.dataset.name ?? '' })) !== undefined) await views.phone.refresh!();
      },
    },
  };
})();
