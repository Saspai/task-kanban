'use strict';
// 工作量统计。责任人计全部工作量；协办只单列件数，避免重复计算。
const Stats = {
  preset: '本季度', from: '', to: '', basis: 'done', measure: 'hours',
  PRESETS: ['本周', '本月', '上月', '本季度', '本年', '自定义'],

  range() {
    const t = new Date(), y = t.getFullYear(), m = t.getMonth();
    const wk = addDays(t, -((t.getDay() + 6) % 7)), q = m - m % 3;
    const r = {
      本周: [wk, addDays(wk, 6)], 本月: [new Date(y, m, 1), new Date(y, m + 1, 0)],
      上月: [new Date(y, m - 1, 1), new Date(y, m, 0)], 本季度: [new Date(y, q, 1), new Date(y, q + 3, 0)],
      本年: [new Date(y, 0, 1), new Date(y, 11, 31)],
    }[this.preset];
    if (r) [this.from, this.to] = r.map(iso);
    return [this.from, this.to];
  },

  when(t) { return this.basis === 'done' ? (t.status === 'done' ? (t.done_at || '').slice(0, 10) : '') : t.due_date || ''; },

  periods(from, to) {
    const a = day(from), b = day(to), n = Math.round((b - a) / 864e5) + 1, out = [];
    let d = a;
    while (d <= b) {
      let e;
      if (n <= 14) e = d;
      else if (n <= 100) e = addDays(d, 6 - (d.getDay() + 6) % 7);
      else e = new Date(d.getFullYear(), d.getMonth() + 1, 0);
      if (e > b) e = b;
      const s = `${d.getMonth() + 1}/${d.getDate()}`;
      out.push({ from: iso(d), to: iso(e),
        label: n <= 14 ? s : n <= 100 ? s + '起' : (n > 366 ? String(d.getFullYear()).slice(2) + '年' : '') + (d.getMonth() + 1) + '月',
        full: iso(d) === iso(e) ? iso(d) : `${iso(d)} 至 ${iso(e)}` });
      d = addDays(e, 1);
    }
    return out;
  },

  data() {
    const [from, to] = this.range();
    const all = filtered();
    const set = all.filter(t => { const w = this.when(t); return w && w >= from && w <= to; });
    const val = list => this.measure === 'hours' ? round1(list.reduce((s, t) => s + t.hours, 0)) : list.length;
    const people = S.people.filter(p => p.active || set.some(t => t.owner_id === p.id || t.helpers.includes(p.id)))
      .filter(p => !F.owner || String(p.id) === F.owner).filter(p => !F.dept || String(p.dept_id) === F.dept || set.some(t => t.owner_id === p.id))
      .map(p => {
        const own = set.filter(t => t.owner_id === p.id), done = own.filter(t => t.status === 'done');
        const dated = done.filter(t => t.due_date), open = all.filter(t => t.owner_id === p.id && t.status !== 'done');
        return { id: p.id, name: p.name, dept: name('depts', p.dept_id), own, v: val(own), n: own.length,
          hours: round1(own.reduce((s, t) => s + t.hours, 0)), done: done.length,
          ontime: dated.length ? Math.round(dated.filter(onTime).length / dated.length * 100) : null,
          open: open.length, late: open.filter(isLate).length, help: set.filter(t => t.helpers.includes(p.id)).length };
      }).sort((a, b) => b.v - a.v);
    const un = set.filter(t => !t.owner_id);
    if (un.length) people.push({ id: 0, name: '未分配', dept: '', own: un, v: val(un), n: un.length, hours: round1(un.reduce((s, t) => s + t.hours, 0)),
      done: un.filter(t => t.status === 'done').length, ontime: null, open: all.filter(t => !t.owner_id && t.status !== 'done').length,
      late: all.filter(t => !t.owner_id && isLate(t)).length, help: 0 });
    return { from, to, all, set, val, people, periods: this.periods(from, to) };
  },

  header() {
    const sel = (k, opts) => `<select data-stat="${k}" aria-label="${k === 'preset' ? '统计时间' : k === 'basis' ? '统计口径' : '统计单位'}">${opts.map(([v, l]) => `<option value="${v}" ${this[k] === v ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
    this.range();
    const custom = this.preset === '自定义' ? `<input type="date" data-stat="from" value="${this.from}" aria-label="开始日期"> 至 <input type="date" data-stat="to" value="${this.to}" aria-label="结束日期">` : `<span class="hint">${this.from} 至 ${this.to}</span>`;
    return `<div class="bar">${sel('preset', this.PRESETS.map(p => [p, p]))}${custom}
      ${sel('basis', [['done', '已完成（按完成日期）'], ['due', '全部安排（按截止日期）']])}
      ${sel('measure', [['hours', '按工时'], ['count', '按件数']])}</div>`;
  },

  change(k, v) {
    if ((k === 'from' || k === 'to') && !v) return;
    this[k] = v;
    if (this.from > this.to) { if (k === 'from') this.to = v; else this.from = v; }
  },

  bars(items, unit) {
    const max = Math.max(...items.map(i => i.v), 1);
    return items.map(i => `<div class="hb"><span title="${esc(i.name)}">${esc(i.name)}</span><div class="track">
      ${i.v ? `<div class="stack" style="width:${i.v / max * 82}%">${i.parts.filter(p => p.v).map(p =>
        `<i style="flex:${p.v};background:var(--c${p.slot})" data-tip="${esc(`${i.name}${p.name ? ' · ' + p.name : ''}\n${p.v} ${unit}`)}"></i>`).join('')}</div>` : ''}
      <em>${i.v}</em></div></div>`).join('') || '<p class="empty">暂无数据</p>';
  },

  view() {
    const D = this.data(), { set, val, people, periods } = D, unit = this.measure === 'hours' ? '小时' : '件';
    const done = set.filter(t => t.status === 'done'), dated = done.filter(t => t.due_date);
    const rate = dated.length ? Math.round(dated.filter(onTime).length / dated.length * 100) + '%' : '—';
    const cats = [...S.categories, { id: null, name: '未分类', slot: 0 }];
    const usedCats = cats.filter(c => set.some(t => (t.category_id || null) === c.id));
    const group = (list, key) => list.map(x => ({ name: x.name, v: val(set.filter(t => (t[key] || null) === x.id)), slot: 2 }))
      .filter(x => x.v).sort((a, b) => b.v - a.v).map(x => ({ ...x, parts: [{ v: x.v, slot: 2 }] }));
    const inP = (list, p) => list.filter(t => this.when(t) >= p.from && this.when(t) <= p.to);
    const totals = periods.map(p => val(inP(set, p))), tmax = Math.max(...totals, 1), peak = totals.indexOf(Math.max(...totals));
    const cells = people.map(p => periods.map(q => val(inP(p.own, q)))), cmax = Math.max(1, ...cells.flat());
    const every = Math.ceil(periods.length / 14);
    return `<div class="kpis">
      <div><span>${this.basis === 'done' ? '完成任务' : '安排任务'}</span><strong>${set.length}</strong> 件</div>
      <div><span>合计工时</span><strong>${round1(set.reduce((s, t) => s + t.hours, 0))}</strong> 小时</div>
      <div><span>按时完成率</span><strong>${rate}</strong></div>
      <div><span>当前逾期未办结</span><strong>${D.all.filter(isLate).length}</strong> 件</div></div>
    <div class="charts">
      <div class="box full"><h3>每人工作量</h3><p class="hint">单位：${unit}，按任务分类分段，计入责任人</p>
        <div class="legend">${usedCats.map(catTag).join('')}</div>
        ${this.bars(people.map(p => ({ name: p.name, v: p.v, parts: usedCats.map(c => ({ name: c.name, slot: c.slot, v: val(p.own.filter(t => (t.category_id || null) === c.id)) })) })), unit)}</div>
      <div class="box full"><h3>每人各时段工作量</h3><p class="hint">单位：${unit}，底色越浓工作量越大</p><div class="scroll"><table class="heat">
        <tr><th>人员</th>${periods.map(p => `<th title="${p.full}">${p.label}</th>`).join('')}<th>合计</th></tr>
        ${people.map((p, i) => `<tr><td>${esc(p.name)}</td>${cells[i].map((v, j) => `<td ${v ? `style="background:rgba(var(--heat),${(.08 + .42 * v / cmax).toFixed(2)})"` : 'class="off"'} data-tip="${esc(`${p.name}\n${periods[j].full}\n${v} ${unit}`)}">${v || '·'}</td>`).join('')}<td><b>${p.v}</b></td></tr>`).join('')}
        <tr><td>合计</td>${totals.map(v => `<td>${v}</td>`).join('')}<td><b>${val(set)}</b></td></tr></table></div></div>
      <div class="box full"><h3>工作量变化</h3><p class="hint">单位：${unit}</p><div class="vb">${periods.map((p, i) => `<div data-tip="${p.full}\n${totals[i]} ${unit}"><div class="plot">${i === peak && totals[i] ? `<em>${totals[i]}</em>` : ''}<i style="height:${totals[i] / tmax * 85}%"></i></div><small>${i % every ? '&nbsp;' : p.label}</small></div>`).join('')}</div></div>
      <div class="box"><h3>各科室工作量</h3><p class="hint">单位：${unit}</p>${this.bars(group([...S.depts, { id: null, name: '未指定' }], 'dept_id'), unit)}</div>
      <div class="box"><h3>各分类工作量</h3><p class="hint">单位：${unit}</p>${this.bars(group(cats, 'category_id'), unit)}</div>
      <div class="box full"><div class="bar"><h3 style="margin-right:auto">人员明细</h3><button data-act="stats-csv">导出 CSV</button></div>
        <p class="hint">“当前在办”和“当前逾期”为此刻的情况，不受统计时间影响</p><div class="scroll"><table>
        <tr>${this.COLS.map(([h], i) => `<th class="${i > 1 ? 'num' : ''}">${h}</th>`).join('')}</tr>
        ${people.map(p => `<tr>${this.COLS.map(([, f], i) => `<td class="${i > 1 ? 'num' : ''}">${esc(f(p))}</td>`).join('')}</tr>`).join('')}</table></div></div>
    </div>`;
  },

  COLS: [['人员', p => p.name], ['科室', p => p.dept], ['负责件数', p => p.n], ['工时', p => p.hours], ['已完成', p => p.done],
    ['按时率', p => p.ontime === null ? '—' : p.ontime + '%'], ['协办件数', p => p.help], ['当前在办', p => p.open], ['当前逾期', p => p.late]],

  csv() {
    const D = this.data();
    csv(`工作量统计_${D.from}_${D.to}`, [this.COLS.map(c => c[0]), ...D.people.map(p => this.COLS.map(c => c[1](p)))]);
  },
};
