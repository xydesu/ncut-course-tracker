"""FastAPI 端點與排程設定整合測試。"""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from ncut_tracker.app import create_app
from ncut_tracker.db import create_scrape_run, finish_scrape_run, init_db, save_scraped_courses


def test_api_endpoints_and_scheduler_config(tmp_path: Path) -> None:
    db_path = tmp_path / "api_test.db"
    init_db(db_path)

    run_id = create_scrape_run(db_path, schyy="115", smt="1", scope_type="dptcd", scope_value="3130")
    save_scraped_courses(
        db_path,
        run_id=run_id,
        schyy="115",
        smt="1",
        captured_at="2026-09-10T12:00:00+08:00",
        courses=[
            {
                "code": "1309",
                "title_zh": "雲端科技應用",
                "title_en": "Applied Cloud Computing",
                "raw_title": "雲端科技應用(四技日間部) Applied Cloud Computing",
                "division_name": "四技日間部",
                "dptcd": "3130",
                "dpt_name": "電子工程系",
                "credits": 3.0,
                "hours": 3,
                "cap": 34,
                "lower_limit": 15,
                "registered": 32,
                "male": 30,
                "female": 2,
                "teacher": "朱漢興",
                "course_type": "選修",
                "class_name": "四子三四選",
                "schedule_raw": "一 02-04 (E613)",
            }
        ],
    )
    finish_scrape_run(
        db_path, run_id, status="completed", total_pages=1, completed_pages=1, courses_count=1
    )

    app = create_app(db_path)
    with TestClient(app) as client:
        r_index = client.get("/")
        assert r_index.status_code == 200
        assert "勤益選課數據觀測站" in r_index.text
        assert "site-footer" in r_index.text
        for cid in (
            '<select id="ovDivisionFilter"',
            '<select id="ovDeptFilter"',
            '<select id="ovGradeFilter"',
            '<select id="ovSectionFilter"',
            '<select id="courseDivisionFilter"',
            '<select id="courseDeptFilter"',
            '<select id="courseGradeFilter"',
            '<select id="courseSectionFilter"',
            '<select id="dropDivisionFilter"',
            '<select id="dropDeptFilter"',
            '<select id="dropGradeFilter"',
            '<select id="dropSectionFilter"',
            '<select id="hmDivisionFilter"',
            '<select id="hmDeptFilter"',
            '<select id="hmGradeFilter"',
            '<select id="hmSectionFilter"',
            'id="ovIncludeCommon"',
            'id="courseIncludeCommon"',
            'id="dropIncludeCommon"',
            'id="hmIncludeCommon"',
        ):
            assert cid in r_index.text
        for old_id in ("ovClassFilter", "courseClassFilter", "dropClassFilter", "hmClassFilter", "<datalist"):
            assert old_id not in r_index.text
        for removed in ("tab-jobs", "btnHeaderScrape", "manualScrapeForm", "schedulerConfigForm"):
            assert removed not in r_index.text

        r_js = client.get("/static/app.js")
        assert r_js.status_code == 200
        for token in ("classFilter", "syncAllCascadeGroups", "ncut_class_filter_v1"):
            assert token in r_js.text
        for old_state in ("state.dropDivision", "state.dropDepartment", "state.dropGrade", "state.dropSection"):
            assert old_state not in r_js.text

        r_health = client.get("/api/health")
        assert r_health.status_code == 200
        assert r_health.json()["status"] == "ok"

        r_sem = client.get("/api/semesters")
        assert r_sem.status_code == 200
        assert r_sem.json()["semesters"][0]["course_count"] == 1

        r_ov = client.get(
            "/api/analytics/overview",
            params={
                "schyy": "115",
                "smt": "1",
                "division": "四技日間部",
                "department": "電子工程系",
                "grade": "三年級",
                "section": "乙班",
                "include_common": "true",
            },
        )
        assert r_ov.status_code == 200
        assert r_ov.json()["kpis"]["total_registered"] == 32
        assert "電子工程系" in r_ov.json()["filter_options"]["hierarchy"]["四技日間部"]

        r_list = client.get(
            "/api/analytics/courses",
            params={
                "schyy": "115",
                "smt": "1",
                "q": "雲端",
                "division": "四技日間部",
                "department": "電子工程系",
                "grade": "四年級",
                "section": "甲班",
            },
        )
        assert r_list.status_code == 200
        assert r_list.json()["total"] == 1
        assert (
            client.get("/api/analytics/courses?schyy=115&smt=1&department=資訊工程系").json()["total"]
            == 0
        )

        r_hist = client.get("/api/analytics/courses/115/1/1309/history")
        assert r_hist.status_code == 200
        assert len(r_hist.json()["history"]) == 1

        r_rank = client.get("/api/analytics/rankings?schyy=115&smt=1")
        assert r_rank.status_code == 200
        assert len(r_rank.json()["most_popular"]) == 1

        r_drop = client.get(
            "/api/analytics/drops",
            params={
                "schyy": "115",
                "smt": "1",
                "division": "四技日間部",
                "department": "電子工程系",
                "grade": "三年級",
                "section": "不分班",
                "subject": "雲端科技應用",
                "teacher": "朱漢興",
            },
        )
        assert r_drop.status_code == 200
        drop_data = r_drop.json()
        assert drop_data["summary"]["course_count"] == 1
        assert drop_data["options"]["subjects"] == ["雲端科技應用"]
        assert drop_data["options"]["teachers"] == ["朱漢興"]

        r_cmp = client.get(
            "/api/analytics/compare",
            params={"base_schyy": "115", "base_smt": "1", "subject": "雲端科技應用"},
        )
        assert r_cmp.status_code == 200
        cmp_data = r_cmp.json()
        assert cmp_data["base"]["total_registered"] == 32
        assert cmp_data["multi_avg"] is None

        r_hm = client.get(
            "/api/analytics/heatmap",
            params={
                "schyy": "115",
                "smt": "1",
                "division": "四技日間部",
                "department": "電子工程系",
                "grade": "三年級",
                "section": "不分班",
            },
        )
        assert r_hm.status_code == 200
        assert len(r_hm.json()["cells"]) == 98

        r_csv = client.get("/api/export/csv?schyy=115&smt=1")
        assert r_csv.status_code == 200
        assert "雲端科技應用" in r_csv.content.decode("utf-8-sig")

        r_json = client.get("/api/export/json?schyy=115&smt=1")
        assert r_json.status_code == 200
        assert r_json.json()["total_exported"] == 1

        # 更新背景排程設定
        r_cfg = client.put(
            "/api/scheduler/config",
            json={
                "enabled": True,
                "interval_minutes": 30,
                "concurrency": 2,
                "targets": [{"schyy": "115", "smt": "1", "scope_type": "dptcd", "scope_value": "3130"}],
            },
        )
        assert r_cfg.status_code == 200
        cfg = r_cfg.json()["scheduler_config"]
        assert cfg["enabled"] is True
        assert cfg["interval_minutes"] == 30
        assert cfg["targets"][0]["scope_value"] == "3130"


def test_admin_token_protection_when_configured(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("NCUT_ADMIN_TOKEN", "secret-token-123")
    db_path = tmp_path / "auth_test.db"
    init_db(db_path)
    app = create_app(db_path)
    with TestClient(app) as client:
        assert client.get("/api/semesters").status_code == 200
        assert client.get("/api/jobs/status").status_code == 403
        assert (
            client.get("/api/jobs/status", headers={"X-Admin-Token": "wrong"}).status_code
            == 403
        )
        assert (
            client.get("/api/jobs/status", headers={"X-Admin-Token": "secret-token-123"}).status_code
            == 200
        )
