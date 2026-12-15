# -*- coding: utf-8 -*-
"""把 code_artifact.html 自动同步到 GitHub Pages 仓库（index.html）并推送。

由 Windows 计划任务每分钟调用一次；无变化时静默退出。
"""
import os
import shutil
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

REPO = Path(__file__).resolve().parent
SRC = Path(os.environ.get("CODE_ARTIFACT_SRC", str(REPO / "code_artifact.html")))
DEST = REPO / "index.html"
LOG = REPO / "sync.log"
LOCK = REPO / ".sync.lock"


def log(msg: str) -> None:
    line = f"[{datetime.now():%Y-%m-%d %H:%M:%S}] {msg}\n"
    with open(LOG, "a", encoding="utf-8") as f:
        f.write(line)


def git(*args: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["git", *args],
        cwd=REPO,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=120,
    )


def acquire_lock() -> bool:
    try:
        if LOCK.exists() and time.time() - LOCK.stat().st_mtime > 300:
            LOCK.unlink(missing_ok=True)
        fd = os.open(LOCK, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        os.close(fd)
        return True
    except FileExistsError:
        return False


def main() -> int:
    if not SRC.exists():
        return 0
    if not acquire_lock():
        return 0
    try:
        if not DEST.exists() or SRC.read_bytes() != DEST.read_bytes():
            shutil.copyfile(SRC, DEST)
            r = git("add", "index.html")
            if r.returncode != 0:
                log(f"git add 失败: {r.stderr.strip()}")
                return 1
            r = git("commit", "-m", f"Sync code_artifact.html {datetime.now():%Y-%m-%d %H:%M}")
            if r.returncode != 0 and "nothing to commit" not in (r.stdout + r.stderr):
                log(f"git commit 失败: {r.stderr.strip()}")
                return 1
            log("检测到更新，已提交")
        # 任何未推送的提交（含上次推送失败残留）都尝试推送
        r = git("rev-list", "--count", "origin/main..HEAD")
        ahead = int(r.stdout.strip() or "0") if r.returncode == 0 else 0
        if ahead > 0:
            r = git("push", "origin", "main")
            if r.returncode != 0:
                log(f"git push 失败(下次重试): {r.stderr.strip()}")
                return 1
            log(f"推送成功 ({ahead} 个提交)")
        return 0
    finally:
        LOCK.unlink(missing_ok=True)


if __name__ == "__main__":
    sys.exit(main())
