#!/usr/bin/env python3
"""Deterministic, privacy-clean zipapp builder for the vendored agx sources.

Reads every module from `vendor/agx-src/` (including the cross-platform `compat_os.py`)
and emits a single pure PEP 441 executable zip archive at `vendor/agx.pyz`.

Run with `python3 vendor/agx.pyz --help` (or `python3 vendor/agx.pyz <args>` on any OS).
No shell wrapper is produced: a .pyz runs identically on Linux, macOS and Windows.

All local file timestamps, UID/GID extra headers, and host path metadata are stripped
so builds are 100% reproducible and leak zero build-machine fingerprints.
"""

from __future__ import annotations

import hashlib
import io
import os
import tempfile
import zipfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
VENDOR_DIR = REPO_ROOT / "vendor"
SRC_DIR = VENDOR_DIR / "agx-src"

OUT_PYZ = VENDOR_DIR / "agx.pyz"

FIXED_ZIP_DT = (2026, 1, 1, 0, 0, 0)

# Order is fixed so the output archive is byte-for-byte deterministic.
MODULES = (
    "__main__.py",
    "agx_cli.py",
    "chrome_cookie.py",
    "compat_os.py",
    "interactive_support.py",
    "mcp_http.py",
    "mcp_relay_agent.py",
    "mcp_server.py",
    "model_bridge.py",
    "tui_app.py",
    "user_config.py",
    "vertex_gateway.py",
)


def _iter_source_modules() -> tuple[str, ...]:
    """Return MODULES after asserting that no source module exists outside MODULES."""
    present = sorted(p.name for p in SRC_DIR.glob("*.py"))
    missing = [name for name in MODULES if not (SRC_DIR / name).is_file()]
    if missing:
        raise FileNotFoundError(
            f"Missing required source module(s) in {SRC_DIR}: " + ", ".join(missing)
        )
    extra = [name for name in present if name not in MODULES]
    if extra:
        raise RuntimeError(
            f"Unlisted source module(s) in {SRC_DIR}: " + ", ".join(extra) + " (add them to MODULES)"
        )
    return MODULES


def build_deterministic_zip_bytes() -> bytes:
    """Build the zipapp payload: fixed timestamps, fixed modes, no extra fields."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, mode="w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for name in _iter_source_modules():
            src_file = SRC_DIR / name
            content = src_file.read_bytes().replace(b"\r\n", b"\n")
            zi = zipfile.ZipInfo(filename=name, date_time=FIXED_ZIP_DT)
            zi.compress_type = zipfile.ZIP_DEFLATED
            zi.create_system = 3  # Unix
            zi.external_attr = (0o100644 & 0xFFFF) << 16
            zi.extra = b""
            zi.comment = b""
            zf.writestr(zi, content)
    return buf.getvalue()


def write_zipapp(dest: Path, zip_bytes: bytes) -> bytes:
    """Write `zip_bytes` as an executable PEP 441 `python3` archive (atomically)."""
    payload = b"#!/usr/bin/env python3\n" + zip_bytes
    dest.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix="." + dest.name + ".", dir=str(dest.parent))
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(payload)
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(tmp_name, 0o755)
        os.replace(tmp_name, dest)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise
    return payload


def main() -> int:
    zip_bytes = build_deterministic_zip_bytes()
    payload = write_zipapp(OUT_PYZ, zip_bytes)
    sha256_hex = hashlib.sha256(payload).hexdigest()
    try:
        shown = OUT_PYZ.relative_to(REPO_ROOT)
    except ValueError:
        shown = OUT_PYZ
    print(
        f"Built zipapp: {shown} ({len(payload):,} bytes, "
        f"{len(MODULES)} modules, sha256={sha256_hex[:12]}...)"
    )
    print(f"Run: python3 {shown} --help")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
