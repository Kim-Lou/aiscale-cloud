#!/usr/bin/env python3
"""Source-only releases for the existing sg-nginx stack."""
import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import traceback

ROOT = Path(__file__).resolve().parent
STATE = ROOT / ".aiscale-releases"
INDEX = STATE / "history.json"
PENDING = STATE / "pending.json"
REPO = "https://github.com/Kim-Lou/aiscale-cloud.git"
DIRS = ("src", "config", "migrations", "preview", "classifier")


LOG = STATE / "release.log"
stage = "检查服务"


def progress(label):
    global stage
    stage = label
    print(label + "…", flush=True)


def run(*args, capture=False, **kwargs):
    if capture:
        kwargs["stdout"] = subprocess.PIPE
    with LOG.open("a") as log:
        print(time.strftime("%F %T"), stage, *args, file=log, flush=True)
        kwargs.setdefault("stdout", log)
        result = subprocess.run(args, check=True, stderr=log, **kwargs)
    if capture:
        return result.stdout.decode().strip()


def save(path, value):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(value, indent=2) + "\n")
    tmp.replace(path)


def compose(release, *args, **kwargs):
    files = ["-f", "docker/compose.yaml", "-f", "docker/compose.sg-nginx.yaml"]
    env = dict(os.environ, AISCALE_IMAGE=release["image"])
    if release["source"]:
        source = Path(release["source"])
        for name in DIRS:
            if not (source / name).is_dir():
                raise RuntimeError(f"源码目录缺失 {source/name}")
        env["AISCALE_SOURCE_DIR"] = str(source)
        files.extend(["-f", "docker/compose.source.yaml"])
    return run("docker", "compose", "--env-file", "docker/.env", *files,
               *args, env=env, **kwargs)


def live():
    cid = compose({"image": "aiscale-cloud:local", "source": ""},
                  "ps", "-a", "-q", "app", capture=True)
    if not cid:
        raise RuntimeError("未找到运行中的 app")
    info = json.loads(run("docker", "inspect", cid, capture=True))[0]
    mounts = {m["Destination"]: m["Source"] for m in info["Mounts"]}
    source = str(Path(mounts["/app/src"]).parent) if "/app/src" in mounts else ""
    for name in DIRS:
        if mounts.get("/app/" + name) != (str(Path(source)/name) if source else None):
            raise RuntimeError("挂载布局不匹配，无法安全回退")
    return dict(source=source, image=info["Image"],
                health=(info["State"].get("Health", {}).get("Status")
                        if info["State"]["Running"] else info["State"]["Status"]))


def describe(item):
    return "初始版本" if item["commit"] == "baseline" else item["commit"][:7]


def status(current, history):
    health = {"healthy": "正常", "starting": "启动中", "unhealthy": "异常",
              "exited": "已停止", "restarting": "重启中"}
    print("AIScale Cloud")
    print("运行状态：" + health.get(current["health"], "待确认"))
    match = next((i for i in reversed(history) if i["source"] == current["source"]
                  and i["id"] == current["image"]), None)
    print("当前版本：" + (describe(match) if match else "未登记"))
    if match:
        print("版本记录时间：" + match["time"])
    if PENDING.exists():
        print("切换未完成，请执行 sudo ./rollback.sh 恢复")
    elif history and match != history[-1]:
        print("运行版本与记录不一致，已暂停回滚")
    elif len(history) > 1:
        print("上一版本：" + describe(history[-2]))
        print("支持回滚：是")
        if len(history) > 2:
            print("更早版本：" + " → ".join(describe(i) for i in reversed(history[:-2])))
    else:
        print("支持回滚：否（暂无上一版本）")


def activate(item, steps=None):
    if steps:
        progress(steps[0])
    compose(item, "up", "-d", "--no-deps", "--no-build", "--pull", "never",
            "--force-recreate", "--wait", "--wait-timeout", "120", "app")
    if steps:
        progress(steps[1])
    actual = live()
    if actual["source"] != item["source"] or actual["health"] != "healthy" or \
            actual["image"] != item["id"]:
        raise RuntimeError("启动后版本或健康检查异常")


def backup(item, folder):
    dump = folder / "before.dump"
    with dump.open("xb") as out:
        compose(item, "exec", "-T", "db", "pg_dump", "-U", "aiscale_owner",
                "-d", "aiscale", "-Fc", stdout=out)
    with dump.open("rb") as data:
        compose(item, "exec", "-T", "db", "pg_restore", "--list",
                stdin=data, stdout=subprocess.DEVNULL)
    with LOG.open("a") as log:
        print("已检查备份目录", dump, file=log)


def main(action):
    if action not in ("update", "rollback", "version"):
        raise RuntimeError("请通过 update.sh / rollback.sh / version.sh 执行")
    os.chdir(ROOT)
    STATE.mkdir(mode=0o700, exist_ok=True)
    lock = (STATE / "lock").open("a")
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    history = json.loads(INDEX.read_text()) if INDEX.exists() else []
    if PENDING.exists():
        prepared = json.loads(PENDING.read_text())
        old = prepared[-1]
        print("上次切换未完成，恢复目标", describe(old))
        if action == "rollback":
            activate(old)
            save(INDEX, prepared)
            PENDING.unlink()
            print("已恢复")
            return
        if action != "version":
            raise RuntimeError("请先执行 rollback.sh")
    if action != "version":
        progress("[1/5] 检查当前服务和最新版本" if action == "update" else "[1/3] 检查回滚版本")
    current = live()
    if action == "version":
        status(current, history)
        return
    if current["health"] != "healthy" and action == "update":
        raise RuntimeError("当前应用未就绪，暂停更新")
    if not history:
        tag = "aiscale-cloud-runtime:" + current["image"].split(":")[1]
        run("docker", "tag", current["image"], tag)
        source = current["source"]
        commit = "baseline"
        if source and (Path(source)/".git").exists():
            commit = run("git", "-C", source, "rev-parse", "HEAD", capture=True)
        history.append(dict(source=source, image=tag, id=current["image"],
                            commit=commit, time=time.strftime("%F %T")))
        save(INDEX, history)
    old = history[-1]
    if current["source"] != old["source"] or current["image"] != old["id"]:
        raise RuntimeError("现场版本已由其他方式修改，暂停切换")
    compose(old, "config", "-q")
    if run("docker", "image", "inspect", old["image"], "--format", "{{.Id}}",
           capture=True) != old["id"]:
        raise RuntimeError("回退镜像已改变")
    if action == "update":
        folder = Path(tempfile.mkdtemp(dir=str(STATE), prefix=time.strftime("%Y%m%d-%H%M%S-")))
        source = folder / "source"
        run("git", "clone", "--depth", "1", "--branch", "main", REPO, source)
        commit = run("git", "-C", source, "rev-parse", "HEAD", capture=True)
        if commit == old["commit"]:
            print("已是最新版", commit[:7])
            return
        target = dict(old, source=str(source), commit=commit)
        compose(target, "config", "-q")
        progress("[2/5] 备份并检查数据库")
        backup(old, folder)
        progress("[3/5] 更新数据库结构")
        compose(target, "run", "--rm", "--no-deps", "--pull", "never", "migrate")
    else:
        if len(history) < 2:
            raise RuntimeError("没有可回滚的版本")
        target = history[-2].copy()
        compose(target, "config", "-q")
    target["time"] = time.strftime("%F %T")
    save(PENDING, history)
    try:
        steps = ("[4/5] 启动新版并等待就绪", "[5/5] 核对版本和健康状态") if action == "update" else (
            "[2/3] 启动上一版并等待就绪", "[3/3] 核对版本和健康状态")
        activate(target, steps)
        save(INDEX, history + [target] if action == "update" else history[:-1])
    except BaseException:
        print("切换失败，正在恢复", describe(old), file=sys.stderr)
        activate(old)
        PENDING.unlink()
        print("已恢复原应用", file=sys.stderr)
        raise
    PENDING.unlink()
    print("更新成功" if action == "update" else "回滚成功", describe(old), "→", describe(target))


if __name__ == "__main__":
    try:
        main(Path(sys.argv[0]).stem)
    except BlockingIOError:
        sys.exit("已有操作正在执行，请稍后重试")
    except Exception as error:
        try:
            with LOG.open("a") as log:
                traceback.print_exc(file=log)
        except OSError:
            sys.exit("无法写入日志，请检查磁盘空间和目录权限")
        if PENDING.exists():
            print("恢复尚未完成，请检查日志后执行 sudo ./rollback.sh", file=sys.stderr)
        reason = str(error) if isinstance(error, RuntimeError) else stage + "失败"
        sys.exit(reason + "。查看详情：sudo tail -n 40 .aiscale-releases/release.log")
