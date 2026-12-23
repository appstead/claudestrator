// The three cases a horizontal flow can break on: fix rounds, many repositories, a long scenario.
import * as L from '../lib.mjs';
import { thead, meta, more, log, add } from './a-work.mjs';
const { ic, av, mark, score, btn, pill, rail, tabs, shell, sel } = L;
const S = {};
const W = 1104;
/** Where each column of a score starts, as score() lays them out. */
const xs = (cols) => { const g = (W - cols.reduce((n, c) => n + c.w, 0)) / (cols.length - 1); let x = 0; return cols.map((c) => { const at = x; x += c.w + g; return at; }); };
const abs = (l, t, w, h, st, inner = '') => `<div style="position:absolute;left:${l}px;top:${t}px;width:${w}px;height:${h}px;${st}">${inner}</div>`;
const stop = btn('Stop', { i: 'square' });
const page = ({ title, m, right, flow, body, st, note }) => shell(rail({ on: '', task: 0, add: [st, title, note] }), tabs('x', `${mark(st, 15)}<span class="el">${title}</span>`), `${thead(title, meta(m), right + more)}${flow}</div><div class="line"></div><div class="row top grow" style="gap:0;min-height:0">${body}</div>`);

/* ---------- Fix rounds: the frame counts them, the row does not grow ---------- */
const rc = [
  { w: 118, h: 'Ticket', n: [{ i: 'circle-check', t: 'SHOP-144', m: 'read', s: 'd' }] },
  { w: 134, h: 'Plan', n: [{ a: 'planner', t: 'planner', m: '5 min', s: 'd' }] },
  { w: 118, h: 'You', n: [{ i: 'circle-check', t: 'Approved', m: '09:40', s: 'd' }] },
  { w: 138, h: 'Build', n: [{ a: 'developer', t: 'api', m: 'fixing 3', s: 'r' }, { a: 'developer', t: 'web', m: 'clean', s: 'd' }] },
  { w: 106, h: 'Test', n: [{ a: 'tester', t: 'tester', m: 'again', s: 'f' }] },
  { w: 122, h: 'Review', n: [{ a: 'reviewer', t: 'reviewer', m: 'again', s: 'f' }] },
  { w: 108, h: 'You', n: [{ i: 'hand', t: 'Confirm', m: 'the push', s: 'f' }] },
  { w: 92, h: 'Done', n: [{ i: 'git-pull-request', t: '2 PRs', m: 'drafts', s: 'f' }] },
];
const rx = xs(rc);
const frame = (from, to) => { const l = rx[from] - 18, w = rx[to] + rc[to].w + 10 - l; return abs(l, -22, w, 156, 'border:1.5px solid var(--line2);border-radius:18px') + abs(l + w - 138, -35, 124, 26, 'border-radius:13px;background:var(--run);color:var(--a-on);display:flex;align-items:center;justify-content:center;gap:6px;font-size:12px;font-weight:600', `${ic('repeat', 13)}<span>Round 2 of 3</span>`); };
const fr = (st, t, f, by, state, k) => `<div class="row" style="gap:14px;height:62px;border-bottom:1px solid var(--line)">${mark(st, 18)}<div class="grow"><div class="b el">${t}</div><div class="row xs t3" style="margin-top:2px;gap:10px"><span class="mono">${f}</span><span>${by}</span></div></div>${pill(state, k)}</div>`;
const live = (a, title, sub, rows, tail, h) => `<div class="col" style="background:var(--card);border-radius:16px;overflow:hidden;height:${h}px"><div class="row" style="padding:14px 18px;gap:12px">${av(a, 32)}<div class="grow"><div class="sb">${title}</div><div class="xs t3">${sub}</div></div>${btn('', { k: 'gh sm ib', i: 'square-terminal' })}${btn('', { k: 'gh sm ib', i: 'maximize-2' })}</div><div class="line"></div><div style="padding:10px 18px">${log(rows)}<div class="row run s" style="height:34px;gap:10px">${ic('loader', 15)}<span class="el">${tail}</span></div></div></div>`;
S.rounds = { name: '42 Task · Second fix round', html: page({ st: 'run', note: '26m', title: 'Refund to store credit', m: [['ticket', 'SHOP-144'], ['workflow', 'Deliver'], ['git-branch', 'feat/store-credit'], ['clock', '26 min'], ['circle-dollar-sign', '1.32']], right: stop,
  flow: `<div style="margin-top:46px;margin-bottom:10px;position:relative;width:${W}px;height:122px">${frame(3, 5)}${score(rc, { width: W })}</div>`,
  body: `<div class="grow" style="padding:22px 32px 0;height:100%"><div class="row between" style="margin-bottom:6px"><h2>Fixing what round 1 found</h2><div class="seg"><span>Round 1</span><span class="on">Round 2 <span class="run" style="font-weight:400">now</span></span></div></div>
${fr('ok', 'A refund can be paid out twice', 'src/refunds/pay.ts:63', 'reviewer', 'Fixed', 'o')}${fr('run', 'Credit is rounded before the tax is added', 'src/refunds/amount.ts:28', 'reviewer', 'Fixing now', 'r')}${fr('wait', 'Anyone signed in can read another’s balance', 'src/credit/routes.ts:17', 'security-reviewer', 'Next', '')}${fr('pause', 'The variable name says cents, it holds euros', 'src/refunds/amount.ts:12', 'reviewer', 'Minor, left as it is', '')}
<div class="row s t2" style="margin-top:18px;gap:10px"><span class="t3">${ic('info', 16)}</span><span>If round 3 still ends with a blocker, you decide what to do next.</span></div></div>
<div style="width:440px;flex:none;border-left:1px solid var(--line);height:100%;padding:22px 24px">${live('developer', 'api', 'developer · Sonnet 5.6 · round 2', [['say', 'The payout now takes a lock on the refund, so a second call finds it paid.'], ['edit', 'src/refunds/pay.ts', add(14, 3)], ['edit', 'test/refunds/pay.test.ts', add(31, 0)], ['run', 'npm test refunds', '<span class="ok">passed</span>'], ['say', 'Next is the rounding: the tax goes first.']], 'Editing src/refunds/amount.ts', 330)}
<div class="row" style="margin-top:14px;height:48px;border-radius:14px;border:1px solid var(--line2);padding:0 8px 0 16px"><span class="grow t3">Tell the developer something</span>${btn('', { k: 'pri ib', i: 'arrow-up' })}</div></div>` }) };

/* ---------- Many repositories: one card in the row, the lanes below ---------- */
const ticks = (l) => `<div class="row" style="gap:3px;flex:none">${l.map((k) => `<div style="width:5px;height:18px;border-radius:3px;background:var(--${k})"></div>`).join('')}</div>`;
const mc = [
  { w: 118, h: 'Ticket', n: [{ i: 'circle-check', t: 'SHOP-170', m: 'read', s: 'd' }] },
  { w: 134, h: 'Plan', n: [{ a: 'planner', t: 'planner', m: '9 min', s: 'd' }] },
  { w: 118, h: 'You', n: [{ i: 'circle-check', t: 'Approved', m: '13:15', s: 'd' }] },
  { w: 206, h: 'Build, a lane per repo', n: [{ a: 'developer', t: '5 repos', m: '3 of 5 done', s: 'r' }] },
  { w: 104, h: 'Test', n: [{ a: 'tester', t: 'tester', m: 'all repos', s: 'f' }] },
  { w: 126, h: 'Review', n: [{ a: 'reviewer', t: 'reviewer', m: '2 rounds', s: 'f' }] },
  { w: 108, h: 'You', n: [{ i: 'hand', t: 'Confirm', m: 'the push', s: 'f' }] },
  { w: 92, h: 'Done', n: [{ i: 'git-pull-request', t: '5 PRs', m: 'drafts', s: 'f' }] },
];
const mx = xs(mc);
const rr = (st, r, say, files, t, cost, on) => `<div class="row" style="height:62px;gap:14px;padding:0 14px;border-radius:12px;${on ? 'background:var(--card2)' : ''}">${mark(st, 18)}<div class="grow"><div class="sb">${r}</div><div class="s ${st === 'run' ? 'run' : 't2'} el">${say}</div></div><span class="s t2" style="width:52px">${files}</span><span class="s t3" style="width:48px">${t}</span><span class="s t3" style="width:40px">${cost}</span></div>`;
S.manyrepos = { name: '43 Task · Five repositories', html: page({ st: 'run', note: '31m', title: 'One currency format everywhere', m: [['ticket', 'SHOP-170'], ['workflow', 'Deliver'], ['git-branch', 'feat/currency-format'], ['clock', '31 min'], ['circle-dollar-sign', '2.06']], right: stop,
  flow: `<div style="margin-top:20px;position:relative;width:${W}px;height:70px">${score(mc, { width: W })}${abs(mx[3] + 206 - 74, 39, 62, 18, 'display:flex;align-items:center;gap:8px', `${ticks(['ok', 'ok', 'ok', 'run', 'run'])}<span class="t3">${ic('chevron-up', 15)}</span>`)}</div>`,
  body: `<div class="grow" style="padding:20px 18px 0;height:100%"><div class="row between" style="padding:0 14px 8px"><h2>5 repositories</h2><div class="seg"><span class="on">All 5</span><span>Working 2</span></div></div>
${rr('run', 'search', 'Rebuilding the index mapping', '6 files', '11 min', '$0.44', true)}${rr('run', 'web', 'Running npm test', '14 files', '12 min', '$0.61')}${rr('ok', 'api', 'Checks pass', '9 files', '8 min', '$0.38')}${rr('ok', 'pricing', 'Checks pass', '4 files', '5 min', '$0.19')}${rr('ok', 'mailer', 'Checks pass', '2 files', '3 min', '$0.09')}
<div class="row" style="margin:20px 14px 0;height:48px;border-radius:14px;border:1px solid var(--line2);padding:0 8px 0 16px"><span class="grow t3">Tell a developer something</span>${sel('search', 'folder-git-2')}${btn('', { k: 'pri ib', i: 'arrow-up' })}</div></div>
<div style="width:520px;flex:none;border-left:1px solid var(--line);height:100%;padding:22px 24px">${live('developer', 'search', 'developer · Sonnet 5.6 · medium', [['say', 'Prices are stored as text here, so sorting by price is wrong too.'], ['read', 'src/mapping/product.json'], ['edit', 'src/mapping/product.json', add(9, 4)], ['edit', 'src/index/price.ts', add(37, 12)], ['run', 'npm run typecheck', '<span class="ok">passed</span>'], ['say', 'The plan says api sends minor units, so I keep those and format on read.'], ['edit', 'src/format/price.ts', add(22, 0)]], 'Rebuilding the index mapping', 452)}</div>` }) };

/* ---------- A long scenario: what is done folds into one card ---------- */
const lc = [
  { w: 112, h: 'So far', n: [{ i: 'circle-check', t: '6 done', m: '34 min', s: 'd' }] },
  { w: 124, h: 'Test', n: [{ a: 'tester', t: 'tester', m: '7 min', s: 'd' }] },
  { w: 184, h: 'Review, side by side', n: [{ a: 'reviewer', t: 'reviewer', m: '4 of 11 files', s: 'r' }, { a: 'security-reviewer', t: 'security-reviewer', m: '6 of 11 files', s: 'r' }] },
  { w: 118, h: 'Check', n: [{ a: 'verifier', t: 'verifier', m: 'the ticket', s: 'f' }] },
  { w: 122, h: 'You', n: [{ i: 'hand', t: 'Try it out', m: 'on a preview', s: 'f' }] },
  { w: 118, h: 'Docs', n: [{ a: 'developer', t: 'developer', m: 'the guide', s: 'f' }] },
  { w: 112, h: 'You', n: [{ i: 'hand', t: 'Confirm', m: 'the push', s: 'f' }] },
  { w: 92, h: 'Done', n: [{ i: 'git-pull-request', t: '2 PRs', m: 'drafts', s: 'f' }] },
];
const past = (lead, t, d, time, cost) => `<div class="row" style="height:46px;gap:12px;padding:0 10px">${lead}<div class="grow"><div class="s b el">${t}</div><div class="xs t3 el">${d}</div></div><span class="xs t3" style="width:42px">${time}</span><span class="xs t3" style="width:36px">${cost}</span></div>`;
const you = `<div class="av" style="width:26px;height:26px;border-radius:9px;background:var(--card2);color:var(--ok)">${ic('hand', 15)}</div>`;
const tick = `<div class="av" style="width:26px;height:26px;border-radius:9px;background:var(--card2);color:var(--ok)">${ic('ticket', 15)}</div>`;
const pop = abs(32, 252, 372, 332, 'background:var(--sheet);border:1px solid var(--line2);border-radius:18px;box-shadow:var(--shadow);padding:12px 10px', `<div class="row" style="padding:2px 10px 8px"><span class="sb grow">6 steps are done</span><span class="xs t3">34 min, $1.71</span></div>${past(tick, 'Ticket', 'SHOP-180, 8 criteria', '1 min', '$0.02')}${past(av('planner', 26), 'planner', '9 steps in api and web', '8 min', '$0.46')}${past(av('security-reviewer', 26), 'security-reviewer', 'Read the plan, 1 remark', '3 min', '$0.17')}${past(you, 'You approved', 'With the remark taken in', '14:02', '')}${past(av('developer', 26), 'developer, api', '12 files, checks pass', '13 min', '$0.58')}${past(av('developer', 26), 'developer, web', '7 files, checks pass', '9 min', '$0.48')}`);
const rev = (a, sub, rows, tail) => `<div class="grow">${live(a, a, sub, rows, tail, 330)}</div>`;
S.longflow = { name: '44 Task · Long scenario, finished steps folded', html: page({ st: 'run', note: '44m', title: 'Two-step sign-in', m: [['ticket', 'SHOP-180'], ['workflow', 'Deliver with a security pass'], ['git-branch', 'feat/two-step'], ['clock', '44 min'], ['circle-dollar-sign', '2.18']], right: stop,
  flow: `<div style="margin-top:20px;position:relative;width:${W}px;height:122px">${abs(5, 47, 102, 44, 'border-radius:12px;background:var(--card2);opacity:.5')}${score(lc, { width: W })}${abs(88, 66, 16, 16, 'color:var(--text3)', ic('chevron-up', 15))}</div>`,
  body: `<div class="grow" style="padding:22px 32px 0;height:100%"><div class="row between" style="margin-bottom:14px"><h2>Two reviewers are reading</h2><div class="seg"><span class="on">Agents</span><span>Files <span class="t3">19</span></span><span>Activity</span><span>Plan</span></div></div><div class="row" style="gap:16px">
${rev('reviewer', 'Opus 5.6 · high', [['say', 'The code is checked in one place, which is good. Looking at how it expires.'], ['read', 'src/auth/second-step.ts'], ['read', 'src/auth/session.ts'], ['find', 'expiresAt', '7 found']], 'Reading test/auth/second-step.test.ts')}
${rev('security-reviewer', 'Opus 5.6 · high', [['say', 'Tries are counted per session. A new session resets them, so I look at who can open one.'], ['read', 'src/auth/limits.ts'], ['find', 'createSession', '3 found'], ['read', 'src/auth/routes.ts']], 'Reading src/auth/backup-codes.ts')}</div></div>` }) };
S.longflow.html = S.longflow.html.replace(/<\/div><\/div><\/div>$/, `${pop}</div></div></div>`);
export default S;
