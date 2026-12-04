"""dsh-bridge supervisor —— 全程无窗口。

把 GUI 会话的只读镜像常驻推到飞书「DSH 镜像」群（真正要跑的循环在 bridge.mjs）。
和 bp-patrol / cc-connect 的 supervisor 一样：pythonw + CREATE_NO_WINDOW，
判断重复实例靠 supervisor.lock 文件锁。
"""
from __future__ import annotations

import msvcrt
import os
import subprocess
import time

HERE = os.path.dirname(os.path.abspath(__file__))
NODE = r"C:\Users\kaiji\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
AGENT_SECRETS = r"C:\Users\kaiji\AppData\Local\AgentSecrets\bin\agent-secrets.exe"
LOG_DIR = os.path.join(HERE, "logs")
WRAPPER_LOG = os.path.join(LOG_DIR, "wrapper.log")
STDOUT_LOG = os.path.join(LOG_DIR, "bridge.stdout.log")
LOCK_PATH = os.path.join(HERE, "supervisor.lock")
CREATE_NO_WINDOW = 0x08000000


def note(msg: str) -> None:
    with open(WRAPPER_LOG, "a", encoding="utf-8") as fh:
        fh.write(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {msg}\n")


def acquire_lock():
    fh = open(LOCK_PATH, "a+")
    try:
        msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
    except OSError:
        fh.close()
        return None
    return fh


def main() -> int:
    os.makedirs(LOG_DIR, exist_ok=True)
    lock = acquire_lock()
    if lock is None:
        return 0
    while True:
        note("supervisor: starting bridge.mjs --follow (no console)")
        with open(STDOUT_LOG, "a", encoding="utf-8", errors="replace") as out:
            subprocess.run(
                [AGENT_SECRETS, "run", "--env", "FEISHU_APP_SECRET=feishu", "--", NODE, "bridge.mjs", "--follow"],
                cwd=HERE,
                stdout=out,
                stderr=subprocess.STDOUT,
                creationflags=CREATE_NO_WINDOW,
            )
        note("supervisor: bridge exited, restart in 15s")
        time.sleep(15)


if __name__ == "__main__":
    raise SystemExit(main())
