"""启动打包好的 exe，验证能用。用法：python .github/smoke.py dist/TaskKanban.exe"""
import json
import os
import subprocess
import sys
import tempfile
import time
from urllib.request import Request, urlopen

exe, home = os.path.abspath(sys.argv[1]), tempfile.mkdtemp()
env = dict(os.environ, PORT="8799", LOCALAPPDATA=home, NO_BROWSER="1", PYTHONUTF8="1")
env.pop("TASKS_DATA", None)
U = "http://127.0.0.1:8799/"


def start():
    p = subprocess.Popen([exe], env=env, stdin=subprocess.DEVNULL)
    for _ in range(60):
        try:
            urlopen(U, timeout=2).read()
            return p
        except OSError:
            assert p.poll() is None, "程序提前退出"
            time.sleep(0.5)
    raise SystemExit("60 次尝试后仍未启动")


def stop(p):
    # 单文件 exe 有父子两个进程
    if os.name == "nt":
        subprocess.run(["taskkill", "/F", "/T", "/PID", str(p.pid)], check=True)
    else:
        p.terminate()
    p.wait()
    time.sleep(1)


def titles():
    return [t["title"] for t in json.load(urlopen(U + "api/state"))["tasks"]]


p = start()
for f in ("app.js", "stats.js", "report.js", "style.css"):
    assert urlopen(U + f).status == 200, f
urlopen(Request(U + "api/tasks", json.dumps({"title": "中文任务"}).encode(), {"Content-Type": "application/json"}))
assert subprocess.run([exe], env=env, stdin=subprocess.DEVNULL, timeout=60).returncode == 0, "重复双击应正常退出"
assert "中文任务" in titles()
stop(p)
data = os.path.join(home, "TaskKanban", "data")
assert os.path.exists(os.path.join(data, "tasks.db")) and os.listdir(os.path.join(data, "backups")), data
p = start()
assert "中文任务" in titles(), "重启后数据丢失"
stop(p)
print("exe 验证通过")
