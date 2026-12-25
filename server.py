#!/usr/bin/env python3
"""任务看板本地服务。只用 Python 标准库；数据存于 data/tasks.db。"""
import http.client
import json
import os
import re
import sqlite3
import sys
import threading
import time
import webbrowser
from datetime import date, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import recur

PACKED = getattr(sys, "frozen", False)  # 打包成 exe 运行
ROOT = sys._MEIPASS if PACKED else os.path.dirname(os.path.abspath(__file__))


def data_dir():
    """exe 可能被移动或替换，数据放在用户目录；源码运行时放在项目下。"""
    if PACKED:
        return os.path.join(os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"), "TaskKanban", "data")
    return os.path.join(ROOT, "data")


DATA = os.environ.get("TASKS_DATA") or data_dir()
DB = os.path.join(DATA, "tasks.db")
PORT = int(os.environ.get("PORT") or 8765)
LOCK = threading.RLock()
STATUSES = ["backlog", "todo", "doing", "review", "done"]
STATUS_NAMES = dict(zip(STATUSES, ["待分配", "待开始", "进行中", "待审核", "已完成"]))

SCHEMA = """
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS depts(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS categories(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, slot INTEGER);
CREATE TABLE IF NOT EXISTS people(id INTEGER PRIMARY KEY, name TEXT NOT NULL, dept_id INTEGER,
  active INTEGER NOT NULL DEFAULT 1, demo INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS templates(id INTEGER PRIMARY KEY, title TEXT NOT NULL, descr TEXT DEFAULT '',
  category_id INTEGER, dept_id INTEGER, owner_id INTEGER, helpers TEXT DEFAULT '[]', priority INTEGER DEFAULT 2,
  hours REAL DEFAULT 1, due_time TEXT DEFAULT '', remind_min INTEGER DEFAULT 1440, rule TEXT NOT NULL,
  last_occ TEXT, active INTEGER NOT NULL DEFAULT 1, demo INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS tasks(id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, descr TEXT DEFAULT '',
  category_id INTEGER, dept_id INTEGER, owner_id INTEGER, assigner_id INTEGER, helpers TEXT DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'backlog', priority INTEGER DEFAULT 2, progress INTEGER DEFAULT 0,
  hours REAL DEFAULT 1, start_date TEXT, due_date TEXT, due_time TEXT DEFAULT '', remind_min INTEGER DEFAULT 1440,
  checklist TEXT DEFAULT '[]', done_at TEXT, created_at TEXT NOT NULL,
  template_id INTEGER, occ TEXT, demo INTEGER NOT NULL DEFAULT 0, UNIQUE(template_id, occ));
CREATE TABLE IF NOT EXISTS logs(id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL, at TEXT NOT NULL,
  actor TEXT DEFAULT '', kind TEXT NOT NULL, text TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS logs_task ON logs(task_id);
"""
JSON_COLS = {"helpers", "checklist", "rule"}
FIELDS = {
    "depts": {"name"},
    "categories": {"name"},
    "people": {"name", "dept_id", "active"},
    "templates": {"title", "descr", "category_id", "dept_id", "owner_id", "helpers", "priority", "hours",
                  "due_time", "remind_min", "rule", "active"},
    "tasks": {"title", "descr", "category_id", "dept_id", "owner_id", "assigner_id", "helpers", "status", "priority",
              "progress", "hours", "start_date", "due_date", "due_time", "remind_min", "checklist", "done_at"},
}


class Bad(Exception):
    pass


def now():
    return datetime.now().isoformat(timespec="seconds")


def connect():
    c = sqlite3.connect(DB, check_same_thread=False)
    c.row_factory = sqlite3.Row
    return c


def row(r):
    d = dict(r)
    for k in JSON_COLS & d.keys():
        d[k] = json.loads(d[k] or "[]")
    return d


def rows(c, sql, *a):
    return [row(r) for r in c.execute(sql, a)]


def check(table, d):
    """校验并只保留允许写入的字段。"""
    d = {k: v for k, v in d.items() if k in FIELDS[table]}
    for k in ("name", "title"):
        if k in d:
            d[k] = str(d[k] or "").strip()
            if not d[k]:
                raise Bad("名称不能为空")
    for k in ("start_date", "due_date"):
        if k in d:
            d[k] = _date(d[k])
    if d.get("start_date") and d.get("due_date") and d["start_date"] > d["due_date"]:
        raise Bad("开始日期不能晚于截止日期")
    if "done_at" in d and d["done_at"]:
        try:
            datetime.fromisoformat(d["done_at"])
        except (ValueError, TypeError):
            raise Bad("完成时间格式不正确")
    if d.get("due_time") and not re.fullmatch(r"([01]\d|2[0-3]):[0-5]\d", str(d["due_time"])):
        raise Bad("时间格式不正确")
    if "status" in d and d["status"] not in STATUSES:
        raise Bad("未知状态")
    try:
        for k in ("category_id", "dept_id", "owner_id", "assigner_id"):
            if k in d:
                d[k] = int(d[k]) if d[k] else None
        for k, lo, hi in (("priority", 1, 4), ("progress", 0, 100), ("remind_min", -1, 525600), ("active", 0, 1)):
            if k in d:
                d[k] = max(lo, min(hi, int(d[k])))
        if "hours" in d:
            d["hours"] = float(d["hours"] or 0)
            if not 0 <= d["hours"] <= 10000:
                raise Bad("工时需在 0 到 10000 之间")
        if "helpers" in d:
            d["helpers"] = sorted({int(x) for x in d["helpers"]})
        if "checklist" in d:
            d["checklist"] = [{"text": str(x["text"]), "done": bool(x["done"])} for x in d["checklist"]]
    except (ValueError, TypeError, KeyError):
        raise Bad("数据格式不正确")
    if "rule" in d:
        d["rule"] = check_rule(d["rule"])
    return d


def _date(v):
    if not v:
        return None
    try:
        return date.fromisoformat(v).isoformat()
    except (ValueError, TypeError):
        raise Bad("日期格式不正确")


def check_rule(r):
    try:
        out = {"freq": r["freq"], "weekdays": sorted({int(x) for x in r.get("weekdays") or []}),
               "day": int(r.get("day") or 1), "month": int(r.get("month") or 1),
               "weekend": r.get("weekend") or "none", "lead_days": max(0, min(90, int(r.get("lead_days") or 0))),
               "start_date": _date(r.get("start_date")), "end_date": _date(r.get("end_date"))}
    except (KeyError, TypeError, ValueError, AttributeError):
        raise Bad("周期规则不完整")
    if out["freq"] not in ("daily", "workday", "weekly", "monthly", "quarterly", "yearly"):
        raise Bad("未知周期")
    if out["freq"] == "weekly" and not (out["weekdays"] and all(1 <= x <= 7 for x in out["weekdays"])):
        raise Bad("请至少选择一个星期几")
    if not (out["day"] == -1 or 1 <= out["day"] <= 31) or not 1 <= out["month"] <= 12:
        raise Bad("日期超出范围")
    if out["weekend"] not in ("none", "before", "after"):
        raise Bad("周末规则不正确")
    if out["start_date"] and out["end_date"] and out["start_date"] > out["end_date"]:
        raise Bad("开始日期不能晚于结束日期")
    return out


def enc(d):
    return {k: json.dumps(v, ensure_ascii=False) if k in JSON_COLS else v for k, v in d.items()}


def insert(c, table, d):
    d = enc(d)
    cur = c.execute("INSERT INTO %s(%s) VALUES(%s)" % (table, ",".join(d), ",".join("?" * len(d))), list(d.values()))
    return cur.lastrowid


def log(c, tid, actor, kind, text, at=None):
    c.execute("INSERT INTO logs(task_id,at,actor,kind,text) VALUES(?,?,?,?,?)", (tid, at or now(), actor, kind, text))


def get(c, table, i):
    r = c.execute("SELECT * FROM %s WHERE id=?" % table, (i,)).fetchone()
    if not r:
        raise Bad("记录不存在，可能已被删除")
    return row(r)


def check_refs(c, d, old=None):
    """新指定的人员、科室、分类必须存在。"""
    old = old or {}
    want = [(t, d[k]) for k, t in (("category_id", "categories"), ("dept_id", "depts"), ("owner_id", "people"),
                                   ("assigner_id", "people")) if d.get(k) and d[k] != old.get(k)]
    want += [("people", h) for h in d.get("helpers") or [] if h not in (old.get("helpers") or [])]
    for table, i in want:
        if not c.execute("SELECT 1 FROM %s WHERE id=?" % table, (i,)).fetchone():
            raise Bad("所选人员、科室或分类不存在，可能已被删除")


def schedule(r):
    """决定落在哪些日子的规则部分；提前天数、周末调整和结束日期不影响原定日。"""
    return [r.get(k) for k in ("freq", "weekdays", "day", "month", "start_date")]


def normalize(d, old=None):
    """状态、责任人、进度、完成时间保持一致。"""
    cur = dict(old or {"status": "backlog", "owner_id": None, "progress": 0, "done_at": None})
    was = cur["status"]
    cur.update(d)
    if cur["status"] == "backlog" and cur["owner_id"] and not (old or {}).get("owner_id"):
        d["status"] = cur["status"] = "todo"
    if cur["status"] == "done":
        d["progress"] = 100
        if not cur.get("done_at"):
            d["done_at"] = now()
    else:
        d["done_at"] = None
        if was == "done" and cur["progress"] == 100:
            d["progress"] = 90
    return d


def describe(c, old, new):
    """把关键字段变化写成进展记录。"""
    def nm(table, i):
        r = i and c.execute("SELECT name FROM %s WHERE id=?" % table, (i,)).fetchone()
        return r["name"] if r else "未指定"
    out = []
    for k, v in new.items():
        if old.get(k) == v:
            continue
        if k == "status":
            out.append("状态：%s → %s" % (STATUS_NAMES[old[k]], STATUS_NAMES[v]))
        elif k == "owner_id":
            out.append("责任人：%s → %s" % (nm("people", old[k]), nm("people", v)))
        elif k == "dept_id":
            out.append("责任科室：%s → %s" % (nm("depts", old[k]), nm("depts", v)))
        elif k == "due_date":
            out.append("截止日期：%s → %s" % (old[k] or "未设", v or "未设"))
        elif k == "progress" and new.get("status") in (None, old["status"]):
            out.append("进度：%s%% → %s%%" % (old[k], v))
    return "；".join(out)


def generate(c):
    """按固定工作规则生成到期任务。UNIQUE(template_id, occ) 保证不重复。"""
    today = date.today()
    for t in rows(c, "SELECT * FROM templates WHERE active=1"):
        for occ, due in recur.to_generate(t["rule"], t["last_occ"], today):
            exists = c.execute("SELECT 1 FROM tasks WHERE template_id=? AND occ=?", (t["id"], occ.isoformat())).fetchone()
            if not exists:
                d = {k: t[k] for k in ("title", "descr", "category_id", "dept_id", "owner_id", "helpers", "priority",
                                       "hours", "due_time", "remind_min", "demo")}
                start = min(due, max(today, due - timedelta(days=t["rule"]["lead_days"])))
                d.update(status="todo" if t["owner_id"] else "backlog", start_date=start.isoformat(),
                         due_date=due.isoformat(), template_id=t["id"], occ=occ.isoformat(), created_at=now())
                log(c, insert(c, "tasks", d), "系统", "event", "由固定工作自动生成")
            c.execute("UPDATE templates SET last_occ=? WHERE id=?", (occ.isoformat(), t["id"]))


def backup():
    """每天首次运行时备份一次，保留最近 14 份。"""
    folder = os.path.join(DATA, "backups")
    os.makedirs(folder, exist_ok=True)
    path = os.path.join(folder, "tasks-%s.db" % date.today().isoformat())
    if not os.path.exists(path):
        src, dst = connect(), sqlite3.connect(path)
        with dst:
            src.backup(dst)
        dst.close()
        src.close()
    old = sorted(f for f in os.listdir(folder) if re.fullmatch(r"tasks-\d{4}-\d\d-\d\d\.db", f))
    for f in old[:-14]:
        os.remove(os.path.join(folder, f))


def tick():
    while True:
        try:
            with LOCK:
                c = connect()
                with c:
                    generate(c)
                c.close()
                backup()
        except Exception as e:  # 后台线程不能因一次失败而停止
            print("后台任务出错：", e, file=sys.stderr)
        time.sleep(60)


def seed(c):
    """首次运行写入分类、科室和示例数据。"""
    if c.execute("SELECT 1 FROM meta WHERE key='seeded'").fetchone():
        return
    for i, n in enumerate(["党建", "行政", "工会", "共青团", "业务", "其他"]):
        insert(c, "categories", {"name": n, "slot": i + 1})
    for n in ["办公室", "党群工作科", "人事科", "财务科", "业务科"]:
        insert(c, "depts", {"name": n})
    ppl = [("张示例", 2), ("李示例", 1), ("王示例", 3), ("赵示例", 4), ("陈示例", 5), ("刘示例", 2)]
    for n, d in ppl:
        insert(c, "people", {"name": n, "dept_id": d, "demo": 1})
    t = date.today()

    def day(n):
        return (t + timedelta(days=n)).isoformat()
    # 标题, 分类, 科室, 责任人, 协办, 状态, 优先级, 进度, 工时, 开始, 截止
    demo = [
        ("起草年度党建工作总结", 1, 2, 1, [6], "doing", 3, 60, 16, -8, 2),
        ("整理党员发展对象材料", 1, 2, 6, [], "review", 2, 90, 6, -6, 1),
        ("年度述职评议会会务", 1, 2, 1, [2, 6], "todo", 4, 0, 10, 1, 9),
        ("修订公文流转办法", 2, 1, 2, [3], "doing", 2, 35, 12, -10, 6),
        ("办公用品年度盘点", 2, 1, 2, [4], "doing", 2, 50, 5, -5, -1),
        ("职工体检方案征求意见", 3, 3, 3, [], "todo", 2, 0, 4, 0, 5),
        ("元旦职工文体活动", 3, 2, 6, [1, 5], "doing", 3, 70, 8, -7, 3),
        ("青年志愿服务活动策划", 4, 2, None, [], "backlog", 2, 0, 6, None, 12),
        ("团员信息核对", 4, 2, 6, [], "todo", 1, 0, 3, 2, 8),
        ("年度业务数据核对", 5, 5, 5, [4], "doing", 4, 40, 20, -9, 0),
        ("档案室调整方案", 2, 1, None, [], "backlog", 1, 0, 5, None, None),
    ]
    for x in demo:
        insert(c, "tasks", dict(title=x[0], category_id=x[1], dept_id=x[2], owner_id=x[3], assigner_id=2, helpers=x[4],
               status=x[5], priority=x[6], progress=x[7], hours=x[8], start_date=None if x[9] is None else day(x[9]),
               due_date=None if x[10] is None else day(x[10]), created_at=day(-12) + "T09:00:00", demo=1))
    names = ["主题党日活动", "公文办理", "困难职工走访", "团课学习", "业务台账整理", "会议纪要", "财务报销审核", "考勤汇总"]
    cats, owners, dpts = [1, 2, 3, 4, 5, 2, 2, 2], [1, 2, 6, 6, 5, 2, 4, 3], [2, 1, 2, 2, 5, 1, 4, 3]
    for i in range(40):
        k = (i * 5 + i // 8) % 8
        ago = 1 + i * 4
        late = i % 7 == 3
        insert(c, "tasks", dict(title=names[k], category_id=cats[k], dept_id=dpts[k], owner_id=owners[k],
               helpers=[owners[(k + 3) % 8]] if i % 3 == 0 and owners[(k + 3) % 8] != owners[k] else [], status="done",
               progress=100, hours=2 + (i * 3) % 7, start_date=day(-ago - 5), due_date=day(-ago - (2 if late else -1)),
               done_at=day(-ago) + "T16:00:00", created_at=day(-ago - 6) + "T09:00:00", demo=1))

    def rule(**k):
        return check_rule(dict({"start_date": t.isoformat()}, **k))
    for title, cat, dep, own, pr, hrs, tm, rem, r in [
        ("周一工作例会", 2, 1, 2, 2, 1.5, "09:00", 30, rule(freq="weekly", weekdays=[1], lead_days=3)),
        ("主题党日", 1, 2, 1, 3, 4, "14:30", 1440, rule(freq="monthly", day=5, lead_days=7, weekend="after")),
        ("月度考勤报送", 2, 3, 3, 2, 3, "", 1440, rule(freq="monthly", day=-1, lead_days=7, weekend="before")),
        ("工会经费季度结算", 3, 4, 4, 3, 6, "", 4320, rule(freq="quarterly", month=3, day=25, lead_days=10, weekend="before")),
    ]:
        insert(c, "templates", dict(title=title, category_id=cat, dept_id=dep, owner_id=own, priority=pr, hours=hrs,
               due_time=tm, remind_min=rem, rule=r, last_occ=day(-1), demo=1))
    c.execute("INSERT INTO meta VALUES('seeded','1')")


def clear_demo(c):
    c.execute("DELETE FROM logs WHERE task_id IN (SELECT id FROM tasks WHERE demo=1)")
    c.execute("DELETE FROM tasks WHERE demo=1")
    c.execute("DELETE FROM templates WHERE demo=1")
    used = people_in_use(c)
    for p in rows(c, "SELECT id FROM people WHERE demo=1"):
        if p["id"] not in used:
            c.execute("DELETE FROM people WHERE id=?", (p["id"],))
    c.execute("UPDATE people SET demo=0")  # 仍被引用的人员转为正式数据


def people_in_use(c):
    used = set()
    for t in rows(c, "SELECT owner_id, assigner_id, helpers FROM tasks") + \
            rows(c, "SELECT owner_id, NULL AS assigner_id, helpers FROM templates"):
        used |= {t["owner_id"], t["assigner_id"], *t["helpers"]}
    return used


def in_use(c, table, i):
    if table == "people":
        return i in people_in_use(c)
    col = {"depts": "dept_id", "categories": "category_id"}[table]
    tables = ["tasks", "templates"] + (["people"] if table == "depts" else [])
    return any(c.execute("SELECT 1 FROM %s WHERE %s=? LIMIT 1" % (t, col), (i,)).fetchone() for t in tables)


def create(c, table, body, actor):
    d = check(table, body)
    if table in ("tasks", "templates") and "title" not in d or table not in ("tasks", "templates") and "name" not in d:
        raise Bad("名称不能为空")
    check_refs(c, d)
    if table == "tasks":
        d = normalize(d)
        d["created_at"] = now()
        i = insert(c, table, d)
        log(c, i, actor, "event", "创建任务")
        return i
    if table == "templates":
        if "rule" not in d:
            raise Bad("周期规则不完整")
        d["last_occ"] = (date.today() - timedelta(days=1)).isoformat()
        i = insert(c, table, d)
        generate(c)
        return i
    if table == "categories":
        used = {r["slot"] for r in c.execute("SELECT slot FROM categories")}
        d["slot"] = next((s for s in range(1, 9) if s not in used), 0)  # 0 = 中性灰，颜色不重复使用
    return insert(c, table, d)


def update(c, table, i, body, actor):
    old = get(c, table, i)
    d = check(table, body)
    check_refs(c, d, old)
    if old.get("demo") and any(k in d and d[k] != old[k] for k in ("name", "title")):
        d["demo"] = 0  # 改过名的示例视为用户自己的数据，清空示例时保留
    if table == "tasks":
        merged = dict(old, **d)
        if merged["start_date"] and merged["due_date"] and merged["start_date"] > merged["due_date"]:
            raise Bad("开始日期不能晚于截止日期")
        d = normalize(d, old)
        text = describe(c, old, d)
        if text:
            log(c, i, actor, "event", text)
    if table == "templates" and d.get("active") == 1 and not old["active"]:
        # 停用期间错过的不补
        d["last_occ"] = max(old["last_occ"] or "", (date.today() - timedelta(days=1)).isoformat())
    if table == "templates" and "rule" in d and schedule(d["rule"]) != schedule(old["rule"]):
        # 周期变了就从今天起重新排，否则旧周期已生成到的日期之前会漏掉
        d["last_occ"] = (date.today() - timedelta(days=1)).isoformat()
    if d:
        e = enc(d)
        c.execute("UPDATE %s SET %s WHERE id=?" % (table, ",".join(k + "=?" for k in e)), [*e.values(), i])
    if table == "templates":
        generate(c)
    return i


def delete(c, table, i):
    get(c, table, i)
    if table in ("people", "depts", "categories") and in_use(c, table, i):
        raise Bad("仍有任务或人员在使用，不能删除" + ("；可改为停用" if table == "people" else ""))
    if table == "tasks":
        c.execute("DELETE FROM logs WHERE task_id=?", (i,))
    if table == "templates":  # 已生成的任务保留
        c.execute("UPDATE tasks SET template_id=NULL, occ=NULL WHERE template_id=?", (i,))
    c.execute("DELETE FROM %s WHERE id=?" % table, (i,))


def state(c):
    s = {t: rows(c, "SELECT * FROM %s ORDER BY id" % t) for t in FIELDS}
    s["has_demo"] = any(x.get("demo") for t in ("tasks", "templates", "people") for x in s[t])
    return s


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def send(self, code, body, ctype="application/json; charset=utf-8", extra=()):
        if not isinstance(body, bytes):
            body = json.dumps(body, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for k, v in extra:
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def handle_any(self):
        try:
            n = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(n) if n else b""
            # 只接受本机页面的请求，防止其他网站读写数据
            if (self.headers.get("Host") or "").rsplit(":", 1)[0] not in ("localhost", "127.0.0.1"):
                return self.send(403, {"error": "仅限本机访问"})
            u = urlparse(self.path)
            if not u.path.startswith("/api/"):
                return self.static(u.path)
            if self.command != "GET" and self.headers.get("Content-Type") != "application/json":
                return self.send(415, {"error": "请求格式不正确"})
            body = json.loads(raw) if raw else {}
            if not isinstance(body, dict):
                raise Bad("请求格式不正确")
            with LOCK:
                c = connect()
                try:
                    with c:
                        out = self.api(c, u.path[5:].strip("/").split("/"), parse_qs(u.query), body)
                finally:
                    c.close()
            self.send(200, out)
        except Bad as e:
            self.send(400, {"error": str(e)})
        except sqlite3.IntegrityError:
            self.send(400, {"error": "名称已存在"})
        except (ValueError, KeyError, OverflowError):
            self.send(400, {"error": "请求格式不正确"})
        except (BrokenPipeError, ConnectionResetError):
            pass

    do_GET = do_POST = do_PATCH = do_DELETE = handle_any

    def api(self, c, p, q, body):
        m = self.command
        actor = str(body.pop("_actor", "") or "")[:40]
        if m == "GET" and p == ["state"]:
            return state(c)
        if m == "GET" and p == ["upcoming"]:
            a, b = date.fromisoformat(q["from"][0]), date.fromisoformat(q["to"][0])
            if (b - a).days > 400:
                raise Bad("时间范围过长")
            made = {(r["template_id"], r["occ"]) for r in c.execute("SELECT template_id, occ FROM tasks WHERE occ IS NOT NULL")}
            return [dict(template_id=t["id"], due_date=due.isoformat())
                    for t in rows(c, "SELECT * FROM templates WHERE active=1")
                    for occ, due in recur.occurrences(t["rule"], a, b) if occ.isoformat() > (t["last_occ"] or "") and (t["id"], occ.isoformat()) not in made]
        if m == "POST" and p == ["clear-demo"]:
            clear_demo(c)
            return {"ok": True}
        if len(p) == 3 and p[0] == "tasks" and p[2] == "logs":
            i = int(p[1])
            get(c, "tasks", i)
            if m == "POST":
                text = str(body.get("text") or "").strip()
                if not text:
                    raise Bad("请填写进展内容")
                log(c, i, actor, "note", text)
            return rows(c, "SELECT * FROM logs WHERE task_id=? ORDER BY id DESC", i)
        if p[0] in FIELDS:
            if m == "POST" and len(p) == 1:
                return {"id": create(c, p[0], body, actor)}
            if m == "PATCH" and len(p) == 2:
                return {"id": update(c, p[0], int(p[1]), body, actor)}
            if m == "DELETE" and len(p) == 2:
                delete(c, p[0], int(p[1]))
                return {"ok": True}
        raise Bad("未知操作")

    def static(self, path):
        types = {"index.html": "text/html", "app.js": "text/javascript", "stats.js": "text/javascript",
                 "report.js": "text/javascript",
                 "style.css": "text/css"}
        name = path.strip("/") or "index.html"
        if name not in types:
            return self.send(404, b"Not found", "text/plain")
        with open(os.path.join(ROOT, "static", name), "rb") as f:
            self.send(200, f.read(), types[name] + "; charset=utf-8",
                      [("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:")])


class Server(ThreadingHTTPServer):
    # Windows 上地址复用会让两个程序同时占用一个端口，必须关闭才能发现重复启动
    allow_reuse_address = os.name != "nt"


def already_running():
    """端口上运行的是不是本看板。"""
    try:
        c = http.client.HTTPConnection("127.0.0.1", PORT, timeout=3)
        c.request("GET", "/api/state")
        return "has_demo" in json.loads(c.getresponse().read())
    except (OSError, http.client.HTTPException, ValueError, TypeError):
        return False


def show(url):
    if PACKED and not os.environ.get("NO_BROWSER"):
        webbrowser.open(url)


def init():
    os.makedirs(DATA, exist_ok=True)
    c = connect()
    with c:
        c.executescript(SCHEMA)
        seed(c)
        generate(c)
    c.close()


def main():
    for s in (sys.stdout, sys.stderr):
        if s:
            s.reconfigure(errors="replace")  # 非中文系统的窗口可能显示不了中文，不能因此退出
    url = "http://localhost:%d" % PORT
    try:
        srv = Server(("127.0.0.1", PORT), Handler)
    except OSError:
        if PACKED and already_running():
            print("看板已在运行，正在打开 " + url)
            return show(url)
        sys.exit("端口 %d 已被占用：看板可能已在运行，请直接打开 http://localhost:%d" % (PORT, PORT))
    init()
    threading.Thread(target=tick, daemon=True).start()
    print("任务看板已启动：%s\n数据位置：%s\n关闭此窗口即停止服务。" % (url, DATA), flush=True)
    show(url)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    try:
        main()
    except (Exception, SystemExit) as e:
        if not PACKED:
            raise
        print(e, file=sys.stderr)  # 双击运行时窗口会立即关闭，停下来让用户看到原因
        try:
            input("按回车键关闭")
        except EOFError:
            pass
        sys.exit(1)
