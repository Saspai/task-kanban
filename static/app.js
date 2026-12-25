'use strict';
const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const pad = n => String(n).padStart(2, '0');
const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const day = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const round1 = n => Math.round(n * 10) / 10;
const today = () => iso(new Date());

const STATUS = [['backlog', '待分配'], ['todo', '待开始'], ['doing', '进行中'], ['review', '待审核'], ['done', '已完成']];
const PRIO = [[4, '紧急'], [3, '重要'], [2, '普通'], [1, '较低']];
const REMIND = [[-1, '不提醒'], [0, '到时提醒'], [30, '提前 30 分钟'], [60, '提前 1 小时'], [1440, '提前 1 天'], [4320, '提前 3 天'], [10080, '提前 7 天']];
const FREQ = [['daily', '每天'], ['workday', '每个工作日（周一至周五）'], ['weekly', '每周'], ['monthly', '每月'], ['quarterly', '每季度'], ['yearly', '每年']];
const WEEK = ['一', '二', '三', '四', '五', '六', '日'];
const VIEWS = [['board', '看板'], ['list', '列表'], ['calendar', '日历'], ['fixed', '固定工作'], ['remind', '提醒'], ['report', '周报月报'], ['stats', '统计'], ['settings', '设置']];
const label = (list, v) => (list.find(x => x[0] === v) || [])[1] || '';

let S = null, view = 'board', groupBy = 'status', showDone = false, moreDone = false, sort = ['due_date', 1], month = new Date(), plans = [], dragId = null, dirty = false;
let me = localStorage.getItem('me') || '';
const F = { q: '', cat: '', dept: '', owner: '', prio: '' };

const find = (t, id) => S[t].find(x => x.id === id);
const name = (t, id) => find(t, id)?.name || '';
const actor = () => name('people', Number(me));

async function api(method, path, body) {
  const opt = { method };
  if (method !== 'GET') { opt.headers = { 'Content-Type': 'application/json' }; opt.body = JSON.stringify({ ...body, _actor: actor() }); }
  let r;
  try { r = await fetch('/api/' + path, opt); } catch { throw new Error('无法连接看板服务，请确认启动窗口仍开着'); }
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || '操作失败');
  return j;
}
// 已删除或停用的人员、科室、分类不能继续留在“我是”和筛选条件里
function dropStale() {
  if (me && !find('people', Number(me))?.active) { if (F.owner === me) F.owner = ''; me = ''; localStorage.removeItem('me'); }
  for (const [k, t] of [['cat', 'categories'], ['dept', 'depts'], ['owner', 'people']]) if (F[k] && F[k] !== 'none' && !find(t, Number(F[k]))) F[k] = '';
}
async function loadView() { if (view === 'calendar') await loadPlans(); if (view === 'report') await Report.load(); }
async function load() { S = await api('GET', 'state'); dropStale(); await loadView(); }
async function act(fn) { try { await fn(); await load(); render(); return true; } catch (e) { toast(e.message); return false; } }

function toast(text, id) {
  const b = document.createElement('button');
  b.className = 'toast'; b.textContent = text;
  b.onclick = () => { b.remove(); if (id && !$('#dlg').open) taskForm(find('tasks', id)); };
  $('#toasts').append(b);
  setTimeout(() => b.remove(), 7000);
}

/* ---------- 任务判断 ---------- */
const dueAt = t => new Date(`${t.due_date}T${t.due_time || '23:59'}:${t.due_time ? '00' : '59'}`);
const isLate = t => t.status !== 'done' && !!t.due_date && new Date() > dueAt(t);
const onTime = t => new Date(t.done_at) <= new Date(t.due_date + 'T23:59:59');
const remindAt = t => new Date(new Date(`${t.due_date}T${t.due_time || '09:00'}:00`) - t.remind_min * 6e4);
const isNear = t => t.status !== 'done' && !!t.due_date && !isLate(t) && (t.due_date === today() || (t.remind_min >= 0 && new Date() >= remindAt(t)));

function filtered() {
  const q = F.q.trim().toLowerCase();
  return S.tasks.filter(t => (!q || (t.title + ' ' + t.descr).toLowerCase().includes(q))
    && (!F.cat || String(t.category_id) === F.cat) && (!F.dept || String(t.dept_id) === F.dept)
    && (!F.prio || String(t.priority) === F.prio)
    && (!F.owner || (F.owner === 'none' ? !t.owner_id : String(t.owner_id) === F.owner || (view !== 'stats' && t.helpers.includes(Number(F.owner))))));
}
const byUrgency = (a, b) => b.priority - a.priority || (a.due_date || '9').localeCompare(b.due_date || '9') || a.id - b.id;

/* ---------- 小组件 ---------- */
const catTag = c => `<span class="cat"><i class="sw" style="background:var(--c${c.slot || 0})"></i>${esc(c.name)}</span>`;
const taskCat = t => catTag(find('categories', t.category_id) || { name: '未分类', slot: 0 });
function dueText(t) {
  if (!t.due_date) return '<span>未设截止</span>';
  const n = Math.round((day(t.due_date) - day(today())) / 864e5), md = t.due_date.slice(0, 4) === today().slice(0, 4) ? t.due_date.slice(5).replace('-', '/') : t.due_date;
  const rel = n === 0 ? '今天' : n === 1 ? '明天' : md, time = t.due_time ? ' ' + t.due_time : '';
  if (isLate(t)) return `<span class="due late">逾期${n < 0 ? ` ${-n} 天` : time}</span>`;
  return `<span class="due ${isNear(t) ? 'near' : ''}">${rel}${time}</span>`;
}
const opts = (list, v) => list.map(([k, l]) => `<option value="${esc(k)}" ${String(k) === String(v ?? '') ? 'selected' : ''}>${esc(l)}</option>`).join('');
const refs = (t, v) => S[t].filter(x => t !== 'people' || x.active || x.id === v).map(x => [x.id, x.name]);

/* ---------- 页面框架 ---------- */
function reminders() {
  const open = S.tasks.filter(t => t.status !== 'done');
  return { late: open.filter(isLate).sort((a, b) => dueAt(a) - dueAt(b)), near: open.filter(isNear).sort((a, b) => dueAt(a) - dueAt(b)), none: open.filter(t => !t.owner_id).sort(byUrgency) };
}
function render() {
  if (!S) return;
  const R = reminders(), hot = new Set([...R.late, ...R.near]).size;
  document.title = (hot ? `(${hot}) ` : '') + '任务看板';
  $('#nav').innerHTML = VIEWS.map(([k, l]) => `<button data-act="go" data-v="${k}" ${view === k ? 'aria-current="page"' : ''}>${l}${k === 'remind' && hot ? `<span class="count hot">${hot}</span>` : ''}</button>`).join('');
  $('#me').innerHTML = `<option value="">未选择</option>` + opts(refs('people'), me);
  $('#notice').innerHTML = S.has_demo ? '<span>当前含有示例数据，人员均为虚构。</span><button data-act="clear-demo">清空示例数据</button>' : '';
  const keep = document.activeElement?.id === 'q' ? $('#q').selectionStart : null;
  $('#head').innerHTML = header();
  if (keep !== null && $('#q')) { $('#q').focus(); $('#q').setSelectionRange(keep, keep); }
  renderView();
}
function renderView() {
  const scroll = [...document.querySelectorAll('.cards')].map(e => e.scrollTop), box = $('#view'), top = box.scrollTop, left = box.scrollLeft;
  box.innerHTML = { board, list, calendar, fixed, remind, report: () => Report.view(), stats: () => Stats.view(), settings }[view]();
  document.querySelectorAll('.cards').forEach((e, i) => { e.scrollTop = scroll[i] || 0; });
  box.scrollTop = top; box.scrollLeft = left;
}
function header() {
  const title = `<h2>${label(VIEWS, view)}</h2>`, add = '<button class="primary" data-act="new-task">新建任务</button>';
  if (view === 'settings') return `<div class="bar">${title}</div>`;
  if (view === 'fixed') return `<div class="bar">${title}<button class="primary" data-act="new-fixed">新建固定工作</button></div>`;
  if (view === 'remind') return `<div class="bar">${title}${'Notification' in window && Notification.permission === 'default' ? '<button data-act="notify">开启桌面通知</button>' : ''}${add}</div>`;
  const sel = (k, l, list) => `<select data-filter="${k}" aria-label="${l}"><option value="">${l}</option>${opts(list, F[k])}</select>`;
  const filters = `<input id="q" type="search" placeholder="搜索任务" aria-label="搜索任务" value="${esc(F.q)}">
    ${sel('cat', '全部分类', refs('categories'))}${sel('dept', '全部科室', refs('depts'))}${sel('owner', '全部人员', [['none', '未分配'], ...refs('people', Number(F.owner))])}${sel('prio', '全部优先级', PRIO)}
    ${me ? `<button data-act="mine">${F.owner === me ? '查看全部' : '只看我的'}</button>` : ''}`;
  let extra = '';
  if (view === 'board') extra = `<label class="check">分组<select data-group>${opts([['status', '进展'], ['category_id', '分类'], ['dept_id', '责任科室'], ['owner_id', '责任人'], ['priority', '优先级']], groupBy)}</select></label>`;
  if ((view === 'board' && groupBy !== 'status') || view === 'list') extra += `<label class="check"><input type="checkbox" data-done ${showDone ? 'checked' : ''}>显示已完成</label>`;
  if (view === 'list') extra += '<button data-act="list-csv">导出 CSV</button>';
  if (view === 'report') extra = Report.header();
  if (view === 'calendar') extra = `<button data-act="month" data-n="-1" aria-label="上个月">‹</button><b>${month.getFullYear()} 年 ${month.getMonth() + 1} 月</b><button data-act="month" data-n="1" aria-label="下个月">›</button><button data-act="month" data-n="0">今天</button>`;
  return `<div class="bar">${title}${extra}${add}</div>${view === 'stats' ? Stats.header() : ''}<div class="bar">${filters}</div>`;
}

/* ---------- 看板 ---------- */
function card(t) {
  const ck = t.checklist, p = find('people', t.owner_id);
  return `<button class="card" draggable="true" data-act="open" data-id="${t.id}">
    <span class="row">${taskCat(t)}${t.priority >= 3 ? `<span class="p${t.priority}">${label(PRIO, t.priority)}</span>` : ''}</span>
    <b>${esc(t.title)}</b>
    ${t.status !== 'done' && t.progress ? `<span class="row"><span class="meter"><i style="width:${t.progress}%"></i></span>${t.progress}%</span>` : ''}
    <span class="row"><span class="who">${p ? `<span class="av" aria-hidden="true">${esc([...p.name][0])}</span>${esc(p.name)}` : '未分配'}${t.helpers.length ? ` +${t.helpers.length}` : ''}</span>${t.status === 'done' ? `<span>${esc((t.done_at || '').slice(5, 10).replace('-', '/'))} 完成</span>` : dueText(t)}</span>
    <span class="row"><span>${esc(name('depts', t.dept_id) || '未指定科室')}</span><span>${ck.length ? `清单 ${ck.filter(x => x.done).length}/${ck.length} · ` : ''}${t.hours} 小时</span></span></button>`;
}
function board() {
  let ts = filtered();
  if (groupBy !== 'status' && !showDone) ts = ts.filter(t => t.status !== 'done');
  const owners = S.people.filter(p => p.active || ts.some(t => t.owner_id === p.id)).map(p => [p.id, p.name + (p.active ? '' : '（已停用）')]);
  const src = { status: STATUS, priority: PRIO, category_id: [...refs('categories'), ['', '未分类']], dept_id: [...refs('depts'), ['', '未指定科室']], owner_id: [['', '未分配'], ...owners] }[groupBy];
  return `<div class="board">${src.map(([k, l]) => {
    let list = ts.filter(t => String(t[groupBy] ?? '') === String(k)).sort(byUrgency), more = '';
    const n = list.length;
    if (k === 'done') {
      list.sort((a, b) => (b.done_at || '').localeCompare(a.done_at || ''));
      if (n > 20 && !moreDone) { list = list.slice(0, 20); more = `<button class="plain" data-act="more-done">显示其余 ${n - 20} 件</button>`; }
    }
    return `<div class="col" data-key="${k}"><h3>${esc(l)}<span class="count">${n}</span><button class="plain" data-act="new-in" data-key="${k}" aria-label="在“${esc(l)}”中新建">＋</button></h3><div class="cards">${list.map(card).join('') || '<p class="empty">暂无任务</p>'}${more}</div></div>`;
  }).join('')}</div>`;
}

/* ---------- 列表 ---------- */
const COLS = [['title', '任务', t => t.title], ['category_id', '分类', t => name('categories', t.category_id)], ['status', '进展', t => STATUS.findIndex(s => s[0] === t.status)],
  ['progress', '进度', t => t.progress], ['priority', '优先级', t => t.priority], ['dept_id', '责任科室', t => name('depts', t.dept_id)], ['owner_id', '责任人', t => name('people', t.owner_id)],
  ['start_date', '开始', t => t.start_date || ''], ['due_date', '截止', t => t.due_date || '9999'], ['hours', '工时', t => t.hours]];
function listRows() {
  const f = COLS.find(c => c[0] === sort[0])[2];
  return filtered().filter(t => showDone || t.status !== 'done').sort((a, b) => { const x = f(a), y = f(b); return (typeof x === 'number' ? x - y : x.localeCompare(y, 'zh-CN')) * sort[1] || a.id - b.id; });
}
function list() {
  const ts = listRows();
  return `<div class="panel"><table><tr>${COLS.map(([k, l]) => `<th ${sort[0] === k ? `aria-sort="${sort[1] > 0 ? 'ascending' : 'descending'}"` : ''}><button data-act="sort" data-k="${k}">${l}${sort[0] === k ? (sort[1] > 0 ? ' ↑' : ' ↓') : ''}</button></th>`).join('')}</tr>
  ${ts.map(t => `<tr><td class="t"><button class="link" data-act="open" data-id="${t.id}">${esc(t.title)}</button></td><td>${taskCat(t)}</td>
    <td><select data-status="${t.id}" aria-label="进展">${opts(STATUS, t.status)}</select></td><td class="num">${t.progress}%</td><td class="p${t.priority}">${label(PRIO, t.priority)}</td>
    <td>${esc(name('depts', t.dept_id) || '—')}</td><td>${esc(name('people', t.owner_id) || '未分配')}</td><td>${t.start_date || '—'}</td>
    <td>${t.due_date || '—'} ${isLate(t) ? dueText(t) : esc(t.due_time)}</td><td class="num">${t.hours}</td></tr>`).join('')}</table>${ts.length ? '' : '<p class="empty" style="padding:16px">没有符合条件的任务</p>'}</div>`;
}
function csv(file, data) {
  const cell = v => { v = String(v ?? ''); if (/^[=+\-@]/.test(v)) v = "'" + v; return `"${v.replace(/"/g, '""')}"`; };
  download(file + '.csv', '\ufeff' + data.map(r => r.map(cell).join(',')).join('\r\n'), 'text/csv');
}
function download(file, text, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = file; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/* ---------- 日历 ---------- */
function gridStart() { const f = new Date(month.getFullYear(), month.getMonth(), 1); return addDays(f, -((f.getDay() + 6) % 7)); }
function gridDays() { const s = gridStart(), end = new Date(month.getFullYear(), month.getMonth() + 1, 0), out = []; for (let i = 0; i < 42 && (i % 7 || addDays(s, i) <= end); i++) out.push(addDays(s, i)); return out; }
async function loadPlans() { const g = gridDays(); plans = await api('GET', `upcoming?from=${iso(g[0])}&to=${iso(g[g.length - 1])}`); }
// 按当前筛选条件取尚未生成的固定工作
function planRows(list) {
  return list.map(p => ({ ...p, t: find('templates', p.template_id) })).filter(p => p.t && (!F.cat || String(p.t.category_id) === F.cat) && (!F.dept || String(p.t.dept_id) === F.dept)
    && (!F.owner || String(p.t.owner_id ?? 'none') === F.owner || p.t.helpers.includes(Number(F.owner))) && (!F.prio || String(p.t.priority) === F.prio) && p.t.title.toLowerCase().includes(F.q.trim().toLowerCase()));
}
function calendar() {
  const ts = filtered(), ps = planRows(plans);
  return `<p class="hint" style="margin-bottom:8px">按截止日期显示。虚线为尚未生成的固定工作。</p><div class="cal">${WEEK.map(w => `<div class="dow">周${w}</div>`).join('')}${gridDays().map(d => {
    const k = iso(d);
    return `<div class="${d.getMonth() !== month.getMonth() ? 'out' : ''} ${k === today() ? 'today' : ''}"><span class="d">${d.getDate()}${k === today() ? ' 今天' : ''}</span>
    ${ts.filter(t => t.due_date === k).sort(byUrgency).map(t => `<button class="chip ${t.status === 'done' ? 'done' : ''}" data-act="open" data-id="${t.id}" title="${esc(t.title)}"><i class="sw" style="background:var(--c${find('categories', t.category_id)?.slot || 0})"></i><span>${esc((t.due_time ? t.due_time + ' ' : '') + t.title)}</span></button>`).join('')}
    ${ps.filter(p => p.due_date === k).map(p => `<button class="chip plan" data-act="open-fixed" data-id="${p.t.id}" title="${esc(p.t.title)}"><span>${esc((p.t.due_time ? p.t.due_time + ' ' : '') + p.t.title)}</span></button>`).join('')}</div>`;
  }).join('')}</div>`;
}

/* ---------- 固定工作 ---------- */
function ruleText(r) {
  const d = r.day === -1 ? '最后一天' : r.day + ' 日';
  const s = { daily: '每天', workday: '每个工作日', weekly: '每周' + r.weekdays.map(x => WEEK[x - 1]).join('、'), monthly: '每月' + d, quarterly: `每季度第 ${r.month} 个月${d}`, yearly: `每年 ${r.month} 月${d}` }[r.freq];
  return s + ({ before: '，遇周末提前', after: '，遇周末顺延' }[r.weekend] || '');
}
function fixed() {
  if (!S.templates.length) return '<p class="empty">还没有固定工作。新建后，系统会按周期自动生成任务并提醒责任人。</p>';
  return `<div class="panel"><table><tr><th>固定工作</th><th>分类</th><th>周期</th><th>时间</th><th>责任科室</th><th>责任人</th><th>提前生成</th><th>提醒</th><th></th></tr>
  ${S.templates.map(t => `<tr class="${t.active ? '' : 'off'}"><td class="t"><button class="link" data-act="open-fixed" data-id="${t.id}">${esc(t.title)}</button></td><td>${taskCat(t)}</td><td>${ruleText(t.rule)}</td><td>${t.due_time || '全天'}</td>
  <td>${esc(name('depts', t.dept_id) || '—')}</td><td>${esc(name('people', t.owner_id) || '未分配')}</td><td>${t.rule.lead_days ? t.rule.lead_days + ' 天' : '当天'}</td><td>${label(REMIND, t.remind_min)}</td>
  <td><button data-act="toggle-fixed" data-id="${t.id}">${t.active ? '停用' : '启用'}</button></td></tr>`).join('')}</table></div>`;
}

/* ---------- 提醒 ---------- */
function remind() {
  const R = reminders(), sec = (h, ts, empty) => `<div class="group"><h3>${h} <span class="count">${ts.length}</span></h3>${ts.length ? `<div class="panel"><table>${ts.map(t => `<tr><td class="t"><button class="link" data-act="open" data-id="${t.id}">${esc(t.title)}</button></td><td>${taskCat(t)}</td><td>${esc(name('depts', t.dept_id) || '—')}</td><td>${esc(name('people', t.owner_id) || '未分配')}</td><td>${dueText(t)}</td><td><button data-act="finish" data-id="${t.id}">完成</button></td></tr>`).join('')}</table></div>` : `<p class="empty">${empty}</p>`}</div>`;
  const p = 'Notification' in window ? Notification.permission : 'denied';
  return `<p class="hint" style="margin-bottom:14px">${p === 'granted' ? '桌面通知已开启。' : p === 'denied' ? '浏览器未允许桌面通知，提醒只在本页面内显示。' : '桌面通知尚未开启。'}看板页面保持打开时才能弹出提醒。</p>
    ${sec('已逾期', R.late, '没有逾期任务')}${sec('临近截止', R.near, '没有临近截止的任务')}${sec('待分配责任人', R.none, '所有任务都已分配')}`;
}
function checkReminders() {
  let seen; try { seen = JSON.parse(localStorage.getItem('seen')) || {}; } catch { seen = {}; }
  const n = new Date(), td = today(), fresh = [];
  for (const t of S.tasks) {
    if (t.status === 'done' || !t.due_date || t.remind_min < 0) continue;
    if (me && String(t.owner_id) !== me && !t.helpers.includes(Number(me))) continue;
    const ev = [];
    if (isLate(t)) ev.push([`${t.id}|late|${td}`, '已逾期']);
    else {
      if (t.due_date === td) ev.push([`${t.id}|day|${td}`, '今天截止']);
      if (n >= remindAt(t)) ev.push([`${t.id}|at|${t.due_date} ${t.due_time}|${t.remind_min}`, '即将到期']);
    }
    const news = ev.filter(e => !seen[e[0]]);
    news.forEach(e => { seen[e[0]] = td; });
    if (news.length) fresh.push([t, news[0][1]]);
  }
  const old = iso(addDays(n, -60));
  for (const k in seen) if (seen[k] < old) delete seen[k];
  localStorage.setItem('seen', JSON.stringify(seen));
  if (!fresh.length) return;
  const msgs = fresh.length > 3 ? [[null, `有 ${fresh.length} 项任务需要关注：${fresh.slice(0, 3).map(x => x[0].title).join('、')} 等`]] : fresh.map(([t, w]) => [t.id, `${w}：${t.title}${t.due_time ? '（' + t.due_time + '）' : ''}`]);
  for (const [id, m] of msgs) {
    toast(m, id);
    if ('Notification' in window && Notification.permission === 'granted') { const x = new Notification('任务提醒', { body: m }); x.onclick = () => { window.focus(); view = 'remind'; render(); }; }
  }
}

/* ---------- 设置 ---------- */
function settings() {
  const box = (t, h, hint, item) => `<div class="panel"><h3>${h}</h3><p class="hint">${hint}</p><ul>${S[t].map(x => `<li>${item(x)}<button class="plain" data-act="rename" data-t="${t}" data-id="${x.id}">改名</button><button class="plain danger" data-act="del-ref" data-t="${t}" data-id="${x.id}">删除</button></li>`).join('')}</ul>
    <form class="add" data-add="${t}"><input name="name" required maxlength="30" placeholder="新增${h}" aria-label="新增${h}">${t === 'people' ? `<select name="dept_id" aria-label="所属科室"><option value="">科室</option>${opts(refs('depts'))}</select>` : ''}<button>添加</button></form></div>`;
  return `<div class="sets">${box('people', '人员', '停用后不再出现在分配名单中，历史统计保留。', p => `<span class="${p.active ? '' : 'off'}">${esc(p.name)}</span><select data-pdept="${p.id}" aria-label="${esc(p.name)}的科室"><option value="">未指定</option>${opts(refs('depts'), p.dept_id)}</select><button class="plain" data-act="toggle-person" data-id="${p.id}">${p.active ? '停用' : '启用'}</button>`)}
    ${box('depts', '科室', '用于责任科室和统计。', d => `<span>${esc(d.name)}</span>`)}${box('categories', '分类', '前 8 个分类各有一种颜色，更多的显示为灰色。', catTag)}</div>`;
}

/* ---------- 弹窗 ---------- */
function openDlg(html) { const d = $('#dlg'); d.innerHTML = html; dirty = false; if (!d.open) d.showModal(); d.scrollTop = 0; }
function closeDlg(force) { if (!force && (dirty || $('#note')?.value.trim()) && !confirm('修改尚未保存，确定关闭吗？')) return; $('#dlg').close(); }
const sel = (n, l, list, v, none) => `<label>${l}<select name="${n}">${none ? `<option value="">${none}</option>` : ''}${opts(list, v)}</select></label>`;
const inp = (n, l, type, v, more = '') => `<label>${l}<input name="${n}" type="${type}" value="${esc(v)}" ${more}></label>`;
const common = t => `<label class="field wide">标题<input name="title" required maxlength="200" value="${esc(t.title)}"></label>
  <label class="field wide">说明<textarea name="descr" rows="2">${esc(t.descr)}</textarea></label>`;
const helpers = t => `<div class="field wide"><span class="hint">协办人</span><div class="picks">${refs('people').concat(S.people.filter(p => !p.active && t.helpers.includes(p.id)).map(p => [p.id, p.name])).map(([id, n]) => `<label><input type="checkbox" name="helpers" value="${id}" ${t.helpers.includes(id) ? 'checked' : ''}>${esc(n)}</label>`).join('') || '请先在设置中添加人员'}</div></div>`;
const item = (x = { text: '', done: false }) => `<div class="item"><input type="checkbox" ${x.done ? 'checked' : ''} aria-label="完成"><input type="text" value="${esc(x.text)}" placeholder="步骤内容" aria-label="步骤内容"><button type="button" class="plain" data-act="rm-item" aria-label="删除步骤">×</button></div>`;

function taskForm(t) {
  if (!t) return;
  t = { title: '', descr: '', status: 'backlog', priority: 2, progress: 0, hours: 1, helpers: [], checklist: [], remind_min: 1440, start_date: today(), due_time: '', assigner_id: Number(me) || null, ...t };
  openDlg(`<form data-form="tasks" data-id="${t.id || ''}"><h2>${t.id ? '任务详情' : '新建任务'}</h2>
  <div class="f">${common(t)}
    ${sel('category_id', '分类', refs('categories'), t.category_id, '未分类')}${sel('status', '进展', STATUS, t.status)}${sel('priority', '优先级', PRIO, t.priority)}
    ${sel('owner_id', '责任人', refs('people', t.owner_id), t.owner_id, '未分配')}${sel('dept_id', '责任科室', refs('depts'), t.dept_id, '未指定')}${sel('assigner_id', '交办人', refs('people', t.assigner_id), t.assigner_id, '未指定')}
    ${helpers(t)}
    ${inp('start_date', '开始日期', 'date', t.start_date)}${inp('due_date', '截止日期', 'date', t.due_date)}${inp('due_time', '截止时间（可不填）', 'time', t.due_time)}
    ${sel('remind_min', '提醒', REMIND, t.remind_min)}${inp('hours', '工作量（小时）', 'number', t.hours, 'min="0" max="10000" step="0.5" required')}
    <label>进度 <output>${t.progress}%</output><input name="progress" type="range" min="0" max="100" step="5" value="${t.progress}"></label>
    ${t.status === 'done' ? inp('done_at', '完成时间', 'datetime-local', (t.done_at || '').slice(0, 16)) : ''}
    <div class="field wide"><span class="hint">步骤清单</span><div id="items">${t.checklist.map(item).join('')}</div><button type="button" data-act="add-item" style="width:auto;justify-self:start">添加步骤</button></div>
  </div>
  ${t.id ? '<div><h3 style="font-size:15px">进展记录</h3><div class="add" style="margin-bottom:8px"><input id="note" placeholder="填写最新进展" aria-label="填写最新进展"><button type="button" data-act="add-note">记录</button></div><ul class="logs" id="logs"></ul></div>' : ''}
  <p class="err" role="alert"></p>
  <div class="foot">${t.id ? '<button type="button" class="plain danger" data-act="del-task">删除</button>' : ''}<button type="button" data-act="close">取消</button><button class="primary">保存</button></div></form>`);
  if (t.id) api('GET', `tasks/${t.id}/logs`).then(showLogs).catch(e => toast(e.message));
}
function showLogs(ls) { const u = $('#logs'); if (u) u.innerHTML = ls.map(l => `<li class="${l.kind === 'note' ? '' : 'event'}"><time>${esc(l.at.slice(0, 16).replace('T', ' '))}${l.actor ? ' ' + esc(l.actor) : ''}</time>${esc(l.text)}</li>`).join('') || '<li class="event">暂无记录</li>'; }

function fixedForm(t) {
  t = { title: '', descr: '', priority: 2, hours: 1, helpers: [], remind_min: 1440, due_time: '', ...t };
  const r = t.rule || { freq: 'weekly', weekdays: [1], day: 1, month: 1, weekend: 'none', lead_days: 3, start_date: today() };
  openDlg(`<form data-form="templates" data-id="${t.id || ''}"><h2>${t.id ? '固定工作' : '新建固定工作'}</h2>
  <div class="f">${common(t)}
    ${sel('freq', '周期', FREQ, r.freq)}
    <label data-for="quarterly">季度内第几个月<select name="qmonth">${opts([[1, '第 1 个月'], [2, '第 2 个月'], [3, '第 3 个月']], r.month)}</select></label>
    <label data-for="yearly">月份<select name="ymonth">${opts([...Array(12)].map((_, i) => [i + 1, i + 1 + ' 月']), r.month)}</select></label>
    <label data-for="monthly quarterly yearly">日期<select name="day">${opts([...Array(31)].map((_, i) => [i + 1, i + 1 + ' 日']).concat([[-1, '最后一天']]), r.day)}</select></label>
    <div class="field wide" data-for="weekly"><span class="hint">星期</span><div class="picks">${WEEK.map((w, i) => `<label><input type="checkbox" name="weekdays" value="${i + 1}" ${r.weekdays.includes(i + 1) ? 'checked' : ''}>周${w}</label>`).join('')}</div></div>
    ${inp('due_time', '时间（可不填）', 'time', t.due_time)}
    <label data-for="monthly quarterly yearly">遇周末<select name="weekend">${opts([['none', '不调整'], ['before', '提前到周五'], ['after', '顺延到周一']], r.weekend)}</select></label>
    ${inp('lead_days', '提前几天生成任务', 'number', r.lead_days, 'min="0" max="90" required')}
    ${sel('remind_min', '提醒', REMIND, t.remind_min)}
    ${inp('start_date', '开始执行', 'date', r.start_date)}${inp('end_date', '结束执行（可不填）', 'date', r.end_date)}
    ${sel('category_id', '分类', refs('categories'), t.category_id, '未分类')}${sel('owner_id', '责任人', refs('people', t.owner_id), t.owner_id, '未分配')}${sel('dept_id', '责任科室', refs('depts'), t.dept_id, '未指定')}
    ${sel('priority', '优先级', PRIO, t.priority)}${inp('hours', '每次工作量（小时）', 'number', t.hours, 'min="0" max="10000" step="0.5" required')}${helpers(t)}
  </div><p class="hint">不识别法定节假日和调休。修改后只影响以后生成的任务。</p><p class="err" role="alert"></p>
  <div class="foot">${t.id ? '<button type="button" class="plain danger" data-act="del-fixed">删除</button>' : ''}<button type="button" data-act="close">取消</button><button class="primary">保存</button></div></form>`);
  syncFreq();
}
function syncFreq() { const f = $('#dlg [name=freq]')?.value; document.querySelectorAll('#dlg [data-for]').forEach(e => { e.hidden = !e.dataset.for.split(' ').includes(f); }); }

function readForm(form) {
  const d = Object.fromEntries(new FormData(form)), many = n => [...form.querySelectorAll(`[name=${n}]:checked`)].map(x => Number(x.value));
  d.helpers = many('helpers').filter(x => String(x) !== d.owner_id);
  if (form.dataset.form === 'tasks') {
    d.checklist = [...form.querySelectorAll('.item')].map(e => ({ text: e.children[1].value.trim(), done: e.children[0].checked })).filter(x => x.text);
    return d;
  }
  d.rule = { freq: d.freq, weekdays: many('weekdays'), day: d.day, month: d.freq === 'quarterly' ? d.qmonth : d.ymonth, weekend: ['monthly', 'quarterly', 'yearly'].includes(d.freq) ? d.weekend : 'none', lead_days: d.lead_days, start_date: d.start_date, end_date: d.end_date };
  return d;
}

/* ---------- 事件 ---------- */
const formId = () => $('#dlg form').dataset.id;
const ACT = {
  go: async e => { view = e.v; await loadView(); render(); $('#view').scrollTop = 0; },
  open: e => taskForm(find('tasks', +e.id)),
  'new-task': () => taskForm({}),
  'new-in': e => taskForm({ [groupBy]: groupBy === 'status' ? e.key : Number(e.key) || null, ...(groupBy === 'owner_id' && e.key ? { dept_id: find('people', +e.key).dept_id, status: 'todo' } : {}) }),
  'more-done': () => { moreDone = true; renderView(); },
  'new-fixed': () => fixedForm({}),
  'open-fixed': e => fixedForm(find('templates', +e.id)),
  'toggle-fixed': e => act(() => api('PATCH', 'templates/' + e.id, { active: find('templates', +e.id).active ? 0 : 1 })),
  finish: e => act(() => api('PATCH', 'tasks/' + e.id, { status: 'done' })),
  mine: () => { F.owner = F.owner === me ? '' : me; render(); },
  sort: e => { sort = [e.k, sort[0] === e.k ? -sort[1] : 1]; renderView(); },
  month: async e => { month = +e.n ? new Date(month.getFullYear(), month.getMonth() + +e.n, 1) : new Date(); await loadPlans(); render(); },
  notify: async () => { await Notification.requestPermission(); render(); },
  close: () => closeDlg(),
  'add-item': () => { $('#items').insertAdjacentHTML('beforeend', item()); $('#items').lastElementChild.children[1].focus(); dirty = true; },
  'rm-item': (_, el) => { el.parentElement.remove(); dirty = true; },
  'add-note': async () => { const i = $('#note'); if (!i.value.trim()) return i.focus(); showLogs(await api('POST', `tasks/${formId()}/logs`, { text: i.value })); i.value = ''; },
  'del-task': async () => { if (confirm('删除这项任务及其进展记录？此操作不能撤销。') && await act(() => api('DELETE', 'tasks/' + formId()))) closeDlg(true); },
  'del-fixed': async () => { if (confirm('删除这项固定工作？已生成的任务会保留。') && await act(() => api('DELETE', 'templates/' + formId()))) closeDlg(true); },
  'clear-demo': () => { if (confirm('清空所有示例任务、固定工作和人员？您自己添加的内容会保留。')) act(() => api('POST', 'clear-demo')); },
  rename: e => { const n = prompt('新名称', name(e.t, +e.id)); if (n?.trim()) act(() => api('PATCH', `${e.t}/${e.id}`, { name: n })); },
  'del-ref': e => { if (confirm(`删除“${name(e.t, +e.id)}”？`)) act(() => api('DELETE', `${e.t}/${e.id}`)); },
  'toggle-person': e => act(() => api('PATCH', 'people/' + e.id, { active: find('people', +e.id).active ? 0 : 1 })),
  'report-move': async e => { Report.offset = +e.n ? Report.offset + +e.n : 0; await Report.load(); render(); },
  'report-copy': () => Report.copy(),
  'report-save': () => Report.save(),
  'stats-csv': () => Stats.csv(),
  'list-csv': () => csv('任务清单_' + today(), [['任务', '说明', '分类', '进展', '进度', '优先级', '责任科室', '责任人', '协办人', '开始', '截止', '工时', '完成时间'],
    ...listRows().map(t => [t.title, t.descr, name('categories', t.category_id), label(STATUS, t.status), t.progress + '%', label(PRIO, t.priority), name('depts', t.dept_id), name('people', t.owner_id), t.helpers.map(h => name('people', h)).join('、'), t.start_date, t.due_date && `${t.due_date} ${t.due_time}`.trim(), t.hours, t.done_at?.slice(0, 16).replace('T', ' ')])]),
};
document.addEventListener('click', async e => {
  const b = e.target.closest('[data-act]');
  if (!b) return;
  try { await ACT[b.dataset.act](b.dataset, b); } catch (x) { toast(x.message); }
});
document.addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.target;
  if (f.dataset.add) { const t = f.dataset.add; if (await act(() => api('POST', t, Object.fromEntries(new FormData(f))))) $(`[data-add=${t}] input`).focus(); return; }
  const { form, id } = f.dataset, btn = f.querySelector('.foot .primary');
  btn.disabled = true;
  try { await api(id ? 'PATCH' : 'POST', form + (id ? '/' + id : ''), readForm(f)); } catch (x) { f.querySelector('.err').textContent = x.message; btn.disabled = false; return; }
  const note = $('#note')?.value.trim();
  await act(async () => { if (note) await api('POST', `tasks/${id}/logs`, { text: note }); });
  closeDlg(true);
});
document.addEventListener('input', e => {
  const t = e.target;
  if (t.id === 'q') { F.q = t.value; renderView(); }
  if (t.closest('dialog') && t.id !== 'note') dirty = true;
  if (t.name === 'progress') t.parentElement.querySelector('output').textContent = t.value + '%';
});
document.addEventListener('change', e => {
  const t = e.target, d = t.dataset;
  if (d.filter) { F[d.filter] = t.value; render(); }
  else if ('group' in d) { groupBy = t.value; render(); }
  else if ('done' in d) { showDone = t.checked; renderView(); }
  else if ('report' in d) { Report.type = t.value; Report.offset = 0; Report.load().then(render).catch(x => toast(x.message)); }
  else if (d.stat) { Stats.change(d.stat, t.value); render(); }
  else if (d.status) act(() => api('PATCH', 'tasks/' + d.status, { status: t.value }));
  else if (d.pdept) act(() => api('PATCH', 'people/' + d.pdept, { dept_id: t.value }));
  else if (t.id === 'me') { me = t.value; localStorage.setItem('me', me); F.owner = ''; render(); }
  else if (t.name === 'freq') syncFreq();
  else if (t.name === 'owner_id' && t.value) { const p = find('people', +t.value); if (p.dept_id) t.form.elements.dept_id.value = p.dept_id; const s = t.form.elements.status; if (s?.value === 'backlog') s.value = 'todo'; }
});
document.addEventListener('keydown', e => { if (e.target.id === 'note' && e.key === 'Enter' && !e.isComposing) { e.preventDefault(); ACT['add-note']().catch(x => toast(x.message)); } });
// 浏览器会让连按的 Esc 跳过 cancel 直接关闭弹窗，所以在按键时就接管
document.addEventListener('keydown', e => { if (e.key !== 'Escape' || e.isComposing || !$('#dlg').open) return; e.preventDefault(); if (!e.repeat) closeDlg(); });
$('#dlg').addEventListener('cancel', e => { e.preventDefault(); closeDlg(); });

document.addEventListener('dragstart', e => { const c = e.target.closest?.('.card'); if (!c) return; dragId = +c.dataset.id; e.dataTransfer.setData('text/plain', c.dataset.id); e.dataTransfer.effectAllowed = 'move'; c.classList.add('dragging'); });
document.addEventListener('dragend', () => { dragId = null; document.querySelectorAll('.dragging,.over').forEach(x => x.classList.remove('dragging', 'over')); });
document.addEventListener('dragover', e => { const c = e.target.closest?.('.col'); document.querySelectorAll('.over').forEach(x => x !== c && x.classList.remove('over')); if (c && dragId) { e.preventDefault(); c.classList.add('over'); } });
document.addEventListener('drop', e => {
  const c = e.target.closest?.('.col'); if (!c || !dragId) return;
  e.preventDefault();
  const id = dragId, key = c.dataset.key; dragId = null;
  if (String(find('tasks', id)[groupBy] ?? '') === key) return;
  const dept = groupBy === 'owner_id' && find('people', Number(key))?.dept_id;
  act(() => api('PATCH', 'tasks/' + id, { [groupBy]: key, ...(dept ? { dept_id: dept } : {}) }));
});
document.addEventListener('pointermove', e => {
  const t = e.target.closest?.('[data-tip]'), tip = $('#tip'); tip.hidden = !t; if (!t) return;
  tip.textContent = t.dataset.tip;
  tip.style.left = Math.min(e.clientX + 12, innerWidth - tip.offsetWidth - 8) + 'px'; tip.style.top = Math.min(e.clientY + 14, innerHeight - tip.offsetHeight - 8) + 'px';
});

async function refresh() {
  try { await load(); } catch (e) { if (!S) $('#view').innerHTML = `<p class="empty">${esc(e.message)}</p>`; return; }
  const busy = dragId || ['SELECT', 'INPUT'].includes(document.activeElement?.tagName) && !$('#dlg').open;
  if (!busy) render();
  checkReminders();
}
refresh();
setInterval(refresh, 30000);
