"""SQLite WAL 資料庫結構與持久化操作層。"""

from __future__ import annotations

import json
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

from .config import get_db_path


def utc_now_iso() -> str:
    """回傳 UTC ISO-8601 時間字串（精確至秒）。"""
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def local_now_iso() -> str:
    """回傳本機時區 ISO-8601 時間字串（精確至秒）。"""
    return datetime.now().astimezone().replace(microsecond=0).isoformat()


SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS scrape_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    schyy TEXT NOT NULL,
    smt TEXT NOT NULL,
    scope_type TEXT NOT NULL,
    scope_value TEXT NOT NULL DEFAULT '',
    started_at TEXT NOT NULL,
    finished_at TEXT,
    status TEXT NOT NULL,
    total_pages INTEGER NOT NULL DEFAULT 0,
    completed_pages INTEGER NOT NULL DEFAULT 0,
    courses_count INTEGER NOT NULL DEFAULT 0,
    error_message TEXT
);

CREATE TABLE IF NOT EXISTS courses (
    schyy TEXT NOT NULL,
    smt TEXT NOT NULL,
    code TEXT NOT NULL,
    title_zh TEXT NOT NULL,
    title_en TEXT NOT NULL DEFAULT '',
    raw_title TEXT NOT NULL,
    credits REAL,
    hours INTEGER,
    cap INTEGER,
    lower_limit INTEGER,
    teacher TEXT NOT NULL DEFAULT '',
    course_type TEXT NOT NULL DEFAULT '',
    class_name TEXT NOT NULL DEFAULT '',
    schedule_raw TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    divis_code TEXT NOT NULL DEFAULT '',
    division_name TEXT NOT NULL DEFAULT '',
    dptcd TEXT NOT NULL DEFAULT '',
    dpt_name TEXT NOT NULL DEFAULT '',
    outline_url TEXT NOT NULL DEFAULT '',
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    PRIMARY KEY (schyy, smt, code)
);

CREATE TABLE IF NOT EXISTS course_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id INTEGER NOT NULL REFERENCES scrape_runs(id) ON DELETE CASCADE,
    schyy TEXT NOT NULL,
    smt TEXT NOT NULL,
    code TEXT NOT NULL,
    captured_at TEXT NOT NULL,
    registered INTEGER NOT NULL,
    male INTEGER,
    female INTEGER,
    cap INTEGER,
    lower_limit INTEGER,
    UNIQUE(run_id, schyy, smt, code)
);

CREATE INDEX IF NOT EXISTS idx_snapshots_course_time
    ON course_snapshots(schyy, smt, code, captured_at);

CREATE INDEX IF NOT EXISTS idx_snapshots_run
    ON course_snapshots(run_id);

CREATE INDEX IF NOT EXISTS idx_courses_sem_dpt
    ON courses(schyy, smt, divis_code, dptcd);

CREATE TABLE IF NOT EXISTS scheduler_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    enabled INTEGER NOT NULL DEFAULT 0,
    interval_minutes INTEGER NOT NULL DEFAULT 60,
    concurrency INTEGER NOT NULL DEFAULT 4,
    targets_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS site_metadata (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    payload_json TEXT NOT NULL,
    fetched_at TEXT NOT NULL
);
"""

DEFAULT_TARGETS = [
    {"schyy": "auto", "smt": "auto", "scope_type": "all", "scope_value": ""}
]


@contextmanager
def get_connection(db_path: str | Path | None = None) -> Iterator[sqlite3.Connection]:
    """開啟啟用 WAL 與外鍵的 SQLite 連線。"""
    path = get_db_path(db_path)
    conn = sqlite3.connect(str(path), timeout=30.0, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        conn.execute("PRAGMA foreign_keys=ON;")
        conn.execute("PRAGMA busy_timeout=10000;")
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_db(db_path: str | Path | None = None) -> Path:
    """初始化所有資料表與預設排程設定。"""
    path = get_db_path(db_path)
    with get_connection(path) as conn:
        conn.executescript(SCHEMA_SQL)
        existing = conn.execute("SELECT id FROM scheduler_config WHERE id = 1").fetchone()
        if existing is None:
            conn.execute(
                """
                INSERT INTO scheduler_config (id, enabled, interval_minutes, concurrency, targets_json, updated_at)
                VALUES (1, 0, 60, 4, ?, ?)
                """,
                (json.dumps(DEFAULT_TARGETS, ensure_ascii=False), local_now_iso()),
            )
    return path


def create_scrape_run(
    db_path: str | Path | None,
    *,
    schyy: str,
    smt: str,
    scope_type: str,
    scope_value: str = "",
    started_at: str | None = None,
) -> int:
    """建立一筆執行中的抓取任務紀錄並回傳 run_id。"""
    now = started_at or local_now_iso()
    with get_connection(db_path) as conn:
        cur = conn.execute(
            """
            INSERT INTO scrape_runs
                (schyy, smt, scope_type, scope_value, started_at, status)
            VALUES (?, ?, ?, ?, ?, 'running')
            """,
            (schyy, smt, scope_type, scope_value, now),
        )
        return int(cur.lastrowid)


def update_scrape_run_progress(
    db_path: str | Path | None,
    run_id: int,
    *,
    total_pages: int | None = None,
    completed_pages: int | None = None,
    courses_count: int | None = None,
) -> None:
    """更新抓取進度欄位。"""
    fields: list[str] = []
    values: list[Any] = []
    if total_pages is not None:
        fields.append("total_pages = ?")
        values.append(total_pages)
    if completed_pages is not None:
        fields.append("completed_pages = ?")
        values.append(completed_pages)
    if courses_count is not None:
        fields.append("courses_count = ?")
        values.append(courses_count)
    if not fields:
        return
    values.append(run_id)
    with get_connection(db_path) as conn:
        conn.execute(
            f"UPDATE scrape_runs SET {', '.join(fields)} WHERE id = ?",
            values,
        )


def finish_scrape_run(
    db_path: str | Path | None,
    run_id: int,
    *,
    status: str,
    total_pages: int,
    completed_pages: int,
    courses_count: int,
    error_message: str | None = None,
    finished_at: str | None = None,
) -> None:
    """標記抓取任務結束（completed / failed / cancelled）。"""
    now = finished_at or local_now_iso()
    with get_connection(db_path) as conn:
        conn.execute(
            """
            UPDATE scrape_runs
            SET finished_at = ?, status = ?, total_pages = ?,
                completed_pages = ?, courses_count = ?, error_message = ?
            WHERE id = ?
            """,
            (
                now,
                status,
                total_pages,
                completed_pages,
                courses_count,
                error_message,
                run_id,
            ),
        )


def save_scraped_courses(
    db_path: str | Path | None,
    *,
    run_id: int,
    schyy: str,
    smt: str,
    courses: list[dict[str, Any]],
    captured_at: str | None = None,
) -> int:
    """批次寫入課程主檔並建立對應的快照列，回傳寫入筆數。"""
    if not courses:
        return 0
    now = captured_at or local_now_iso()
    with get_connection(db_path) as conn:
        for c in courses:
            conn.execute(
                """
                INSERT INTO courses (
                    schyy, smt, code, title_zh, title_en, raw_title,
                    credits, hours, cap, lower_limit, teacher, course_type,
                    class_name, schedule_raw, note, divis_code, division_name,
                    dptcd, dpt_name, outline_url, first_seen_at, last_seen_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(schyy, smt, code) DO UPDATE SET
                    title_zh = excluded.title_zh,
                    title_en = excluded.title_en,
                    raw_title = excluded.raw_title,
                    credits = excluded.credits,
                    hours = excluded.hours,
                    cap = excluded.cap,
                    lower_limit = excluded.lower_limit,
                    teacher = excluded.teacher,
                    course_type = excluded.course_type,
                    class_name = excluded.class_name,
                    schedule_raw = excluded.schedule_raw,
                    note = excluded.note,
                    divis_code = CASE
                        WHEN excluded.divis_code != '' THEN excluded.divis_code
                        ELSE courses.divis_code
                    END,
                    division_name = CASE
                        WHEN excluded.division_name != '' THEN excluded.division_name
                        ELSE courses.division_name
                    END,
                    dptcd = CASE
                        WHEN excluded.dptcd != '' THEN excluded.dptcd
                        ELSE courses.dptcd
                    END,
                    dpt_name = CASE
                        WHEN excluded.dpt_name != '' THEN excluded.dpt_name
                        ELSE courses.dpt_name
                    END,
                    outline_url = excluded.outline_url,
                    last_seen_at = excluded.last_seen_at
                """,
                (
                    schyy,
                    smt,
                    c["code"],
                    c.get("title_zh", ""),
                    c.get("title_en", ""),
                    c.get("raw_title", ""),
                    c.get("credits"),
                    c.get("hours"),
                    c.get("cap"),
                    c.get("lower_limit"),
                    c.get("teacher", ""),
                    c.get("course_type", ""),
                    c.get("class_name", ""),
                    c.get("schedule_raw", ""),
                    c.get("note", ""),
                    c.get("divis_code", ""),
                    c.get("division_name", ""),
                    c.get("dptcd", ""),
                    c.get("dpt_name", ""),
                    c.get("outline_url", ""),
                    now,
                    now,
                ),
            )
            conn.execute(
                """
                INSERT INTO course_snapshots (
                    run_id, schyy, smt, code, captured_at,
                    registered, male, female, cap, lower_limit
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(run_id, schyy, smt, code) DO UPDATE SET
                    captured_at = excluded.captured_at,
                    registered = excluded.registered,
                    male = excluded.male,
                    female = excluded.female,
                    cap = excluded.cap,
                    lower_limit = excluded.lower_limit
                """,
                (
                    run_id,
                    schyy,
                    smt,
                    c["code"],
                    now,
                    int(c.get("registered", 0)),
                    c.get("male"),
                    c.get("female"),
                    c.get("cap"),
                    c.get("lower_limit"),
                ),
            )
    return len(courses)


def get_scrape_runs(
    db_path: str | Path | None = None,
    *,
    schyy: str | None = None,
    smt: str | None = None,
    limit: int = 50,
) -> list[dict[str, Any]]:
    """查詢最近的抓取任務紀錄。"""
    sql = "SELECT * FROM scrape_runs"
    clauses: list[str] = []
    params: list[Any] = []
    if schyy is not None:
        clauses.append("schyy = ?")
        params.append(schyy)
    if smt is not None:
        clauses.append("smt = ?")
        params.append(smt)
    if clauses:
        sql += " WHERE " + " AND ".join(clauses)
    sql += " ORDER BY id DESC LIMIT ?"
    params.append(limit)
    with get_connection(db_path) as conn:
        rows = conn.execute(sql, params).fetchall()
    return [dict(r) for r in rows]


def get_scheduler_config(db_path: str | Path | None = None) -> dict[str, Any]:
    """讀取排程器設定。"""
    with get_connection(db_path) as conn:
        row = conn.execute("SELECT * FROM scheduler_config WHERE id = 1").fetchone()
    if row is None:
        return {
            "enabled": False,
            "interval_minutes": 60,
            "concurrency": 4,
            "targets": list(DEFAULT_TARGETS),
            "updated_at": local_now_iso(),
        }
    return {
        "enabled": bool(row["enabled"]),
        "interval_minutes": int(row["interval_minutes"]),
        "concurrency": int(row["concurrency"]),
        "targets": json.loads(row["targets_json"]),
        "updated_at": row["updated_at"],
    }


def save_scheduler_config(
    db_path: str | Path | None,
    *,
    enabled: bool,
    interval_minutes: int,
    concurrency: int,
    targets: list[dict[str, Any]],
) -> dict[str, Any]:
    """更新並儲存排程器設定。"""
    now = local_now_iso()
    interval_clamped = max(5, min(1440, int(interval_minutes)))
    conc_clamped = max(1, min(8, int(concurrency)))
    with get_connection(db_path) as conn:
        conn.execute(
            """
            INSERT INTO scheduler_config (id, enabled, interval_minutes, concurrency, targets_json, updated_at)
            VALUES (1, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                enabled = excluded.enabled,
                interval_minutes = excluded.interval_minutes,
                concurrency = excluded.concurrency,
                targets_json = excluded.targets_json,
                updated_at = excluded.updated_at
            """,
            (
                1 if enabled else 0,
                interval_clamped,
                conc_clamped,
                json.dumps(targets, ensure_ascii=False),
                now,
            ),
        )
    return get_scheduler_config(db_path)


def get_site_metadata(db_path: str | Path | None = None) -> dict[str, Any] | None:
    """取得快取的 NCUT 網站下拉選項與系所清單。"""
    with get_connection(db_path) as conn:
        row = conn.execute(
            "SELECT payload_json, fetched_at FROM site_metadata WHERE id = 1"
        ).fetchone()
    if row is None:
        return None
    data = json.loads(row["payload_json"])
    data["fetched_at"] = row["fetched_at"]
    return data


def save_site_metadata(
    db_path: str | Path | None, payload: dict[str, Any]
) -> dict[str, Any]:
    """快取 NCUT 網站下拉選項與系所清單。"""
    now = local_now_iso()
    clean_payload = {k: v for k, v in payload.items() if k != "fetched_at"}
    with get_connection(db_path) as conn:
        conn.execute(
            """
            INSERT INTO site_metadata (id, payload_json, fetched_at)
            VALUES (1, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                payload_json = excluded.payload_json,
                fetched_at = excluded.fetched_at
            """,
            (json.dumps(clean_payload, ensure_ascii=False), now),
        )
    return {**clean_payload, "fetched_at": now}


def get_available_semesters(db_path: str | Path | None = None) -> list[dict[str, Any]]:
    """列出資料庫內已有課程或快照紀錄的學年度與學期。"""
    with get_connection(db_path) as conn:
        rows = conn.execute(
            """
            SELECT
                c.schyy,
                c.smt,
                COUNT(DISTINCT c.code) AS course_count,
                COUNT(DISTINCT s.run_id) AS run_count,
                MAX(s.captured_at) AS latest_captured_at
            FROM courses c
            LEFT JOIN course_snapshots s
                ON s.schyy = c.schyy AND s.smt = c.smt AND s.code = c.code
            GROUP BY c.schyy, c.smt
            ORDER BY CAST(c.schyy AS INTEGER) DESC, CAST(c.smt AS INTEGER) DESC
            """
        ).fetchall()
    return [dict(r) for r in rows]


def load_semester_courses_and_snapshots(
    db_path: str | Path | None,
    *,
    schyy: str,
    smt: str,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    """載入指定學期的課程主檔、已完成任務的快照紀錄與任務列表。"""
    with get_connection(db_path) as conn:
        course_rows = conn.execute(
            "SELECT * FROM courses WHERE schyy = ? AND smt = ?",
            (schyy, smt),
        ).fetchall()
        run_rows = conn.execute(
            """
            SELECT * FROM scrape_runs
            WHERE schyy = ? AND smt = ? AND status = 'completed'
            ORDER BY id ASC
            """,
            (schyy, smt),
        ).fetchall()
        snap_rows = conn.execute(
            """
            SELECT cs.*, sr.scope_type, sr.scope_value
            FROM course_snapshots cs
            JOIN scrape_runs sr ON sr.id = cs.run_id
            WHERE cs.schyy = ? AND cs.smt = ? AND sr.status = 'completed'
            ORDER BY cs.captured_at ASC, cs.id ASC
            """,
            (schyy, smt),
        ).fetchall()
    return (
        [dict(r) for r in course_rows],
        [dict(r) for r in snap_rows],
        [dict(r) for r in run_rows],
    )
