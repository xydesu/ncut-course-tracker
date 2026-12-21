"""靜態網站建置器：為 GitHub Pages 產生零後端可互動分析資源包。"""

from __future__ import annotations

import hashlib
import json
import shutil
import sqlite3
from collections import defaultdict
from pathlib import Path
from typing import Any

from .analytics import (
    build_semester_metrics,
    compute_semester_composite_prior,
    export_courses_csv,
    export_courses_json,
    get_cross_semester_insights,
)
from .config import STATIC_DIR, get_db_path
from .db import get_available_semesters, init_db


def checkpoint_sqlite(db_path: str | Path | None = None) -> Path:
    """執行 SQLite WAL checkpoint(TRUNCATE)，確保單檔可安全提交或複製。"""
    resolved = get_db_path(db_path)
    conn = sqlite3.connect(str(resolved), timeout=30.0)
    try:
        conn.execute("PRAGMA busy_timeout=10000;")
        conn.execute("PRAGMA wal_checkpoint(TRUNCATE);")
        conn.commit()
    finally:
        conn.close()
    return resolved


def build_static_site(
    db_path: str | Path | None = None,
    out_dir: str | Path = "_site",
) -> dict[str, Any]:
    """輸出可部署至 GitHub Pages 的純靜態網站目錄。"""
    resolved_db = init_db(db_path)
    out_path = Path(out_dir)
    if out_path.exists():
        shutil.rmtree(out_path)
    out_path.mkdir(parents=True, exist_ok=True)
    (out_path / ".nojekyll").write_text("", encoding="utf-8")

    # 複製靜態資源並注入 static 資料模式標記與內容雜湊版本號防止瀏覽器快取
    static_out = out_path / "static"
    static_out.mkdir(parents=True, exist_ok=True)
    asset_hashes: dict[str, str] = {}
    for asset in ("styles.css", "app.js"):
        src_asset = STATIC_DIR / asset
        if src_asset.exists():
            shutil.copy2(src_asset, static_out / asset)
            asset_hashes[asset] = hashlib.sha256(src_asset.read_bytes()).hexdigest()[:8]

    index_html = (STATIC_DIR / "index.html").read_text(encoding="utf-8")
    if "styles.css" in asset_hashes:
        index_html = index_html.replace(
            "./static/styles.css",
            f"./static/styles.css?v={asset_hashes['styles.css']}",
            1,
        )
    if "app.js" in asset_hashes:
        index_html = index_html.replace(
            "./static/app.js",
            f"./static/app.js?v={asset_hashes['app.js']}",
            1,
        )
    meta_tag = '  <meta name="ncut-data-mode" content="static" />\n</head>'
    if "</head>" in index_html:
        index_html = index_html.replace("</head>", meta_tag, 1)
    (out_path / "index.html").write_text(index_html, encoding="utf-8")

    # 輸出各學期資料集
    data_dir = out_path / "data"
    data_dir.mkdir(parents=True, exist_ok=True)

    insights = get_cross_semester_insights(resolved_db)
    semesters = insights["semesters"]
    (data_dir / "semesters.json").write_text(
        json.dumps({"semesters": semesters}, ensure_ascii=False),
        encoding="utf-8",
    )

    compact_teachers = [
        {k: v for k, v in t.items() if k not in ("by_subject", "per_semester")}
        for t in insights["teacher_profiles"]
    ]
    insights_payload = {
        "semesters": insights["semesters"],
        "effective_semesters": insights["effective_semesters"],
        "global_prior": insights["global_prior"],
        "benchmarks": insights["benchmarks"],
        "teachers": compact_teachers,
    }
    (data_dir / "insights.json").write_text(
        json.dumps(insights_payload, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
    )

    total_courses = 0
    for sem in semesters:
        schyy = str(sem["schyy"])
        smt = str(sem["smt"])
        label = f"{schyy}-{smt}"
        sem_dir = data_dir / label
        sem_dir.mkdir(parents=True, exist_ok=True)

        metrics, runs, snaps_by_code = build_semester_metrics(
            resolved_db, schyy=schyy, smt=smt
        )
        total_courses += len(metrics)

        histories: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for code, snap_list in snaps_by_code.items():
            ordered = sorted(
                snap_list, key=lambda s: (s["captured_at"], s.get("id", 0))
            )
            histories[code] = [
                {
                    "run_id": int(s["run_id"]),
                    "captured_at": s["captured_at"],
                    "registered": int(s["registered"]),
                    "male": s.get("male"),
                    "female": s.get("female"),
                    "cap": s.get("cap"),
                    "lower_limit": s.get("lower_limit"),
                    "fill_rate": round(s["registered"] / s["cap"], 4)
                    if s.get("cap") and s["cap"] > 0
                    else None,
                }
                for s in ordered
            ]

        runs_summary = [
            {
                "id": int(r["id"]),
                "captured_at": r.get("finished_at") or r["started_at"],
                "scope_type": r["scope_type"],
                "scope_value": r["scope_value"],
            }
            for r in runs
        ]

        bundle = {
            "schyy": schyy,
            "smt": smt,
            "observation": insights["observations"].get(label),
            "composite_drop_prior": compute_semester_composite_prior(metrics),
            "runs": runs_summary,
            "courses": metrics,
            "histories": dict(histories),
        }
        (sem_dir / "bundle.json").write_text(
            json.dumps(bundle, ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )

        csv_bytes = export_courses_csv(resolved_db, schyy=schyy, smt=smt)
        (sem_dir / "courses.csv").write_bytes(csv_bytes)

        json_payload = export_courses_json(resolved_db, schyy=schyy, smt=smt)
        (sem_dir / "courses.json").write_text(
            json.dumps(json_payload, ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )

    return {
        "out_dir": str(out_path),
        "semesters_count": len(semesters),
        "total_courses": total_courses,
    }
