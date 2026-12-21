"""靜態網站建置器單元測試。"""

from __future__ import annotations

import json
from pathlib import Path

from ncut_tracker.db import (
    create_scrape_run,
    finish_scrape_run,
    init_db,
    save_scraped_courses,
)
from ncut_tracker.static_builder import build_static_site, checkpoint_sqlite


def test_build_static_site_and_checkpoint(tmp_path: Path) -> None:
    db_path = tmp_path / "static_test.db"
    init_db(db_path)

    r1 = create_scrape_run(db_path, schyy="115", smt="1", scope_type="dptcd", scope_value="3130")
    save_scraped_courses(
        db_path,
        run_id=r1,
        schyy="115",
        smt="1",
        captured_at="2026-09-01T10:00:00+08:00",
        courses=[
            {
                "code": "1310",
                "title_zh": "控制系統",
                "title_en": "Control System",
                "raw_title": "控制系統(四技日間部) Control System",
                "division_name": "四技日間部",
                "cap": 40,
                "lower_limit": 15,
                "registered": 40,
                "male": 32,
                "female": 8,
                "teacher": "林水春",
                "course_type": "選修",
                "schedule_raw": "一 05-07 (E617)",
            }
        ],
    )
    finish_scrape_run(
        db_path, r1, status="completed", total_pages=1, completed_pages=1, courses_count=1
    )

    checkpoint_sqlite(db_path)
    out_dir = tmp_path / "_site"
    info = build_static_site(db_path, out_dir)
    assert info["semesters_count"] == 1
    assert info["total_courses"] == 1

    assert (out_dir / ".nojekyll").exists()
    html = (out_dir / "index.html").read_text(encoding="utf-8")
    assert '<meta name="ncut-data-mode" content="static" />' in html
    assert "./static/app.js?v=" in html
    assert "./static/styles.css?v=" in html
    assert (out_dir / "static" / "app.js").exists()
    assert (out_dir / "static" / "styles.css").exists()

    sem_json = json.loads((out_dir / "data" / "semesters.json").read_text(encoding="utf-8"))
    assert sem_json["semesters"][0]["schyy"] == "115"
    assert "has_drop_data" in sem_json["semesters"][0]
    assert "observation_label" in sem_json["semesters"][0]

    insights_json = json.loads((out_dir / "data" / "insights.json").read_text(encoding="utf-8"))
    assert "effective_semesters" in insights_json
    assert "benchmarks" in insights_json
    assert len(insights_json["teachers"]) == 1
    assert "by_subject" not in insights_json["teachers"][0]

    bundle = json.loads((out_dir / "data" / "115-1" / "bundle.json").read_text(encoding="utf-8"))
    assert "composite_drop_prior" in bundle
    assert "observation" in bundle
    assert len(bundle["courses"]) == 1
    assert "composite_drop_rate" in bundle["courses"][0]
    assert "raw_composite_drop_rate" in bundle["courses"][0]
    assert "department" in bundle["courses"][0]
    assert "grades" in bundle["courses"][0]
    assert "sections" in bundle["courses"][0]
    assert "is_common" in bundle["courses"][0]
    assert len(bundle["histories"]["1310"]) == 1

    csv_bytes = (out_dir / "data" / "115-1" / "courses.csv").read_bytes()
    assert csv_bytes.startswith(b"\xef\xbb\xbf")
    csv_text = csv_bytes.decode("utf-8-sig")
    assert "控制系統" in csv_text
    assert "綜合退選率" in csv_text
