#!/usr/bin/env python3
"""跨平台 OS 兼容层：文件锁、脱离会话子进程、PID 存活探测与进程终止。

仅依赖 Python 3 标准库，同时兼容 POSIX（Linux / macOS，Python 3.9+）与 Windows（Python 3.10+）：
1. `flock_ex(fd)` / `flock_un(fd)`：POSIX 使用 `fcntl.flock` 排他锁；Windows 使用 `msvcrt.locking` 字节区间锁，
   并在并发打开时安全降级（捕获 `OSError` 回退为无锁），绝不因锁竞争抛出未捕获异常。
2. `detached_popen_kwargs()`：POSIX 返回 `start_new_session=True`；Windows 返回 `CREATE_NEW_PROCESS_GROUP |
   `DETACHED_PROCESS`。返回值可直接以 `**` 展开传入 `subprocess.Popen`。
3. `is_pid_alive(pid)` / `terminate_pid(pid)`：统一 PID 存活探测与整组终止语义。
"""

from __future__ import annotations

import os
import shutil
import signal
import subprocess
import sys
import time
from typing import Any

IS_WINDOWS = sys.platform == "win32"
WINDOWS = IS_WINDOWS

# Windows 文件锁自旋等待上限（秒）；超时后降级为无锁执行
_LOCK_TIMEOUT_SECONDS = 10.0

if IS_WINDOWS:
    import ctypes
    import msvcrt
    from ctypes import wintypes
else:
    import fcntl

# Win32 进程访问权限与状态常量
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
PROCESS_QUERY_INFORMATION = 0x0400
STILL_ACTIVE = 259


def flock_ex(fd: int) -> None:
    """获取跨进程排他文件锁（阻塞直到拿锁）。失败时安全降级为无锁，不抛出异常。"""
    if fd is None or fd < 0:
        return
    if not IS_WINDOWS:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
        except OSError:
            pass
        return
    # Windows: msvcrt 仅支持限时/非阻塞字节区间锁，需自旋重试；并发冲突时安全降级
    try:
        pos = os.lseek(fd, 0, os.SEEK_CUR)
    except OSError:
        pos = 0
    locked = False
    deadline = time.monotonic() + _LOCK_TIMEOUT_SECONDS
    while not locked:
        try:
            os.lseek(fd, 0, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
            locked = True
            break
        except OSError:
            if time.monotonic() >= deadline:
                break
            time.sleep(0.05)
    if locked:
        return
    try:
        os.lseek(fd, 0, os.SEEK_SET)
        msvcrt.locking(fd, msvcrt.LK_LOCK, 1)
        return
    except OSError:
        # 锁被占用或无法加锁：静默降级，由上层原子替换写入（os.replace）保证最终一致性
        try:
            os.lseek(fd, pos, os.SEEK_SET)
        except OSError:
            pass


def flock_un(fd: int) -> None:
    """释放 `flock_ex` 获取的排他文件锁；任何平台下失败均静默忽略。"""
    if fd is None or fd < 0:
        return
    if not IS_WINDOWS:
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        except OSError:
            pass
        return
    try:
        os.lseek(fd, 0, os.SEEK_SET)
        msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
    except OSError:
        pass


def detached_popen_kwargs() -> dict:
    """返回可使子进程脱离父进程会话/进程组的 `subprocess.Popen` 关键字参数。"""
    if IS_WINDOWS:
        return {
            "creationflags": subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.DETACHED_PROCESS,
        }
    return {"start_new_session": True, "close_fds": True}


def _get_kernel32() -> Any:
    """获取 kernel32（优先 windll，仅在绝对导入失败时回退 WinDLL），任何失败返回 None。"""
    try:
        return ctypes.windll.kernel32
    except Exception:  # noqa: BLE001
        pass
    try:
        return ctypes.WinDLL("kernel32", use_last_error=True)  # type: ignore[attr-defined]
    except Exception:  # noqa: BLE001
        return None


def _windows_pid_alive(pid: int) -> bool:
    """Windows: OpenProcess(0x1000) + GetExitCodeProcess == STILL_ACTIVE(259)。"""
    try:
        kernel32 = _get_kernel32()
        if kernel32 is None:
            return False
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, wintypes.DWORD(pid))
        if not handle:
            handle = kernel32.OpenProcess(PROCESS_QUERY_INFORMATION, False, wintypes.DWORD(pid))
        if not handle:
            return False
        try:
            code = wintypes.DWORD(0)
            if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                return False
            return code.value == STILL_ACTIVE
        finally:
            kernel32.CloseHandle(handle)
    except Exception:  # noqa: BLE001
        return False


def is_pid_alive(pid: int) -> bool:
    """探测 PID 是否仍存活（POSIX 使用 `os.kill(pid, 0)`，Windows 使用 OpenProcess + GetExitCodeProcess）。"""
    try:
        pid_i = int(pid)
    except (TypeError, ValueError):
        return False
    if pid_i <= 0:
        return False
    if IS_WINDOWS:
        return _windows_pid_alive(pid_i)
    try:
        os.kill(pid_i, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        # 进程存在但不属于当前用户
        return True
    except OSError:
        return False


def _taskkill(pid: int) -> bool:
    try:
        exe = shutil.which("taskkill") or "taskkill"
        proc = subprocess.run(
            [exe, "/PID", str(int(pid)), "/T", "/F"],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        return proc.returncode == 0
    except Exception:  # noqa: BLE001
        return False


def terminate_pid(pid: int, *, force: bool = False) -> bool:
    """向 PID（POSIX 下为其独立进程组）发送终止信号，返回信号是否成功发送。

    POSIX：若目标进程为独立进程组组长（`pgid == pid` 且非当前进程组）则 `os.killpg(pgid, SIGTERM)`，
    否则 `os.kill(pid, SIGTERM)`；`force=True` 时发送 `SIGKILL`。
    Windows：先 `os.kill(pid, SIGTERM)`（CTRL_BREAK_EVENT），失败回退 `taskkill /PID <pid> /T /F`。
    """
    try:
        pid_i = int(pid)
    except (TypeError, ValueError):
        return False
    if pid_i <= 1:
        return False
    if IS_WINDOWS:
        try:
            os.kill(pid_i, signal.SIGTERM)
            return True
        except Exception:  # noqa: BLE001
            return _taskkill(pid_i)
    sig = signal.SIGKILL if force else signal.SIGTERM
    try:
        pgid = os.getpgid(pid_i)
    except OSError:
        pgid = -1
    try:
        if pgid == pid_i and pgid != os.getpgrp():
            os.killpg(pgid, sig)
        else:
            os.kill(pid_i, sig)
        return True
    except OSError:
        # 进程组已消失时回退单进程信号
        try:
            os.kill(pid_i, sig)
            return True
        except OSError:
            return False

