"""看门狗 —— 计划任务每 5 分钟跑一次，全程无窗口。

判断"还活着没"不扫进程表：直接试着锁 supervisor 的 lock 文件。
拿不到锁 = supervisor 还活着；能拿到 = 已经死了，放开锁并把它拉起来。

计划任务（PowerShell，注意别用 schtasks /TR，会被引号拆坏）：

  Register-ScheduledTask -TaskName "dsh-bridge-watchdog" `
    -Action (New-ScheduledTaskAction -Execute "<pythonw.exe>" -Argument '"<本文件路径>"') `
    -Trigger (New-ScheduledTaskTrigger -Once -At (Get-Date).Date.AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)) `
    -Settings (New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 5)) -Force
"""
from __future__ import annotations

import json
import msvcrt
import os
import subprocess
import time

HERE = os.path.dirname(os.path.abspath(__file__))
LOG = os.path.join(HERE, "logs", "wrapper.log")
LOCK = os.path.join(HERE, "supervisor.lock")
SUPERVISOR = os.path.join(HERE, "supervisor.pyw")
CREATE_NO_WINDOW = 0x08000000


def config() -> dict:
    try:
        with open(os.path.join(HERE, "bridge-config.json"), "r", encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return {}


def note(msg: str) -> None:
    os.makedirs(os.path.dirname(LOG), exist_ok=True)
    with open(LOG, "a", encoding="utf-8") as fh:
        fh.write(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] watchdog: {msg}\n")


def alive() -> bool:
    try:
        fh = open(LOCK, "a+")
    except OSError:
        return False
    try:
        msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
    except OSError:
        fh.close()
        return True
    try:
        msvcrt.locking(fh.fileno(), msvcrt.LK_UNLCK, 1)
    finally:
        fh.close()
    return False


def main() -> int:
    if alive():
        return 0
    pyw = config().get("pythonwExe") or "pythonw.exe"
    note("bridge is down, starting supervisor")
    subprocess.Popen([pyw, SUPERVISOR], cwd=HERE, creationflags=CREATE_NO_WINDOW, close_fds=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
