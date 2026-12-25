'use strict';
// 周报月报。以所选周期结束时的情况为准：之后才完成的任务，在该期仍算未完成。
const Report = {
  type: 'week', offset: 0, plans: [],

  // k = 0 本期，1 下期
  range(k = 0) {
    const t = new Date(), n = this.offset + k;
    if (this.type === 'month') return [new Date(t.getFullYear(), t.getMonth() + n, 1), new Date(t.getFullYear(), t.getMonth() + n + 1, 0)].map(iso);
    const mon = addDays(t, -((t.getDay() + 6) % 7) + n * 7);
    return [mon, addDays(mon, 6)].map(iso);
  },
  word(k = 0) { return (k ? '下' : '本') + (this.type === 'week' ? '周' : '月'); },

  async load() {
    const from = [this.range()[0], today()].sort()[1], to = this.range(1)[1];
    this.plans = from <= to ? await api('GET', `upcoming?from=${from}&to=${to}`) : [];
  },

  data() {
    const [from, to] = this.range(), [nFrom, nTo] = this.range(1), ts = filtered();
    const doneDay = t => t.status === 'done' ? (t.done_at || '').slice(0, 10) : '';
    const open = ts.filter(t => !doneDay(t) || doneDay(t) > to);
    const plans = (a, b) => planRows(this.plans).filter(p => p.due_date >= a && p.due_date <= b).map(p => ({ ...p.t, plan: true, due_date: p.due_date, template_id: p.t.id }));
    const now = open.filter(t => t.due_date && t.due_date <= to);
    // 下期：时间段与下期有重叠的未完成任务；没有开始日期的只看截止日
    const next = open.filter(t => !now.includes(t) && (t.start_date ? t.start_date <= nTo : t.due_date && t.due_date <= nTo));
    return { from, to, nFrom, nTo,
      done: this.merge(ts.filter(t => doneDay(t) >= from && doneDay(t) <= to), doneDay),
      now: this.merge([...now, ...plans(from, to)], t => t.due_date), next: this.merge([...next, ...plans(nFrom, nTo)], t => t.due_date || ''),
      undated: open.filter(t => !t.due_date && !t.start_date).length };
  },

  // 同一项固定工作的多次任务合成一行
  merge(list, when) {
    const m = new Map();
    for (const t of list) {
      const k = t.template_id ? `f${t.template_id}|${t.owner_id}` : 't' + t.id;
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(t);
    }
    const order = id => { const i = S.categories.findIndex(c => c.id === id); return i < 0 ? 999 : i; };
    return [...m.values()].map(g => { g.sort((a, b) => when(a).localeCompare(when(b))); return { t: g[0], all: g, dates: g.map(when).filter(Boolean), late: g.filter(t => !t.plan && isLate(t)).length }; })
      .sort((a, b) => order(a.t.category_id) - order(b.t.category_id) || (a.dates[0] || '9').localeCompare(b.dates[0] || '9'));
  },

  when(r) {
    const s = r.dates.map(d => `${+d.slice(5, 7)}/${+d.slice(8)}`), n = s.length;
    return !n ? '未设截止' : n === 1 ? s[0] : n <= 3 ? s.join('、') : `${s[0]} 至 ${s[n - 1]}，共 ${n} 次`;
  },
  state(r, kind) {
    if (kind === 'done') return '已完成';
    if (r.late) return r.all.length > 1 ? `${r.late} 次已逾期` : '已逾期';
    if (r.all.every(t => t.plan)) return '固定工作';
    if (r.all.length > 1) return '';
    return label(STATUS, r.t.status) + (r.t.status !== 'done' && r.t.progress ? ` ${r.t.progress}%` : '');
  },
  count(rows) { return rows.reduce((s, r) => s + r.all.length, 0); },
  sections(D) {
    return [['done', `${this.word()}已完成`, D.done, '完成'], ['now', `${this.word()}要做完`, D.now, '截止'], ['next', `${this.word(1)}要做`, D.next, '截止']];
  },
  title(D) { return `${this.type === 'week' ? '周报' : '月报'}（${D.from} 至 ${D.to}）`; },
  summary(D) {
    const late = D.now.reduce((s, r) => s + r.late, 0), hours = round1(D.done.reduce((s, r) => s + r.all.reduce((x, t) => x + t.hours, 0), 0));
    return `${this.word()}已完成 ${this.count(D.done)} 件，工作量 ${hours} 小时；还有 ${this.count(D.now)} 件要在${this.word()}做完${late ? `，其中 ${late} 件已逾期` : ''}；${this.word(1)}要做 ${this.count(D.next)} 件。`;
  },

  text() {
    const D = this.data(), scope = [name('categories', +F.cat), name('depts', +F.dept), F.owner === 'none' ? '未分配' : name('people', +F.owner)].filter(Boolean).join('、');
    return [this.title(D) + (scope ? ` ${scope}` : ''), '', this.summary(D), ...this.sections(D).flatMap(([kind, h, rows, verb], i) => ['', `${'一二三'[i]}、${h}`,
      ...(rows.length ? rows.map((r, j) => `${j + 1}. 【${name('categories', r.t.category_id) || '未分类'}】${r.t.title}（${[name('people', r.t.owner_id) || '未分配', name('depts', r.t.dept_id), this.when(r) + (r.dates.length && r.dates.length <= 3 ? ` ${verb}` : ''), kind === 'done' ? '' : this.state(r, kind)].filter(Boolean).join('，')}）`) : ['无'])])].join('\n');
  },

  header() {
    const D = this.range();
    return `<select data-report aria-label="报告类型">${opts([['week', '周报'], ['month', '月报']], this.type)}</select>
      <button data-act="report-move" data-n="-1" aria-label="上一期">‹</button><b>${D[0]} 至 ${D[1]}</b><button data-act="report-move" data-n="1" aria-label="下一期">›</button><button data-act="report-move" data-n="0">${this.word()}</button>
      <button data-act="report-copy">复制文字</button><button data-act="report-save">下载文本</button>`;
  },

  view() {
    const D = this.data();
    return `<p style="margin-bottom:14px">${this.summary(D)}</p>${this.sections(D).map(([kind, h, rows, verb]) => `<div class="group"><h3>${h} <span class="count">${this.count(rows)}</span></h3>${rows.length ? `<div class="panel"><table>
      <tr><th>任务</th><th>分类</th><th>责任科室</th><th>责任人</th><th>${verb}日期</th><th>情况</th></tr>
      ${rows.map(r => `<tr><td class="t"><button class="link" data-act="${r.t.plan ? 'open-fixed' : 'open'}" data-id="${r.t.id}">${esc(r.t.title)}</button></td><td>${taskCat(r.t)}</td><td>${esc(name('depts', r.t.dept_id) || '—')}</td><td>${esc(name('people', r.t.owner_id) || '未分配')}</td><td>${this.when(r)}</td><td>${kind !== 'done' && r.late ? `<span class="due late">${this.state(r, kind)}</span>` : this.state(r, kind)}</td></tr>`).join('')}</table></div>` : '<p class="empty">无</p>'}</div>`).join('')}
      ${D.undated ? `<p class="hint">另有 ${D.undated} 件未完成任务没有设日期，未列入。</p>` : ''}`;
  },

  async copy() {
    try { await navigator.clipboard.writeText(this.text()); } catch { throw new Error('浏览器不允许复制，请改用“下载文本”'); }
    toast('已复制，可直接粘贴到 Word 或微信');
  },
  save() { const [a, b] = this.range(); download(`${this.type === 'week' ? '周报' : '月报'}_${a}_${b}.txt`, '\ufeff' + this.text().replace(/\n/g, '\r\n'), 'text/plain'); },
};
