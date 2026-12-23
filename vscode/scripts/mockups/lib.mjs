import { readFileSync } from 'node:fs';
const dir = new URL('./node_modules/lucide-static/icons/', import.meta.url);
const cache = {};
export const ic = (n, s = 16, style = '') => { cache[n] ??= readFileSync(new URL(n + '.svg', dir), 'utf8').replace(/<!--[\s\S]*?-->/g, '').replace(/^[\s\S]*?<svg[\s\S]*?>/, '').replace(/<\/svg>\s*$/, '').replace(/\s+/g, ' ').trim(); return `<svg viewBox="0 0 24 24" width="${s}" height="${s}" fill="none" stroke="currentColor" stroke-width="${s <= 14 ? 2.2 : 1.9}" stroke-linecap="round" stroke-linejoin="round" style="${style}">${cache[n]}</svg>`; };
export const img = (n, s = 24, r) => `<div class="img" data-img="${n}" style="width:${s}px;height:${s}px;border-radius:${r ?? Math.round(s * .26)}px;background-image:url(../images/${n}.png)"></div>`;
/** A plugin's icon: githor's hammer has no ground of its own. */
export const plug = (n, s = 24) => img(n === 'githor' ? 'githor-tile' : n, s);
const AI = { planner: 'map', developer: 'code-xml', tester: 'flask-conical', reviewer: 'scan-eye', auditor: 'radar', verifier: 'badge-check', fixer: 'wrench', 'security-reviewer': 'shield', 'ticket-groomer': 'clipboard-check', 'checks-reader': 'list-checks' };
const AC = { fixer: 'developer', 'security-reviewer': 'auditor', 'ticket-groomer': 'tester', 'checks-reader': 'reviewer' };
export const av = (a, s = 24) => `<div class="av" style="width:${s}px;height:${s}px;border-radius:${Math.round(s * .34)}px;background:var(--a-${AC[a] ?? a})">${ic(AI[a], Math.round(s * .58))}</div>`;
/** What state a task is in: one mark each, told apart by shape and not by colour alone. */
export const mark = (st, s = 16) => ({ you: `<span class="you">${ic('hand', s)}</span>`, run: `<span class="run">${ic('loader', s)}</span>`, ok: `<span class="ok">${ic('circle-check', s)}</span>`, pause: `<span class="t3">${ic('circle-pause', s)}</span>`, err: `<span class="err">${ic('circle-x', s)}</span>`, wait: `<span class="t3">${ic('circle-dashed', s)}</span>` })[st];
/** The task's way in small: d done, y yours, r running, f to come; an array is lanes side by side. */
export function mini(steps, w = 14, h = 6) {
  let x = 0; const H = 18; let o = '';
  const c = { d: 'var(--ok)', y: 'var(--you)', r: 'var(--run)', f: 'var(--line2)', e: 'var(--err)' };
  for (const s of steps) { const l = Array.isArray(s) ? s : [s]; const y0 = (H - (l.length * h + (l.length - 1) * 4)) / 2; const ww = 'yr'.includes(l[0]) || l.includes('r') ? w * 1.7 : w; l.forEach((k, i) => { o += `<div style="position:absolute;left:${x}px;top:${y0 + i * (h + 4)}px;width:${ww}px;height:${h}px;border-radius:${h / 2}px;background:${c[k]}"></div>`; }); x += ww + 4; }
  return `<div style="position:relative;width:${x}px;height:${H}px;flex:none">${o}</div>`;
}
/**
 * The score: a task's way as columns joined by wires, a lane per repository where agents play at once.
 * col: { w, h: heading, n: [node] }; node: { a: agent, i: icon, t: title, m: meta, s: d|r|y|f }
 */
export function score(cols, { width, laneH = 44, gap = 26 } = {}) {
  const lanes = Math.max(...cols.map((c) => c.n.length)); const H = 26 + lanes * laneH + (lanes - 1) * 8;
  const fixed = cols.reduce((n, c) => n + c.w, 0); const g = width ? (width - fixed) / (cols.length - 1) : gap;
  let x = 0, o = '', wires = ''; const mid = (c, i) => { const tot = c.n.length * laneH + (c.n.length - 1) * 8; return 26 + (H - 26 - tot) / 2 + i * (laneH + 8) + laneH / 2; };
  const st = { d: ['var(--card2)', 'transparent', 'var(--text)'], r: ['var(--run-t)', 'var(--run)', 'var(--text)'], y: ['var(--you)', 'var(--you)', 'var(--you-on)'], f: ['transparent', 'var(--line)', 'var(--text3)'], e: ['var(--err-t)', 'var(--err)', 'var(--text)'] };
  cols.forEach((c, ci) => {
    o += `<div class="xs t3 nw" style="position:absolute;left:${x}px;top:0;width:${c.w}px">${c.h ?? ''}</div>`;
    c.n.forEach((n, i) => {
      const [bg, bd, fg] = st[n.s]; const y = mid(c, i) - laneH / 2;
      const lead = n.a ? (n.s === 'f' ? `<div class="av" style="width:24px;height:24px;border-radius:8px;border:1.5px solid var(--line2);color:var(--text3)">${ic(AI[n.a], 13)}</div>` : av(n.a, 24)) : `<span style="color:${n.s === 'd' ? 'var(--ok)' : 'inherit'}">${ic(n.i, 17)}</span>`;
      o += `<div style="position:absolute;left:${x}px;top:${y}px;width:${c.w}px;height:${laneH}px;border-radius:12px;background:${bg};border:1.5px ${n.s === 'f' ? 'solid' : 'solid'} ${bd};color:${fg};display:flex;align-items:center;gap:9px;padding:0 10px">${lead}<div class="grow"><div class="el sb" style="font-size:13px;line-height:17px">${n.t}</div>${n.m ? `<div class="el" style="font-size:12px;line-height:15px;color:${n.s === 'y' ? 'inherit' : 'var(--text3)'}">${n.m}</div>` : ''}</div>${n.s === 'd' && n.a ? `<span class="ok">${ic('check', 14)}</span>` : ''}</div>`;
      const nx = cols[ci + 1]; if (nx) nx.n.forEach((m, j) => { const y1 = mid(c, i), y2 = mid(nx, j), a = x + c.w, b = x + c.w + g, h = (a + b) / 2; const col = m.s !== 'f' ? 'var(--text3)' : 'var(--line2)'; const seg = (l, t, w, hh) => { wires += `<div style="position:absolute;left:${l}px;top:${t}px;width:${w}px;height:${hh}px;background:${col}"></div>`; }; if (Math.abs(y1 - y2) < 1) seg(a, y1 - .75, g, 1.5); else { seg(a, y1 - .75, g / 2, 1.5); seg(h - .75, Math.min(y1, y2) - .75, 1.5, Math.abs(y1 - y2) + 1.5); seg(h, y2 - .75, g / 2, 1.5); } });
    }); x += c.w + g;
  });
  return `<div style="position:relative;width:${x - g}px;height:${H}px;flex:none">${wires}${o}</div>`;
}
export const btn = (t, { i, k = '', r } = {}) => `<div class="btn ${k}">${i ? ic(i, 16) : ''}${t ? `<span>${t}</span>` : ''}${r ?? ''}</div>`;
export const sel = (t, i, sub) => `<div class="sel">${i ? (i.startsWith('<') ? i : `<span class="t2">${ic(i, 15)}</span>`) : ''}<span>${t}</span>${sub ? `<span class="t3" style="font-weight:400">${sub}</span>` : ''}<span class="t3">${ic('chevron-down', 14)}</span></div>`;
export const pill = (t, k = '', i) => `<span class="pill ${k}">${i ? ic(i, 13) : ''}<span>${t}</span></span>`;
export const sw = (on) => `<div class="sw ${on ? 'on' : ''}"><i></i></div>`;
export const ck = (on) => `<div class="ck ${on ? 'on' : ''}">${on ? ic('check', 12) : ''}</div>`;
export const inp = (v, { ph, i, k = '', r = '' } = {}) => `<div class="inp ${k}">${i ? `<span class="t3">${ic(i, 15)}</span>` : ''}<span class="grow el ${ph ? 't3' : ''}">${ph ?? v}</span>${r}</div>`;
export const field = (l, v, o = {}) => `<div class="${o.cls ?? ''}" style="${o.st ?? ''}"><div class="lbl">${l}</div>${v.startsWith('<') ? v : inp(v, { r: o.sel ? `<span class="t3">${ic('chevron-down', 15)}</span>` : '' })}${o.hint ? `<div class="hint">${o.hint}</div>` : ''}</div>`;

const APPS = [
  ['githor', 'Git', ['Pull requests', 'Checkouts'], '<span class="badge n">3</span>'],
  ['jiraffe', 'Jira', ['Board', 'My work'], ''],
  ['cchand', 'Cloud', ['Sessions', 'Servers', 'Tasks'], '<span class="badge y n">1</span>'],
  ['prowl', 'Reviews', [], '<span class="badge r n">1</span>'],
];
const TASKS = [['you', 'Guest checkout: skip the account step', 'plan'], ['you', 'Cache tariff lookups in pricing', 'push'], ['run', 'Apple Pay on the payment step', '14m'], ['pause', 'Write the API guide', '']];
const GROUPS = [['zap', 'Checkout revamp', '6'], ['bookmark', 'Promo codes', '3'], ['folder', 'Docs', '2'], ['inbox', 'Ungrouped', '11']];
export function rail({ on = 'home', page, task, lights = true, empty, add } = {}) {
  if (empty) return railEmpty();
  return `<div class="rail">${lights ? '<div class="lights"><i></i><i></i><i></i></div>' : '<div style="height:12px"></div>'}
  <div class="ws">${img('cs', 28)}<div class="grow"><div class="sb el" style="line-height:18px">acme-shop</div><div class="xs t3">3 repositories</div></div><span class="t3">${ic('chevrons-up-down', 15)}</span></div>
  <div class="row" style="margin-bottom:12px"><div class="btn pri" style="flex:1">${ic('plus', 16)}<span>New task</span></div><div class="btn ib" style="width:36px">${ic('search', 16)}</div></div>
  <div class="nav ${on === 'home' ? 'on' : ''}">${ic('house', 17)}<span>Home</span><span class="badge y n">${add?.[0] === 'you' ? 3 : 2}</span></div>
  <div class="nav ${on === 'tasks' ? 'on' : ''}">${ic('layers', 17)}<span>All tasks</span></div>
  <div class="lab"><span class="grow">Apps</span>${ic('plus', 15)}</div>
  ${APPS.map(([id, n, pages, b]) => `<div class="nav ${on === id && !pages.length ? 'on' : ''}" style="${on === id ? 'color:var(--text)' : ''}">${plug(id, 20)}<span>${n}</span>${b}</div>${on === id ? pages.map((p, i) => `<div class="sub ${i === (page ?? 0) ? 'on' : ''}">${p}</div>`).join('') : ''}`).join('')}
  <div class="lab"><span class="grow">Active</span>${ic('list-filter', 15)}</div>
  ${(add ? [add, ...TASKS] : TASKS).map(([s, t, m], i) => `<div class="trow ${task === i ? 'on' : ''}">${mark(s)}<span class="grow el">${t}</span><span class="xs ${s === 'you' ? 'you b' : 't3'}">${m}</span></div>`).join('')}
  ${APPS.some((a) => a[0] === on && a[2].length > 2) ? '' : `<div class="lab"><span class="grow">Finished</span></div>${GROUPS.slice(0, on === 'home' || on === 'tasks' || !APPS.some((a) => a[0] === on) ? 4 : 3).map(([i, t, n]) => `<div class="trow t2"><span class="t3">${ic(i, 15)}</span><span class="grow el">${t}</span><span class="xs t3">${n}</span></div>`).join('')}`}
  <div class="grow"></div>${foot(on)}</div>`;
}
const railEmpty = () => `<div class="rail"><div class="lights"><i></i><i></i><i></i></div>
  <div class="ws">${img('cs', 28)}<div class="grow"><div class="sb el" style="line-height:18px">acme-shop</div><div class="xs t3">3 repositories</div></div><span class="t3">${ic('chevrons-up-down', 15)}</span></div>
  <div class="row" style="margin-bottom:12px"><div class="btn pri" style="flex:1">${ic('plus', 16)}<span>New task</span></div><div class="btn ib" style="width:36px">${ic('search', 16)}</div></div>
  <div class="nav on">${ic('house', 17)}<span>Home</span></div><div class="nav">${ic('layers', 17)}<span>All tasks</span></div>
  <div class="lab"><span class="grow">Apps</span>${ic('plus', 15)}</div><div class="s t3" style="padding:4px 10px">Git, Jira and others show here once you add them.</div>
  <div class="lab"><span class="grow">Active</span></div><div class="s t3" style="padding:4px 10px">Tasks you start show here until they finish.</div>
  <div class="grow"></div>${foot('home').replace('<span class="badge w n">2</span>', '')}</div>`;
const foot = (on) => `${on === null ? '' : `<div class="nav ${on === 'setup' ? 'on' : ''}">${ic('sliders-horizontal', 17)}<span>Setup</span><span class="badge w n">2</span></div>`}
  <div class="row" style="padding:8px 6px 0 8px;gap:10px"><div class="av" style="width:28px;height:28px;border-radius:14px;background:var(--card2);color:var(--text)"><span class="xs sb">YO</span></div><div class="grow"><div class="s el">you@example.com</div><div class="row" style="gap:6px;margin-top:3px"><div class="meter grow"><i style="width:31%"></i></div><span class="t3" style="font-size:11px;line-height:12px">31%</span><div class="meter grow"><i style="width:56%"></i></div><span class="t3" style="font-size:11px;line-height:12px">56% wk</span></div></div></div>`;
const SETUP = [['Team', [['agents', 'users', 'Agents'], ['scenarios', 'workflow', 'Scenarios']]], ['Work', [['repos', 'folder-git-2', 'Repos & checks'], ['plugins', 'blocks', 'Plugins'], ['integrations', 'plug', 'Integrations', 2]]], ['Claudestrator', [['phone', 'smartphone', 'Phone & machines'], ['settings', 'settings-2', 'Settings']]]];
export function setupRail(on) {
  return `<div class="rail"><div class="lights"><i></i><i></i><i></i></div>
  <div class="nav" style="color:var(--text);margin-bottom:6px;height:44px;padding:0 6px">${ic('arrow-left', 17)}<span class="sb">Setup</span></div>
  ${SETUP.map(([g, items]) => `<div class="lab"><span>${g}</span></div>${items.map(([id, i, t, n]) => `<div class="nav ${on === id ? 'on' : ''}">${ic(i, 17)}<span>${t}</span>${n ? `<span class="badge w n">${n}</span>` : ''}</div>`).join('')}`).join('')}
  <div class="grow"></div><div class="s t3" style="padding:0 10px 14px">Saved to this workspace’s config.yaml. New tasks use it, running ones keep theirs.</div>${foot(null)}</div>`;
}
const TABS = [['you', 'Guest checkout: skip the account step'], ['you', 'Cache tariff lookups in pricing'], ['run', 'Apple Pay on the payment step']];
export const tabs = (on = 'home', extra, none) => `<div class="tabs"><div class="tab ${on === 'home' ? 'on' : ''}" style="padding:0 9px">${ic('house', 16)}</div>
 ${(none ? [] : TABS).map(([s, t], i) => `<div class="tab ${on === i ? 'on' : ''}">${mark(s, 15)}<span class="el">${t}</span>${on === i ? `<span class="t3">${ic('x', 14)}</span>` : ''}</div>`).join('')}
 ${extra ? `<div class="tab on">${extra}<span class="t3">${ic('x', 14)}</span></div>` : ''}
 <span class="grow"></span><div class="tab">${ic('square-terminal', 16)}</div><div class="tab">${ic('smartphone', 16)}</div><div class="tab">${ic('bell', 16)}</div></div>`;
export const shell = (r, t, body, over = '') => `<div class="shell">${r}<div class="main">${t}<div class="sheet">${body}</div></div></div>${over}`;
export const head = (t, sub, right = '') => `<div class="row top between" style="gap:24px"><div><h1>${t}</h1>${sub ? `<div class="t2" style="margin-top:6px;max-width:680px">${sub}</div>` : ''}</div><div class="row">${right}</div></div>`;
