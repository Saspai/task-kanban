"""运行：python3 -m unittest"""
import json
import os
import re
import tempfile
import threading
import unittest
from datetime import date, timedelta
from urllib.error import HTTPError
from urllib.request import Request, urlopen

os.environ["TASKS_DATA"] = tempfile.mkdtemp()
import recur
import server

D = date.fromisoformat


def due(rule, a, b):
    return [x[1].isoformat() for x in recur.occurrences(rule, D(a), D(b))]


class Recur(unittest.TestCase):
    def test_month_end_and_short_month(self):
        self.assertEqual(due({"freq": "monthly", "day": -1}, "2027-02-01", "2027-03-31"), ["2027-02-28", "2027-03-31"])
        self.assertEqual(due({"freq": "monthly", "day": 31}, "2027-04-01", "2027-04-30"), ["2027-04-30"])

    def test_weekend(self):
        # 2027-01-31 是周日
        self.assertEqual(due({"freq": "monthly", "day": -1, "weekend": "before"}, "2027-01-01", "2027-01-31"), ["2027-01-29"])
        self.assertEqual(due({"freq": "monthly", "day": -1, "weekend": "after"}, "2027-02-01", "2027-02-10"), ["2027-02-01"])

    def test_weekly_quarterly_yearly(self):
        self.assertEqual(due({"freq": "weekly", "weekdays": [1, 5]}, "2027-01-04", "2027-01-10"), ["2027-01-04", "2027-01-08"])
        self.assertEqual(due({"freq": "quarterly", "month": 3, "day": 25}, "2027-01-01", "2027-12-31"),
                         ["2027-03-25", "2027-06-25", "2027-09-25", "2027-12-25"])
        self.assertEqual(due({"freq": "yearly", "month": 7, "day": 1}, "2026-01-01", "2027-12-31"), ["2026-07-01", "2027-07-01"])

    def test_missed_only_latest(self):
        got = recur.to_generate({"freq": "daily", "lead_days": 1}, "2027-01-01", D("2027-01-10"))
        self.assertEqual([x[0].isoformat() for x in got], ["2027-01-09", "2027-01-10", "2027-01-11"])


class Api(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        server.init()
        cls.srv = server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()

    def call(self, m, path, body=None, **headers):
        h = {"Content-Type": "application/json", **headers}
        data = None if m == "GET" else json.dumps(body or {}).encode()
        try:
            with urlopen(Request("http://127.0.0.1:%d/api/%s" % (self.srv.server_port, path), data, h, method=m)) as r:
                return r.status, json.load(r)
        except HTTPError as e:
            with e:
                return e.code, json.load(e)

    def task(self, i):
        return next(t for t in self.call("GET", "state")[1]["tasks"] if t["id"] == i)

    def test_task_flow(self):
        i = self.call("POST", "tasks", {"title": "测试", "due_date": "2027-01-05"})[1]["id"]
        self.assertEqual(self.task(i)["status"], "backlog")
        self.call("PATCH", "tasks/%d" % i, {"owner_id": "1", "_actor": "甲"})
        self.assertEqual(self.task(i)["status"], "todo")
        self.call("PATCH", "tasks/%d" % i, {"status": "done"})
        self.assertEqual(self.task(i)["progress"], 100)
        self.assertTrue(self.task(i)["done_at"])
        self.call("PATCH", "tasks/%d" % i, {"status": "doing"})
        self.assertIsNone(self.task(i)["done_at"])
        logs = self.call("POST", "tasks/%d/logs" % i, {"text": "已联系"})[1]
        self.assertEqual(logs[0]["text"], "已联系")
        self.assertTrue(any("待分配 → 待开始" in x["text"] and x["actor"] == "甲" for x in logs))
        self.assertEqual(self.call("DELETE", "tasks/%d" % i)[0], 200)

    def test_invalid(self):
        for b in ({"title": " "}, {"title": "x", "due_date": "bad"}, {"title": "x", "hours": -1}, {"title": "x", "status": "zz"},
                  {"title": "x", "start_date": "2027-02-02", "due_date": "2027-02-01"}):
            self.assertEqual(self.call("POST", "tasks", b)[0], 400, b)
        self.assertEqual(self.call("POST", "depts", {"name": "办公室"})[0], 400)
        self.assertEqual(self.call("DELETE", "depts/1")[0], 400)
        self.assertEqual(self.call("GET", "state", Host="evil.example")[0], 403)
        self.assertEqual(self.call("POST", "tasks", {"title": "x"}, **{"Content-Type": "text/plain"})[0], 415)

    def test_template(self):
        t = date.today()
        r = {"freq": "daily", "lead_days": 2, "start_date": t.isoformat()}
        i = self.call("POST", "templates", {"title": "日常", "rule": r})[1]["id"]
        mine = lambda: sorted(x["due_date"] for x in self.call("GET", "state")[1]["tasks"] if x["template_id"] == i)
        want = [(t + timedelta(days=n)).isoformat() for n in range(3)]
        self.assertEqual(mine(), want)
        tid = next(x["id"] for x in self.call("GET", "state")[1]["tasks"] if x["template_id"] == i)
        self.call("DELETE", "tasks/%d" % tid)
        self.call("PATCH", "templates/%d" % i, {"title": "日常2"})
        self.assertEqual(len(mine()), 2)  # 删掉的不会重新生成
        up = self.call("GET", "upcoming?from=%s&to=%s" % (t, t + timedelta(days=4)))[1]
        self.assertEqual(len([x for x in up if x["template_id"] == i]), 2)

    def test_rule_change_fills_gap(self):
        t = date.today()
        r = {"freq": "monthly", "day": (t + timedelta(days=20)).day, "lead_days": 25, "start_date": t.isoformat()}
        i = self.call("POST", "templates", {"title": "改周期", "rule": r})[1]["id"]
        self.call("PATCH", "templates/%d" % i, {"rule": {"freq": "daily", "lead_days": 3, "start_date": t.isoformat()}})
        due_dates = [x["due_date"] for x in self.call("GET", "state")[1]["tasks"] if x["template_id"] == i]
        for n in range(4):
            self.assertEqual(due_dates.count((t + timedelta(days=n)).isoformat()), 1)
        up = self.call("GET", "upcoming?from=%s&to=%s" % (t, t + timedelta(days=30)))[1]
        self.assertFalse({x["due_date"] for x in up if x["template_id"] == i} & set(due_dates))  # 已生成的不再预览
        self.call("DELETE", "templates/%d" % i)

    def test_page_scripts_are_served(self):
        base = "http://127.0.0.1:%d/" % self.srv.server_port
        with urlopen(base) as r:
            files = re.findall(r'(?:src|href)="([\w.]+)"', r.read().decode())
        self.assertIn("report.js", files)
        for f in files:
            with urlopen(base + f) as r:
                self.assertEqual(r.status, 200, f)

    def test_missing_refs_and_overflow(self):
        for b in ({"owner_id": 9999}, {"dept_id": 9999}, {"category_id": 9999}, {"assigner_id": 9999}, {"helpers": [9999]},
                  {"owner_id": 10 ** 30}, {"progress": float("inf")}):
            self.assertEqual(self.call("POST", "tasks", dict(b, title="x"))[0], 400, b)
        self.assertEqual(self.call("GET", "tasks/%d/logs" % 10 ** 30)[0], 400)
        self.assertEqual(self.call("GET", "upcoming?from=0001-01-01&to=0001-01-02")[0], 400)

    def test_z_clear_demo_keeps_own(self):
        i = self.call("POST", "tasks", {"title": "自己的", "owner_id": 1})[1]["id"]
        self.call("PATCH", "people/5", {"name": "真实姓名"})  # 改过名的示例人员也要保留
        self.call("POST", "clear-demo")
        s = self.call("GET", "state")[1]
        self.assertIn(i, [t["id"] for t in s["tasks"]])
        self.assertFalse([t for t in s["tasks"] if t["demo"]])
        self.assertEqual([p["id"] for p in s["people"]], [1, 5])
        self.assertFalse(s["has_demo"])


if __name__ == "__main__":
    unittest.main()
