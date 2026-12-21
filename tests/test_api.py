"""FastAPI 端點與排程設定整合測試。"""

from __future__ import annotations

import asyncio
from pathlib import Path

from fastapi.testclient import TestClient

from ncut_tracker import cli as cli_mod
from ncut_tracker import scheduler as sched_mod
from ncut_tracker.app import create_app
from ncut_tracker.db import (
    create_scrape_run,
    finish_scrape_run,
    get_available_semesters,
    get_scrape_runs,
    init_db,
    save_scraped_courses,
)
from ncut_tracker.scraper import ScrapeResult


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
            '<select id="teacherDivisionFilter"',
            '<select id="teacherDeptFilter"',
            '<select id="teacherGradeFilter"',
            '<select id="teacherSectionFilter"',
            '<select id="hmDivisionFilter"',
            '<select id="hmDeptFilter"',
            '<select id="hmGradeFilter"',
            '<select id="hmSectionFilter"',
            'id="ovIncludeCommon"',
            'id="courseIncludeCommon"',
            'id="teacherIncludeCommon"',
            'id="hmIncludeCommon"',
            'id="tab-courses"',
            'id="tab-teachers"',
            'id="tab-heatmap"',
            'id="tab-overview"',
            'id="compareDock"',
            'id="compareModal"',
            'id="teacherProfileCard"',
        ):
            assert cid in r_index.text
        assert 'value="teacher_composite_drop_rate:desc"' in r_index.text
        assert 'value="composite_drop_rate:desc"' in r_index.text
        for old_id in ("ovClassFilter", "courseClassFilter", "dropClassFilter", "hmClassFilter", "<datalist", "tab-rankings", "tab-historical"):
            assert old_id not in r_index.text
        for removed in ("tab-jobs", "btnHeaderScrape", "manualScrapeForm", "schedulerConfigForm"):
            assert removed not in r_index.text

        r_js = client.get("/static/app.js")
        assert r_js.status_code == 200
        for token in ("classFilter", "syncAllCascadeGroups", "ncut_class_filter_v1", "ncut_compare_list_v1", 'currentSchyy: ""', "openTeacherProfile"):
            assert token in r_js.text

        r_ins = client.get("/api/analytics/insights")
        assert r_ins.status_code == 200
        assert "effective_semesters" in r_ins.json()

        r_tch = client.get("/api/analytics/teachers", params={"q": "朱漢興", "only_with_drop_data": "0"})
        assert r_tch.status_code == 200
        assert r_tch.json()["total"] == 1

        r_tch_cls = client.get(
            "/api/analytics/teachers",
            params={
                "schyy": "115",
                "smt": "1",
                "division": "四技日間部",
                "department": "電子工程系",
                "grade": "三年級",
                "only_with_drop_data": "0",
            },
        )
        assert r_tch_cls.status_code == 200
        assert r_tch_cls.json()["total"] == 1

        r_tch_empty = client.get(
            "/api/analytics/teachers",
            params={
                "schyy": "115",
                "smt": "1",
                "division": "四技日間部",
                "department": "不存在系所",
                "only_with_drop_data": "0",
            },
        )
        assert r_tch_empty.status_code == 200
        assert r_tch_empty.json()["total"] == 0

        r_tp = client.get("/api/analytics/teachers/朱漢興")
        assert r_tp.status_code == 200
        assert r_tp.json()["teacher"] == "朱漢興"
        assert len(r_tp.json()["courses"]) == 1

        r_dec = client.get("/api/analytics/courses/115/1/1309/decision")
        assert r_dec.status_code == 200
        dec = r_dec.json()
        assert dec["course"]["code"] == "1309"
        assert "historical_subject" in dec
        assert "same_term_other_teachers" in dec
        assert len(dec["teachers"]) == 1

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
        assert "composite_drop_rate" in r_ov.json()["kpis"]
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
        assert "highest_composite_drop_rate" in r_rank.json()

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
        assert "composite_drop_rate" in drop_data["summary"]
        assert drop_data["options"]["subjects"] == ["雲端科技應用"]
        assert drop_data["options"]["teachers"] == ["朱漢興"]

        r_cmp = client.get(
            "/api/analytics/compare",
            params={"base_schyy": "115", "base_smt": "1", "subject": "雲端科技應用"},
        )
        assert r_cmp.status_code == 200
        cmp_data = r_cmp.json()
        assert cmp_data["base"]["total_registered"] == 32
        assert "composite_drop_rate" in cmp_data["base"]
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
        csv_text = r_csv.content.decode("utf-8-sig")
        assert "雲端科技應用" in csv_text
        assert "綜合退選率" in csv_text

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


def test_available_semesters_ordering(tmp_path: Path) -> None:
    db_path = tmp_path / "order_test.db"
    init_db(db_path)

    for y, s, code in [("114", "2", "A1"), ("115", "1", "B1"), ("115", "2", "C1"), ("116", "1", "D1")]:
        rid = create_scrape_run(db_path, schyy=y, smt=s, scope_type="all")
        save_scraped_courses(
            db_path,
            run_id=rid,
            schyy=y,
            smt=s,
            captured_at="2026-09-01T10:00:00+08:00",
            courses=[{"code": code, "title_zh": "測試課程", "raw_title": "測試課程", "registered": 10}],
        )
        finish_scrape_run(db_path, rid, status="completed", total_pages=1, completed_pages=1, courses_count=1)

    sems = get_available_semesters(db_path)
    assert [(x["schyy"], x["smt"]) for x in sems] == [
        ("116", "1"),
        ("115", "2"),
        ("115", "1"),
        ("114", "2"),
    ]


def test_scheduler_and_cli_auto_semester_resolution(tmp_path: Path, monkeypatch) -> None:
    db_path = tmp_path / "auto_test.db"
    init_db(db_path)

    fake_meta = {
        "schyy": [{"value": "115", "label": "115"}, {"value": "116", "label": "116"}],
        "smt": [{"value": "1", "label": "上學期"}, {"value": "2", "label": "下學期"}],
        "divis": [],
        "coursetype": [],
        "dptcd_sets": {},
        "default_schyy": "116",
        "default_smt": "1",
    }

    async def fake_fetch_metadata():
        return fake_meta

    async def fake_resolve_target_semester(*, schyy="auto", smt="auto", metadata=None, probe_fn=None):
        return "116", "1", fake_meta

    async def fake_scrape_semester(*, schyy, smt, **kwargs):
        assert schyy == "116"
        assert smt == "1"
        return ScrapeResult(
            courses=[{"code": "9001", "title_zh": "新學期課程", "raw_title": "新學期課程", "registered": 25}],
            total_pages=1,
            completed_pages=1,
            cancelled=False,
        )

    monkeypatch.setattr(sched_mod, "fetch_metadata", fake_fetch_metadata)
    monkeypatch.setattr(sched_mod, "resolve_target_semester", fake_resolve_target_semester)
    monkeypatch.setattr(sched_mod, "scrape_semester", fake_scrape_semester)

    scheduler = sched_mod.TrackerScheduler(db_path)
    asyncio.run(
        scheduler._execute_batch(
            [{"schyy": "auto", "smt": "auto", "scope_type": "all", "scope_value": ""}],
            concurrency=2,
        )
    )

    runs = get_scrape_runs(db_path)
    assert len(runs) == 1
    assert runs[0]["schyy"] == "116"
    assert runs[0]["smt"] == "1"
    assert runs[0]["status"] == "completed"
    assert get_available_semesters(db_path)[0]["schyy"] == "116"

    # 測試 CLI parser 預設 auto 與 _run_cli_scrape 自動解析寫入實際學期
    parsed = cli_mod.build_parser().parse_args(["scrape"])
    assert parsed.schyy == "auto"
    assert parsed.smt == "auto"

    cli_db = tmp_path / "cli_auto.db"
    monkeypatch.setattr(cli_mod, "resolve_target_semester", fake_resolve_target_semester)
    monkeypatch.setattr(cli_mod, "scrape_semester", fake_scrape_semester)
    args = cli_mod.build_parser().parse_args(["scrape", "--db", str(cli_db)])
    rc = asyncio.run(cli_mod._run_cli_scrape(args))
    assert rc == 0
    cli_runs = get_scrape_runs(cli_db)
    assert len(cli_runs) == 1
    assert (cli_runs[0]["schyy"], cli_runs[0]["smt"]) == ("116", "1")


def test_dark_mode_assets_and_static_build(tmp_path: Path) -> None:
    from ncut_tracker.static_builder import build_static_site

    db_path = tmp_path / "dark_mode_test.db"
    init_db(db_path)
    app = create_app(db_path)

    with TestClient(app) as client:
        r_index = client.get("/")
        assert r_index.status_code == 200
        assert '<meta name="color-scheme" content="light dark" />' in r_index.text
        assert 'id="themeSwitcher"' in r_index.text
        for val in ('data-theme-value="light"', 'data-theme-value="dark"', 'data-theme-value="system"'):
            assert val in r_index.text
        assert "ncut_theme_v1" in r_index.text
        assert "dataset.theme" in r_index.text

        r_css = client.get("/static/styles.css")
        assert r_css.status_code == 200
        for token in (':root[data-theme="dark"]', "#121212", "#1c1c1e", ".theme-switcher"):
            assert token in r_css.text

        r_js = client.get("/static/app.js")
        assert r_js.status_code == 200
        for token in ("THEME_STORAGE_KEY", "ncut_theme_v1", "applyTheme", "getThemePalette", "prefers-color-scheme"):
            assert token in r_js.text

    out_dir = tmp_path / "_site"
    build_static_site(db_path, out_dir)
    static_html = (out_dir / "index.html").read_text(encoding="utf-8")
    assert '<meta name="ncut-data-mode" content="static" />' in static_html
    assert "ncut_theme_v1" in static_html
    assert 'id="themeSwitcher"' in static_html

