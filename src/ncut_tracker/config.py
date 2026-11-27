"""系統路徑、URL 常數與 SSL 設定。"""

from __future__ import annotations

import os
import ssl
from pathlib import Path

PACKAGE_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = PACKAGE_DIR.parent.parent
DEFAULT_DB_PATH = PROJECT_ROOT / "data" / "ncut_courses.db"
STATIC_DIR = PACKAGE_DIR / "static"

NCUT_BASE_URL = "https://nmsd.ncut.edu.tw"
HISTORY_COURSE_URL = f"{NCUT_BASE_URL}/wbcmss/Query/HistoryCourseView"

DEFAULT_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)


def get_db_path(db_path: str | Path | None = None) -> Path:
    """解析 SQLite 資料庫檔案路徑並確保上層目錄存在。"""
    if db_path is not None:
        resolved = Path(db_path)
    elif env_path := os.environ.get("NCUT_TRACKER_DB"):
        resolved = Path(env_path)
    else:
        resolved = DEFAULT_DB_PATH
    resolved.parent.mkdir(parents=True, exist_ok=True)
    return resolved


def create_ssl_context() -> ssl.SSLContext:
    """建立相容於 nmsd.ncut.edu.tw 憑證的 SSLContext。

    Python 3.13 預設啟用 VERIFY_X509_STRICT，會因該站憑證缺少 Subject Key Identifier
    而驗證失敗。僅關閉 STRICT 旗標，仍保留完整憑證鏈與主機名驗證。
    """
    ctx = ssl.create_default_context()
    if hasattr(ssl, "VERIFY_X509_STRICT"):
        ctx.verify_flags &= ~ssl.VERIFY_X509_STRICT
    return ctx
