"""固定工作的周期规则（纯函数，便于测试）。"""
from calendar import monthrange
from datetime import date, timedelta


def parse(s):
    return date.fromisoformat(s)


def _day(y, m, d):
    """d = -1 表示月末；当月没有这一天时取月末。"""
    last = monthrange(y, m)[1]
    return last if d == -1 else min(d, last)


def matches(rule, d):
    f = rule["freq"]
    if f == "daily":
        return True
    if f == "workday":
        return d.weekday() < 5
    if f == "weekly":
        return d.isoweekday() in (rule.get("weekdays") or [])
    if d.day != _day(d.year, d.month, int(rule.get("day") or 1)):
        return False
    if f == "monthly":
        return True
    if f == "quarterly":  # month = 季度内第几个月 1-3
        return (d.month - 1) % 3 + 1 == int(rule.get("month") or 1)
    if f == "yearly":
        return d.month == int(rule.get("month") or 1)
    return False


def shift(d, mode):
    """遇周末：none 不调整 / before 提前到周五 / after 顺延到周一。"""
    wd = d.weekday()
    if wd < 5 or mode == "none":
        return d
    return d - timedelta(days=wd - 4) if mode == "before" else d + timedelta(days=7 - wd)


def occurrences(rule, start, end):
    """返回截止日落在 [start, end] 内的 (原定日, 实际截止日)。"""
    lo, hi = start, end
    if rule.get("start_date"):
        lo_rule = parse(rule["start_date"])
    else:
        lo_rule = date.min
    hi_rule = parse(rule["end_date"]) if rule.get("end_date") else date.max
    out = []
    d = lo - timedelta(days=3)
    while d <= hi + timedelta(days=3):
        if lo_rule <= d <= hi_rule and matches(rule, d):
            due = shift(d, rule.get("weekend") or "none")
            if lo <= due <= hi:
                out.append((d, due))
        d += timedelta(days=1)
    return out


def to_generate(rule, last_occ, today):
    """本次应生成的任务。已错过的只补最近一次，避免停机后刷屏。"""
    begin = parse(last_occ) if last_occ else today - timedelta(days=1)
    end = today + timedelta(days=int(rule.get("lead_days") or 0))
    occ = [(o, due) for o, due in occurrences(rule, min(begin, today) - timedelta(days=3), end) if o > begin]
    past = [x for x in occ if x[1] < today]
    return past[-1:] + [x for x in occ if x[1] >= today]
