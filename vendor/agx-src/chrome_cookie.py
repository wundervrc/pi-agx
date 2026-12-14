#!/usr/bin/env python3
"""零第三方依赖的本地浏览器 `.google.com` 会话自动提取与 1061 过期无感续期模块。

支持的浏览器内核：
- Chromium 系（macOS / Linux）：Chrome / Canary / Chromium / Brave / Edge / Arc / Helium；
- Gecko 系（Firefox / Zen / LibreWolf / Floorp，macOS / Linux / Windows）：直接读取未加密的 `moz_cookies` 表。

安全与隐私边界契约：
1. 严格最小范围查询：SQL 语句硬编码仅查询 `.google.com` / `gemini.google.com` 域名下的 Google 登录态白名单键，
   物理上绝不读取或解密任何其他网站的 Cookie。
2. 零锁库与实时 WAL 读取：将 `Cookies` / `cookies.sqlite` 连同 `-wal` / `-shm` 复制到 0700 临时目录只读打开，
   既不阻塞运行中的浏览器，又能读取浏览器刚轮换写入 WAL 的最新 `__Secure-1PSIDTS`。
3. 零第三方 Python 依赖：macOS 使用系统 Keychain (`security`) + `libSystem.B.dylib` (`CCCrypt`) 纯内存 AES-128-CBC 解密；
   Linux 支持 `secret-tool` (`v11`) 与默认 `peanuts` (`v10`) + `openssl` 解密；精确剥离 Chromium v24+ 的 32 字节域名 SHA-256 头。
   仅在日志与结果元数据中输出浏览器/Profile 名称与键数量，绝不打印任何 Cookie 明文值。
"""

from __future__ import annotations

import ctypes
import ctypes.util
import hashlib
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

# 严格限定的 Google / Gemini 会话白名单 Cookie 键名（绝不读取任何无关 Cookie）
GOOGLE_COOKIE_WHITELIST: tuple[str, ...] = (
    "__Secure-1PSID",
    "__Secure-3PSID",
    "__Secure-1PSIDTS",
    "__Secure-3PSIDTS",
    "__Secure-1PSIDRTS",
    "__Secure-3PSIDRTS",
    "__Secure-1PSIDCC",
    "__Secure-3PSIDCC",
    "__Secure-1PAPISID",
    "__Secure-3PAPISID",
    "SAPISID",
    "APISID",
    "SSID",
    "HSID",
    "SID",
    "SIDCC",
    "OSID",
    "__Secure-OSID",
    "NID",
    "AEC",
    "SEARCH_SAMESITE",
)

ALLOWED_GOOGLE_HOSTS: tuple[str, ...] = (
    ".google.com",
    "google.com",
    "gemini.google.com",
    ".gemini.google.com",
)

CORE_REQUIRED_KEYS = frozenset({"__Secure-1PSID", "SAPISID"})

# 支持的 Chromium 内核浏览器目录与钥匙串服务名映射
MACOS_BROWSERS: dict[str, tuple[str, str, str]] = {
    "chrome": ("~/Library/Application Support/Google/Chrome", "Chrome Safe Storage", "Chrome"),
    "canary": ("~/Library/Application Support/Google/Chrome Canary", "Chrome Safe Storage", "Chrome"),
    "chromium": ("~/Library/Application Support/Chromium", "Chromium Safe Storage", "Chromium"),
    "brave": ("~/Library/Application Support/BraveSoftware/Brave-Browser", "Brave Safe Storage", "Brave"),
    "edge": ("~/Library/Application Support/Microsoft Edge", "Microsoft Edge Safe Storage", "Microsoft Edge"),
    "arc": ("~/Library/Application Support/Arc/User Data", "Arc Safe Storage", "Arc"),
    "helium": ("~/Library/Application Support/net.imput.helium", "Helium Safe Storage", "Helium"),
}

LINUX_BROWSERS: dict[str, tuple[str, str]] = {
    "chrome": ("~/.config/google-chrome", "chrome"),
    "chromium": ("~/.config/chromium", "chromium"),
    "brave": ("~/.config/BraveSoftware/Brave-Browser", "brave"),
    "edge": ("~/.config/microsoft-edge", "microsoft-edge"),
    "helium": ("~/.config/net.imput.helium", "helium"),
}

# 支持的 Gecko 内核浏览器（Firefox / Zen / LibreWolf / Floorp）Profile 根目录映射
GECKO_BROWSERS: dict[str, dict[str, str]] = {
    "zen": {
        "linux": "~/.config/zen",
        "darwin": "~/Library/Application Support/zen/Profiles",
        "win32": os.path.join("%APPDATA%", "zen", "Profiles"),
    },
    "firefox": {
        "linux": "~/.mozilla/firefox",
        "darwin": "~/Library/Application Support/Firefox/Profiles",
        "win32": os.path.join("%APPDATA%", "Mozilla", "Firefox", "Profiles"),
    },
    "librewolf": {
        "linux": "~/.librewolf",
        "darwin": "~/Library/Application Support/librewolf/Profiles",
        "win32": os.path.join("%APPDATA%", "librewolf", "Profiles"),
    },
    "floorp": {
        "linux": "~/.floorp",
        "darwin": "~/Library/Application Support/Floorp/Profiles",
        "win32": os.path.join("%APPDATA%", "Floorp", "Profiles"),
    },
}

GECKO_COOKIE_DB = "cookies.sqlite"

_AUTO_REFRESH_LOCK = threading.Lock()
_LAST_AUTO_REFRESH_TS = 0.0
_MIN_REFRESH_INTERVAL_SEC = 10.0


def is_supported_platform() -> bool:
    """当前平台是否支持本地浏览器 Cookie 扫描（macOS / Linux / Windows）。"""
    return sys.platform in ("darwin", "linux", "win32")


def is_gecko_browser(browser: str) -> bool:
    return str(browser or "").strip().lower() in GECKO_BROWSERS


def chromium_browsers() -> list[str]:
    """当前平台可扫描的 Chromium 系浏览器标识列表（Windows 受 v20 App-Bound 保护，不提供）。"""
    if sys.platform == "darwin":
        return list(MACOS_BROWSERS)
    if sys.platform == "linux":
        return list(LINUX_BROWSERS)
    return []


def gecko_browsers(platform: str | None = None) -> list[str]:
    """当前平台（或指定平台）可扫描的 Gecko 系浏览器标识列表。"""
    plat = platform or sys.platform
    return [b for b, locs in GECKO_BROWSERS.items() if plat in locs]


def supported_browsers(platform: str | None = None) -> list[str]:
    """返回指定平台支持的浏览器标识（含 auto），供 CLI 校验与帮助文本使用。"""
    plat = platform or sys.platform
    if plat == "darwin":
        chromiums = list(MACOS_BROWSERS)
    elif plat == "linux":
        chromiums = list(LINUX_BROWSERS)
    else:
        chromiums = []
    return ["auto", *chromiums, *gecko_browsers(plat)]


def candidate_browsers(browser: str = "auto") -> list[str]:
    """解析 `--browser` 参数：auto 返回当前平台全部候选（Chromium + Gecko）扫描顺序。"""
    b_req = (browser or "auto").strip().lower()
    chrome_list = chromium_browsers()
    gecko_list = gecko_browsers()
    if b_req in ("", "auto"):
        # 先探测 Chromium（更常见），再探测 Gecko
        return [*chrome_list, *gecko_list]
    if b_req in GECKO_BROWSERS:
        return [b_req]
    if b_req in chrome_list:
        # 显式指定 chrome 时继续回退探测其它 Chromium 分支（保持原有兼容行为）
        if b_req == "chrome":
            return [b_req, *(alt for alt in chrome_list if alt != b_req)]
        return [b_req]
    return [b_req]


def _aes128_cbc_decrypt_macos_cc(key: bytes, iv: bytes, ciphertext: bytes) -> bytes | None:
    """使用 macOS 原生 libSystem CommonCrypto CCCrypt 在内存中直接完成 AES-128-CBC + PKCS7 解密。"""
    if sys.platform != "darwin":
        return None
    try:
        lib_path = ctypes.util.find_library("System") or "/usr/lib/libSystem.B.dylib"
        lib = ctypes.CDLL(lib_path)
        # CCCryptorStatus CCCrypt(CCOperation op, CCAlgorithm alg, CCOptions options,
        #   const void *key, size_t keyLength, const void *iv,
        #   const void *dataIn, size_t dataInLength, void *dataOut, size_t dataOutAvailable, size_t *dataOutMoved)
        kCCDecrypt = 1
        kCCAlgorithmAES128 = 0
        kCCOptionPKCS7Padding = 1
        out_buf = ctypes.create_string_buffer(len(ciphertext) + 32)
        moved = ctypes.c_size_t(0)
        status = lib.CCCrypt(
            ctypes.c_uint32(kCCDecrypt),
            ctypes.c_uint32(kCCAlgorithmAES128),
            ctypes.c_uint32(kCCOptionPKCS7Padding),
            ctypes.c_char_p(key),
            ctypes.c_size_t(len(key)),
            ctypes.c_char_p(iv),
            ctypes.c_char_p(ciphertext),
            ctypes.c_size_t(len(ciphertext)),
            out_buf,
            ctypes.c_size_t(len(out_buf)),
            ctypes.byref(moved),
        )
        if status == 0:
            return out_buf.raw[: moved.value]
    except Exception:  # noqa: BLE001
        return None
    return None


def _aes128_cbc_decrypt_openssl(key: bytes, iv: bytes, ciphertext: bytes) -> bytes | None:
    """通用 POSIX 兜底：通过系统 openssl 解密（密钥经参数传递，仅在本机短生命周期子进程中可见）。"""
    try:
        # 注意 openssl -K/-iv 需传 hex；若在无 CommonCrypto 的 Linux 上运行，单次短进程很快结束
        proc = subprocess.run(
            ["openssl", "enc", "-aes-128-cbc", "-d", "-K", key.hex(), "-iv", iv.hex()],
            input=ciphertext,
            capture_output=True,
            timeout=3,
            check=False,
        )
        if proc.returncode == 0:
            return proc.stdout
    except Exception:  # noqa: BLE001
        return None
    return None


def _aes128_cbc_decrypt(key: bytes, ciphertext: bytes) -> bytes | None:
    if not ciphertext or (len(ciphertext) % 16) != 0:
        return None
    iv = b" " * 16
    pt = _aes128_cbc_decrypt_macos_cc(key, iv, ciphertext)
    if pt is not None:
        return pt
    return _aes128_cbc_decrypt_openssl(key, iv, ciphertext)


def _get_macos_keychain_secret(service: str, account: str) -> str:
    """读取 macOS Keychain 中的浏览器 Safe Storage 主密码（首次调用触发系统原生授权框）。"""
    proc: subprocess.CompletedProcess[str] | None = None
    for idx, cmd in enumerate((
        ["security", "find-generic-password", "-w", "-s", service, "-a", account],
        ["security", "find-generic-password", "-w", "-s", service],
    )):
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=45, check=False)
        if proc.returncode == 0 and proc.stdout.strip():
            return proc.stdout.strip()
        stderr_l = (proc.stderr or "").lower()
        if idx == 0 and (
            proc.returncode == 128
            or "user canceled" in stderr_l
            or "interaction is not allowed" in stderr_l
        ):
            break
    err = (proc.stderr if proc is not None else "" or "").strip()
    raise RuntimeError(
        f"未能从 macOS 钥匙串读取 `{service}` ({err or '用户取消或未安装该浏览器'})。"
        "若拒绝了钥匙串弹窗，可重新运行并在系统弹窗中点击“始终允许”，或改用 `agx login --clipboard` 复制 cURL。"
    )


def _derive_browser_keys(browser: str) -> dict[str, bytes]:
    """返回 {'v10': key_bytes, 'v11': key_bytes} 派生密钥字典（仅 Chromium 系需要，Gecko 明文存储）。"""
    b_key = browser.lower().strip()
    if b_key in GECKO_BROWSERS:
        raise ValueError(f"{browser} 为 Gecko 内核浏览器，其 Cookie 为明文存储，无需派生解密密钥。")
    if sys.platform == "darwin":
        if b_key not in MACOS_BROWSERS:
            raise ValueError(f"不支持的浏览器标识: {browser}（可选: {', '.join(MACOS_BROWSERS)}）")
        _, service, account = MACOS_BROWSERS[b_key]
        pw = _get_macos_keychain_secret(service, account)
        k10 = hashlib.pbkdf2_hmac("sha1", pw.encode("utf-8"), b"saltysalt", 1003, dklen=16)
        return {"v10": k10}

    if sys.platform == "linux":
        if b_key not in LINUX_BROWSERS:
            raise ValueError(f"不支持的浏览器标识: {browser}（可选: {', '.join(LINUX_BROWSERS)}）")
        _, app_name = LINUX_BROWSERS[b_key]
        k10 = hashlib.pbkdf2_hmac("sha1", b"peanuts", b"saltysalt", 1, dklen=16)
        keys = {"v10": k10}
        try:
            proc = subprocess.run(
                ["secret-tool", "lookup", "application", app_name],
                capture_output=True,
                text=True,
                timeout=5,
                check=False,
            )
            if proc.returncode == 0 and proc.stdout.strip():
                keys["v11"] = hashlib.pbkdf2_hmac(
                    "sha1", proc.stdout.strip().encode("utf-8"), b"saltysalt", 1, dklen=16
                )
        except Exception:  # noqa: BLE001
            pass
        return keys

    raise RuntimeError("Chromium 内核自动解密仅支持 macOS 与 Linux（Windows 因 Chrome v20 App-Bound 保护请改用 Firefox/Zen 等 Gecko 浏览器或 Copy as cURL）。")


def _expand_home_path(raw_dir: str) -> Path:
    """展开 `~`、`%APPDATA%` 等用户目录占位符，并优先采用系统真实 Home 目录。"""
    expanded_env = os.path.expandvars(raw_dir)
    if sys.platform == "win32":
        expanded_env = expanded_env.replace("/", os.sep)
    expanded = Path(os.path.expanduser(expanded_env))
    if expanded.is_dir() or not raw_dir.startswith("~/"):
        return expanded
    try:
        real_home_raw = os.path.expanduser("~")
        real_home = Path(real_home_raw)
        alt = real_home / raw_dir[2:]
        if alt.is_dir():
            return alt
    except Exception:  # noqa: BLE001
        pass
    return expanded


def _chromium_user_data_dir(browser: str) -> Path:
    b_key = browser.lower().strip()
    if sys.platform == "darwin":
        raw_dir = MACOS_BROWSERS[b_key][0]
    elif sys.platform == "linux":
        raw_dir = LINUX_BROWSERS[b_key][0]
    else:
        raise RuntimeError("当前操作系统不支持 Chromium 浏览器数据库扫描。")
    return _expand_home_path(raw_dir)


def _browser_user_data_dir(browser: str) -> Path:
    b_key = browser.lower().strip()
    if b_key in GECKO_BROWSERS:
        plat = sys.platform
        if plat not in GECKO_BROWSERS[b_key]:
            raise RuntimeError(f"{b_key} 浏览器在 {plat} 平台不受支持。")
        return _expand_home_path(GECKO_BROWSERS[b_key][plat])
    return _chromium_user_data_dir(b_key)


def _iter_gecko_profile_dirs(root: Path) -> list[Path]:
    """列举 Gecko 浏览器 Profile 根目录下（含 `Profiles/` 子层）所有包含 `cookies.sqlite` 的目录。"""
    seen: set[str] = set()
    found: list[Path] = []

    def _add(cand: Path) -> None:
        if not cand.is_dir():
            return
        key = str(cand).lower() if sys.platform == "win32" else str(cand)
        if key in seen:
            return
        seen.add(key)
        found.append(cand)

    roots = [root]
    profiles_sub = root / "Profiles"
    if profiles_sub.is_dir():
        roots.append(profiles_sub)
    for base in roots:
        _add(base)
        try:
            children = sorted((p for p in base.iterdir() if p.is_dir()), key=lambda p: p.name.lower())
        except OSError:
            children = []
        for child in children:
            _add(child)
    return [d for d in found if (d / GECKO_COOKIE_DB).is_file()]


def _parse_firefox_profiles_ini(root: Path) -> dict[str, tuple[str, bool]]:
    """解析 Firefox 系 `profiles.ini`，返回 {profile 目录名: (Path, IsDefault)}。"""
    ini_p = root / "profiles.ini"
    if not ini_p.is_file():
        return {}
    try:
        text = ini_p.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return {}
    out: dict[str, tuple[str, bool]] = {}
    cur: dict[str, str] = {}
    sections: list[dict[str, str]] = []
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or line.startswith(";"):
            continue
        if line.startswith("[") and line.endswith("]"):
            if cur:
                sections.append(cur)
            cur = {"__section__": line[1:-1].strip()}
            continue
        if "=" in line and cur is not None:
            k, _, v = line.partition("=")
            cur[k.strip().lower()] = v.strip()
    if cur:
        sections.append(cur)
    for sec in sections:
        name = str(sec.get("name") or "").strip()
        if not name:
            continue
        is_relative = str(sec.get("isrelative") or "1").strip() == "1"
        path_val = str(sec.get("path") or name).strip()
        prof_dir = (root / path_val) if is_relative else Path(os.path.expanduser(path_val))
        if not prof_dir.is_dir():
            continue
        is_default = str(sec.get("default") or "0").strip() == "1"
        prev = out.get(name)
        if prev is None or is_default:
            out[name] = (str(prof_dir), is_default)
    return out


def _display_name_from_dir(dir_name: str) -> str:
    """将 Zen/Floorp 等 `xxxx.Default (release)` 目录名转成友好的展示名。"""
    name = dir_name
    if "." in name and not name.lower().startswith("profile "):
        head, _, tail = name.partition(".")
        if len(head) >= 4 and tail:
            name = tail
    return name.replace("_", " ").strip() or dir_name


def discover_gecko_profiles(browser: str) -> list[dict[str, Any]]:
    """发现 Gecko 浏览器（Firefox / Zen / LibreWolf / Floorp）下所有包含 `cookies.sqlite` 的 Profile。"""
    try:
        root = _browser_user_data_dir(browser)
    except (KeyError, RuntimeError):
        return []
    if not root.is_dir():
        return []

    ini_map = _parse_firefox_profiles_ini(root)
    profiles: list[dict[str, Any]] = []
    seen_paths: set[str] = set()
    for prof_dir in _iter_gecko_profile_dirs(root):
        try:
            key = str(prof_dir.resolve())
        except OSError:
            key = str(prof_dir)
        if key in seen_paths:
            continue
        seen_paths.add(key)
        db_p = prof_dir / GECKO_COOKIE_DB
        wal_p = db_p.with_name(db_p.name + "-wal")
        try:
            mtime = max(
                db_p.stat().st_mtime,
                wal_p.stat().st_mtime if wal_p.is_file() else 0.0,
            )
        except OSError:
            mtime = 0.0
        ini_hit = ini_map.get(prof_dir.name)
        is_default = False
        display = _display_name_from_dir(prof_dir.name)
        if ini_hit is not None:
            is_default = ini_hit[1]
        profiles.append({
            "profile_id": prof_dir.name,
            "display_name": f"{display}{(' · 默认') if is_default else ''}",
            "user_name": "",
            "db_path": db_p,
            "mtime": mtime,
            "engine": "gecko",
        })
    profiles.sort(key=lambda x: (float(x["mtime"]), x["display_name"]), reverse=True)
    return profiles


def discover_browser_profiles(browser: str = "chrome") -> list[dict[str, Any]]:
    """发现指定浏览器下所有包含 Cookies 数据库的 Profile 目录及显示元数据（Chromium 与 Gecko 统一返回）。"""
    if is_gecko_browser(browser):
        return discover_gecko_profiles(browser)

    root = _chromium_user_data_dir(browser)
    if not root.is_dir():
        return []

    info_cache: dict[str, Any] = {}
    local_state_p = root / "Local State"
    if local_state_p.is_file():
        try:
            ls_doc = json.loads(local_state_p.read_text(encoding="utf-8", errors="replace"))
            info_cache = ((ls_doc.get("profile") or {}).get("info_cache")) or {}
        except Exception:  # noqa: BLE001
            info_cache = {}

    candidates: list[Path] = []
    if (root / "Default").is_dir():
        candidates.append(root / "Default")
    candidates.extend(sorted(p for p in root.glob("Profile *") if p.is_dir()))

    profiles: list[dict[str, Any]] = []
    for prof_dir in candidates:
        db_p = prof_dir / "Network" / "Cookies"
        if not db_p.is_file():
            db_p = prof_dir / "Cookies"
        if not db_p.is_file():
            continue
        meta = info_cache.get(prof_dir.name) if isinstance(info_cache, dict) else {}
        if not isinstance(meta, dict):
            meta = {}
        wal_p = db_p.with_name(db_p.name + "-wal")
        mtime = max(
            db_p.stat().st_mtime,
            wal_p.stat().st_mtime if wal_p.is_file() else 0.0,
        )
        profiles.append({
            "profile_id": prof_dir.name,
            "display_name": str(meta.get("name") or prof_dir.name),
            "user_name": str(meta.get("user_name") or ""),
            "db_path": db_p,
            "mtime": mtime,
            "engine": "chromium",
        })
    profiles.sort(key=lambda x: float(x["mtime"]), reverse=True)
    return profiles


def _strip_chromium_domain_prefix(plaintext: bytes, host_key: str, meta_version: int) -> str:
    """精确剥除 Chromium Cookie DB v24+ 在明文前附加的 32 字节 SHA-256(host_key) 前缀。"""
    expected_hash = hashlib.sha256(host_key.encode("utf-8")).digest()
    if len(plaintext) >= 32 and plaintext[:32] == expected_hash:
        plaintext = plaintext[32:]
    elif meta_version >= 24 and len(plaintext) > 32:
        # 兜底：若前 32 字节含不可打印字节而 32 字节之后全部为合法 ASCII Cookie 字符
        head, tail = plaintext[:32], plaintext[32:]
        if any(b < 0x20 or b > 0x7E for b in head) and all(0x20 <= b <= 0x7E for b in tail):
            plaintext = tail
    return plaintext.decode("utf-8", errors="ignore").strip()


def _extract_profile_google_cookies(db_path: Path, keys: dict[str, bytes]) -> tuple[dict[str, str], int]:
    """从单个 Chromium Profile 的 Cookies (+ -wal/-shm) 快照中解密 `.google.com` 白名单会话 Cookie。"""
    with tempfile.TemporaryDirectory(prefix="agx_cdb_") as td:
        td_p = Path(td)
        os.chmod(td_p, 0o700)
        dst_db = td_p / "Cookies"
        shutil.copy2(db_path, dst_db)
        for suffix in ("-wal", "-shm"):
            side = db_path.with_name(db_path.name + suffix)
            if side.is_file():
                try:
                    shutil.copy2(side, td_p / ("Cookies" + suffix))
                except OSError:
                    pass

        conn = sqlite3.connect(str(dst_db))
        try:
            cur = conn.cursor()
            meta_ver = 0
            try:
                row = cur.execute("SELECT value FROM meta WHERE key = 'version'").fetchone()
                if row and str(row[0]).isdigit():
                    meta_ver = int(row[0])
            except sqlite3.Error:
                meta_ver = 0

            host_ph = ",".join("?" for _ in ALLOWED_GOOGLE_HOSTS)
            name_ph = ",".join("?" for _ in GOOGLE_COOKIE_WHITELIST)
            sql = (
                f"SELECT host_key, name, value, encrypted_value, expires_utc, last_access_utc "
                f"FROM cookies WHERE host_key IN ({host_ph}) AND name IN ({name_ph}) "
                f"ORDER BY last_access_utc ASC"
            )
            rows = cur.execute(sql, (*ALLOWED_GOOGLE_HOSTS, *GOOGLE_COOKIE_WHITELIST)).fetchall()
        finally:
            conn.close()

    now_chrome_us = int((time.time() + 11644473600) * 1_000_000)
    jar: dict[str, str] = {}
    latest_access = 0

    for host_key, name, plain_val, enc_val, expires_utc, last_access_utc in rows:
        if expires_utc and int(expires_utc) > 0 and int(expires_utc) < now_chrome_us:
            continue
        val_str = str(plain_val or "").strip()
        if not val_str and enc_val:
            enc_bytes = bytes(enc_val)
            prefix = enc_bytes[:3].decode("ascii", errors="ignore")
            dec_key = keys.get(prefix)
            if dec_key:
                pt = _aes128_cbc_decrypt(dec_key, enc_bytes[3:])
                if pt:
                    val_str = _strip_chromium_domain_prefix(pt, str(host_key), meta_ver)
        if val_str and not any(ch in val_str for ch in (";", "\r", "\n", "\x00")):
            jar[str(name)] = val_str
            latest_access = max(latest_access, int(last_access_utc or 0))

    return jar, latest_access


def _profile_has_google_cookie_rows(db_path: Path, engine: str = "chromium") -> bool:
    """零钥匙串开销的快速 SQLite 预检：确认该浏览器 Profile 是否确实存在 `.google.com` 核心登录态行，避免对未登录浏览器弹出系统钥匙串授权框。"""
    if engine == "gecko":
        return _profile_has_gecko_cookie_rows(db_path)
    with tempfile.TemporaryDirectory(prefix="agx_cprobe_") as td:
        td_p = Path(td)
        os.chmod(td_p, 0o700)
        dst_db = td_p / "Cookies"
        try:
            shutil.copy2(db_path, dst_db)
            for suffix in ("-wal", "-shm"):
                side = db_path.with_name(db_path.name + suffix)
                if side.is_file():
                    shutil.copy2(side, td_p / ("Cookies" + suffix))
            conn = sqlite3.connect(str(dst_db))
            try:
                cur = conn.cursor()
                host_ph = ",".join("?" for _ in ALLOWED_GOOGLE_HOSTS)
                req_keys = tuple(CORE_REQUIRED_KEYS)
                key_ph = ",".join("?" for _ in req_keys)
                row = cur.execute(
                    f"SELECT COUNT(DISTINCT name) FROM cookies WHERE host_key IN ({host_ph}) AND name IN ({key_ph})",
                    (*ALLOWED_GOOGLE_HOSTS, *req_keys),
                ).fetchone()
                return bool(row and int(row[0] or 0) >= len(req_keys))
            finally:
                conn.close()
        except Exception:  # noqa: BLE001
            return False


def _copy_gecko_snapshot(db_path: Path, td_p: Path) -> Path:
    """将 Gecko `cookies.sqlite` (+ `-wal` / `-shm`) 复制到私有临时目录，避免锁住运行中的浏览器。"""
    dst_db = td_p / GECKO_COOKIE_DB
    shutil.copy2(db_path, dst_db)
    for suffix in ("-wal", "-shm"):
        side = db_path.with_name(db_path.name + suffix)
        if side.is_file():
            try:
                shutil.copy2(side, td_p / (GECKO_COOKIE_DB + suffix))
            except OSError:
                pass
    return dst_db


def _profile_has_gecko_cookie_rows(db_path: Path) -> bool:
    """Gecko Profile 快速预检：仅在 `moz_cookies` 确实含 `.google.com` 核心登录行时才继续读取。"""
    try:
        with tempfile.TemporaryDirectory(prefix="agx_gprobe_") as td:
            td_p = Path(td)
            os.chmod(td_p, 0o700)
            dst_db = _copy_gecko_snapshot(db_path, td_p)
            conn = sqlite3.connect(str(dst_db))
            try:
                cur = conn.cursor()
                host_ph = ",".join("?" for _ in ALLOWED_GOOGLE_HOSTS)
                req_keys = tuple(CORE_REQUIRED_KEYS)
                key_ph = ",".join("?" for _ in req_keys)
                row = cur.execute(
                    f"SELECT COUNT(DISTINCT name) FROM moz_cookies WHERE host IN ({host_ph}) AND name IN ({key_ph})",
                    (*ALLOWED_GOOGLE_HOSTS, *req_keys),
                ).fetchone()
                return bool(row and int(row[0] or 0) >= len(req_keys))
            finally:
                conn.close()
    except Exception:  # noqa: BLE001
        return False


def _extract_gecko_profile_google_cookies(db_path: Path) -> tuple[dict[str, str], int]:
    """从单个 Gecko Profile 的 `cookies.sqlite` (+ -wal/-shm) 快照中读取 `.google.com` 白名单明文会话 Cookie。"""
    with tempfile.TemporaryDirectory(prefix="agx_gdb_") as td:
        td_p = Path(td)
        os.chmod(td_p, 0o700)
        dst_db = _copy_gecko_snapshot(db_path, td_p)
        conn = sqlite3.connect(str(dst_db))
        try:
            cur = conn.cursor()
            host_ph = ",".join("?" for _ in ALLOWED_GOOGLE_HOSTS)
            name_ph = ",".join("?" for _ in GOOGLE_COOKIE_WHITELIST)
            sql = (
                f"SELECT host, name, value FROM moz_cookies "
                f"WHERE host IN ({host_ph}) AND name IN ({name_ph})"
            )
            rows = cur.execute(sql, (*ALLOWED_GOOGLE_HOSTS, *GOOGLE_COOKIE_WHITELIST)).fetchall()
        finally:
            conn.close()

    jar: dict[str, str] = {}
    for _host, name, value in rows:
        val_str = str(value or "").strip()
        if val_str and not any(ch in val_str for ch in (";", "\r", "\n", "\x00")):
            jar[str(name)] = val_str
    return jar, int(time.time() * 1_000_000)


def _profile_matches(prof: dict[str, Any], want_lower: str) -> bool:
    if prof["profile_id"].lower() == want_lower:
        return True
    if prof["display_name"].lower() == want_lower:
        return True
    if want_lower in prof["display_name"].lower():
        return True
    user_name = str(prof.get("user_name") or "")
    return bool(user_name) and want_lower in user_name.lower()


def scan_chrome_google_sessions(
    *,
    browser: str = "auto",
    profile: str | None = None,
) -> list[dict[str, Any]]:
    """扫描本地浏览器各 Profile 中有效的 Google 登录态 Cookie。

    `browser='auto'` 时自动跨已安装浏览器零打扰探测：
    - macOS / Linux：Chromium 系（Chrome/Brave/Edge/Arc/Helium 等）→ Gecko 系（Firefox/Zen/LibreWolf/Floorp）；
    - Windows：Gecko 系（Firefox/Zen/LibreWolf/Floorp，Chromium 受 v20 App-Bound 保护不参与自动解密）。
    """
    candidates = candidate_browsers(browser)
    b_req = (browser or "auto").strip().lower() or "auto"
    want = (profile or "").strip().lower()
    results: list[dict[str, Any]] = []
    saw_any_db = False
    matched_any_profile = False

    for b_cand in candidates:
        try:
            profs = discover_browser_profiles(b_cand)
        except (KeyError, RuntimeError, OSError):
            profs = []
        if not profs:
            continue
        saw_any_db = True
        if want:
            profs = [p for p in profs if _profile_matches(p, want)]
            if not profs:
                continue
        matched_any_profile = True

        engine = "gecko" if is_gecko_browser(b_cand) else "chromium"
        # Chromium 仅在 SQLite 确实含有 `.google.com` 核心登录行时才请求系统钥匙串解密密钥
        eligible_profs = [p for p in profs if _profile_has_google_cookie_rows(p["db_path"], engine)]
        if not eligible_profs:
            if b_req != "auto" and b_cand == b_req and b_req != "chrome":
                break
            continue

        keys: dict[str, bytes] = {}
        if engine == "chromium":
            try:
                keys = _derive_browser_keys(b_cand)
            except Exception:  # noqa: BLE001
                if b_req == b_cand:
                    raise
                continue

        for p in eligible_profs:
            try:
                if engine == "gecko":
                    jar, latest_us = _extract_gecko_profile_google_cookies(p["db_path"])
                else:
                    jar, latest_us = _extract_profile_google_cookies(p["db_path"], keys)
            except Exception:  # noqa: BLE001
                continue
            if not CORE_REQUIRED_KEYS.issubset(jar.keys()):
                continue
            has_ts = int("__Secure-1PSIDTS" in jar or "__Secure-3PSIDTS" in jar)
            cookie_header = "; ".join(f"{k}={v}" for k, v in jar.items())
            results.append({
                "browser": b_cand,
                "engine": engine,
                "profile_id": p["profile_id"],
                "display_name": p["display_name"],
                "user_name": p["user_name"],
                "cookies": jar,
                "cookie_str": cookie_header,
                "key_count": len(jar),
                "has_ts": has_ts,
                "latest_access_utc": latest_us,
            })
        # 若首个拥有有效登录态的浏览器已产出结果，立即返回，不触发其他浏览器的钥匙串弹窗
        if results:
            break

    if not saw_any_db:
        if not is_supported_platform():
            raise RuntimeError("当前操作系统不支持本地浏览器 Cookie 扫描（仅支持 macOS / Linux / Windows）。")
        raise RuntimeError(f"未在本机找到 {browser} 浏览器的 Cookie 数据库。")
    if want and not matched_any_profile:
        raise ValueError(f"未找到匹配的浏览器 Profile: {profile!r}")

    results.sort(key=lambda r: (r["has_ts"], r["key_count"], r["latest_access_utc"]), reverse=True)
    return results


def list_all_profiles(browser: str = "auto") -> list[tuple[str, dict[str, Any]]]:
    """只读枚举本机所有候选浏览器的 Profile（不读取任何 Cookie 值），返回 [(browser, profile), ...]。"""
    out: list[tuple[str, dict[str, Any]]] = []
    for b_cand in candidate_browsers(browser):
        try:
            profs = discover_browser_profiles(b_cand)
        except (KeyError, RuntimeError, OSError):
            profs = []
        for p in profs:
            out.append((b_cand, p))
    return out


def bootstrap_chrome_login(
    *,
    browser: str = "",
    profile: str | None = None,
    authuser: str | None = None,
    palette: Any = None,
    quiet: bool = False,
    auto_refresh: bool | None = None,
) -> tuple[bool, str, dict[str, Any]]:
    """一键扫描本地浏览器 `.google.com` 登录态并执行首次同步与绑定（默认读取 config.json auth 配置）。"""
    if not is_supported_platform():
        return False, "", {}
    import agx_cli as ga

    ucfg = ga._load_user_cfg()
    auth_cfg = ucfg.get("auth") if isinstance(ucfg.get("auth"), dict) else {}
    eff_browser = (browser or str(auth_cfg.get("browser") or "auto")).strip() or "auto"
    eff_profile = profile if profile is not None else (str(auth_cfg.get("profile") or "").strip() or None)
    cfg_au = str(auth_cfg.get("authuser") or "auto").strip()
    eff_authuser = authuser if authuser is not None else (None if cfg_au.lower() == "auto" else cfg_au)
    eff_auto_refresh = bool(auth_cfg.get("auto_refresh", True)) if auto_refresh is None else bool(auto_refresh)

    pal = palette or ga.AnsiPalette("auto")
    if not quiet:
        b_label = "本地 Chromium / Gecko 系" if eff_browser == "auto" else eff_browser
        print(pal.meta(f"正在自动扫描{b_label}浏览器的 Google 登录态 (仅读取 .google.com 会话键)..."), flush=True)
    sessions = scan_chrome_google_sessions(browser=eff_browser, profile=eff_profile)
    if not sessions:
        return False, "", {}

    for cand in sessions:
        if not quiet:
            acct = f" · {ga.mask_secret(cand['user_name'], False)}" if cand["user_name"] else ""
            print(
                pal.meta(
                    f"检测到本地会话: {cand['browser']}/{cand['profile_id']} ({cand['display_name']}{acct}, {cand['key_count']} 键)，正在自动连接..."
                ),
                flush=True,
            )
        ga.write_secret_file(ga.COOKIE_FILE, cand["cookie_str"] + "\n")
        state = ga.perform_sync(
            allow_unauth=False,
            show_secrets=False,
            authuser_override=eff_authuser,
            palette=pal,
            quiet=quiet,
        )
        if state.get("logged_in"):
            if eff_auto_refresh:
                with ga._state_flock():
                    disk = ga.load_state() or state
                    disk["cookie_source"] = {
                        "mode": "chrome",
                        "engine": cand.get("engine", "chromium"),
                        "browser": cand["browser"],
                        "profile_id": cand["profile_id"],
                        "refreshed_at": time.strftime("%Y-%m-%d %H:%M:%S"),
                    }
                    ga.save_state(disk)
                    state["cookie_source"] = disk["cookie_source"]
            if not quiet:
                print(pal.ok(f"已自动连接本地 {cand['browser']} ({cand['profile_id']}) 并开启过期自动无感续期。"), flush=True)
            return True, cand["cookie_str"], state
    return False, "", {}


def try_auto_refresh_from_chrome(state: dict[str, Any]) -> tuple[bool, str, dict[str, Any]]:
    """当请求遇到 1061 会话轮换过期且当前绑定了本地浏览器来源时，自动从本地浏览器刷新一次 Cookie 与 XSRF。"""
    global _LAST_AUTO_REFRESH_TS
    if not is_supported_platform():
        return False, "", state
    src = state.get("cookie_source")
    if not isinstance(src, dict) or src.get("mode") != "chrome":
        return False, "", state

    with _AUTO_REFRESH_LOCK:
        now = time.monotonic()
        if (now - _LAST_AUTO_REFRESH_TS) < _MIN_REFRESH_INTERVAL_SEC:
            import agx_cli as ga

            return True, ga.load_cookie(), ga.load_state()
        _LAST_AUTO_REFRESH_TS = now

        browser = str(src.get("browser") or "chrome")
        prof_id = str(src.get("profile_id") or "") or None
        try:
            import agx_cli as ga

            sessions = scan_chrome_google_sessions(browser=browser, profile=prof_id)
            if not sessions and prof_id:
                sessions = scan_chrome_google_sessions(browser=browser, profile=None)
            if not sessions:
                return False, "", state

            for cand in sessions:
                ga.write_secret_file(ga.COOKIE_FILE, cand["cookie_str"] + "\n")
                prev_au = str(state.get("authuser") or "").strip() or None
                new_state = ga.perform_sync(
                    allow_unauth=False,
                    quiet=True,
                    authuser_override=prev_au,
                )
                if new_state.get("logged_in"):
                    with ga._state_flock():
                        disk = ga.load_state() or new_state
                        disk["cookie_source"] = {
                            "mode": "chrome",
                            "engine": cand.get("engine", "chromium"),
                            "browser": cand["browser"],
                            "profile_id": cand["profile_id"],
                            "refreshed_at": time.strftime("%Y-%m-%d %H:%M:%S"),
                        }
                        ga.save_state(disk)
                        new_state["cookie_source"] = disk["cookie_source"]
                    return True, cand["cookie_str"], new_state
        except Exception:  # noqa: BLE001
            return False, "", state
    return False, "", state


def refresh_or_bootstrap_session(
    state: dict[str, Any],
    *,
    allow_interactive_bootstrap: bool = False,
) -> tuple[bool, str, dict[str, Any]]:
    """统一会话自愈入口：已绑定本地浏览器时无感刷新；未绑定但在交互终端时尝试首次扫描绑定本机浏览器。"""
    if not is_supported_platform():
        return False, "", state
    src = state.get("cookie_source")
    if isinstance(src, dict) and src.get("mode") == "chrome":
        return try_auto_refresh_from_chrome(state)
    if allow_interactive_bootstrap and sys.stdin.isatty():
        try:
            prev_au = str(state.get("authuser") or "").strip() or None
            ok_b, new_ck, new_st = bootstrap_chrome_login(
                authuser=prev_au,
                quiet=True,
                auto_refresh=None,
            )
            if ok_b and new_ck:
                return True, new_ck, new_st
        except Exception:  # noqa: BLE001
            return False, "", state
    return False, "", state

