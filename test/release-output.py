"""Check the existing production history format without Docker."""
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
import runpy
from tempfile import TemporaryDirectory

app = runpy.run_path(str(Path(__file__).resolve().parents[1] / "docker/release.py"))
status = app["status"]
history = [dict(commit=sha * 5, source="/home/private/" + sha, id="sha256:private",
                time="2026-12-16 15:40:40") for sha in ("b842334", "05902a6")]
current = dict(source=history[-1]["source"], image="sha256:private", health="healthy")


def output(items):
    result = StringIO()
    with redirect_stdout(result):
        status(current, items)
    value = result.getvalue()
    assert "private" not in value and "sha256" not in value
    return value


with TemporaryDirectory() as folder:
    pending = Path(folder) / "pending.json"
    status.__globals__["PENDING"] = pending
    value = output(history)
    print(value)
    assert "运行状态：正常" in value and "当前版本：05902a6" in value
    assert "上一版本：b842334" in value and "支持回滚：是" in value
    assert "暂无上一版本" in output([])
    assert "暂停回滚" in output(history[:1])
    pending.touch()
    assert "切换未完成" in output(history)
