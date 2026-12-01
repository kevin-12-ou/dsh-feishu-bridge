"""dsh-bridge supervisor —— 全程无窗口（Windows）。

为什么不让计划任务直接跑 powershell：Win11 默认控制台宿主是 Windows Terminal，
`-WindowStyle Hidden` 照样开一个可见窗口，每 5 分钟闪一次，用的人会疯。

做法：pythonw.exe 启动本脚本（没有控制台），子进程用 CREATE_NO_WINDOW 启动，
stdout/stderr 重定向到 logs\\ 下。配置全部读同目录的 bridge-config.json。
"""
from __future__ import annotations

import json
import msvcrt
import os
import subprocess
import time

HERE = os.path.dirname(os.path.abspath(__file__))
LOG_DIR = os.path.join(HERE, "logs")
WRAPPER_LOG = os.path.join(LOG_DIR, "wrapper.log")
STDOUT_LOG = os.path.join(LOG_DIR, "bridge.stdout.log")
LOCK_PATH = os.path.join(HERE, "supervisor.lock")
CREATE_NO_WINDOW = 0x08000000


def config() -> dict:
    try:
        with open(os.path.join(HERE, "bridge-config.json"), "r", encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return {}


def note(msg: str) -> None:
    os.makedirs(LOG_DIR, exist_ok=True)
    with open(WRAPPER_LOG, "a", encoding="utf-8") as fh:
        fh.write(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {msg}\n")


def acquire_lock():
    """同一个 supervisor 只许一个（计划任务和看门狗都可能拉起它）。"""
    fh = open(LOCK_PATH, "a+")
    try:
        msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
    except OSError:
        fh.close()
        return None
    return fh


def main() -> int:
    cfg = config()
    node = cfg.get("nodeExe") or ""
    secrets = cfg.get("agentSecretsExe") or ""
    alias = cfg.get("secretAlias") or "feishu"
    if not node or not secrets:
        note("bridge-config.json 里缺 nodeExe / agentSecretsExe，退出")
        return 1

    os.makedirs(LOG_DIR, exist_ok=True)
    lock = acquire_lock()
    if lock is None:
        return 0

    while True:
        note("supervisor: starting bridge.mjs --follow")
        with open(STDOUT_LOG, "a", encoding="utf-8", errors="replace") as out:
            subprocess.run(
                [secrets, "run", "--env", f"FEISHU_APP_SECRET={alias}", "--", node, "bridge.mjs", "--follow"],
                cwd=HERE,
                stdout=out,
                stderr=subprocess.STDOUT,
                creationflags=CREATE_NO_WINDOW,
            )
        note("supervisor: bridge exited, restart in 15s")
        time.sleep(15)


if __name__ == "__main__":
    raise SystemExit(main())
