"""選取率、退選率、換手率、時段熱力圖與匯出分析單元測試。"""

from __future__ import annotations

from pathlib import Path

from ncut_tracker.analytics import (
    compute_course_metrics,
    compute_drop_analysis,
    compute_heatmap,
    compute_historical_trends,
    compute_overview,
    compute_rankings,
    compute_semester_comparison,
    export_courses_csv,
    parse_class_hierarchy,
    parse_schedule_slots,
    query_courses,
)
from ncut_tracker.db import (
    create_scrape_run,
    finish_scrape_run,
    init_db,
    save_scraped_courses,
)


def test_single_and_multi_snapshot_metrics() -> None:
    course = {
        "schyy": "115",
        "smt": "1",
        "code": "1310",
        "title_zh": "控制系統",
        "cap": 40,
        "lower_limit": 15,
    }
    single = compute_course_metrics(
        course,
        [{"id": 1, "captured_at": "2026-09-01T10:00:00+08:00", "registered": 44, "male": 33, "female": 11}],
    )
    assert single["fill_rate"] == 1.1
    assert single["over_enrolled_count"] == 4
    assert single["remaining_seats"] == -4
    assert single["enrollment_status"] == "over_enrolled"
    assert single["male_ratio"] == 0.75
    assert single["female_ratio"] == 0.25
    assert single["drop_rate"] is None
    assert single["churn_rate"] is None
    assert single["raw_composite_drop_rate"] is None
    assert single["composite_drop_rate"] is None

    # 多時間點：30 -> 45 -> 36（從高點 45 退選 9 人，退選率 20%，換手率 60%）
    multi = compute_course_metrics(
        course,
        [
            {"id": 1, "captured_at": "2026-09-01T10:00:00+08:00", "registered": 30, "male": 20, "female": 10},
            {"id": 2, "captured_at": "2026-09-02T10:00:00+08:00", "registered": 45, "male": 35, "female": 10},
            {"id": 3, "captured_at": "2026-09-03T10:00:00+08:00", "registered": 36, "male": 26, "female": 10},
        ],
    )
    assert multi["snapshot_count"] == 3
    assert multi["initial_registered"] == 30
    assert multi["peak_registered"] == 45
    assert multi["registered"] == 36
    assert multi["drop_from_peak"] == 9
    assert multi["drop_rate"] == 0.2
    assert multi["cumulative_adds"] == 15
    assert multi["cumulative_drops"] == 9
    assert multi["cumulative_drop_rate"] == 0.2
    assert multi["churn_rate"] == 0.6
    # 0.50*0.2 + 0.35*0.2 + 0.15*0.6 = 0.26
    assert multi["raw_composite_drop_rate"] == 0.26
    assert multi["composite_drop_rate"] == 0.26
    assert multi["last_delta"] == -9
    assert multi["net_change"] == 6


def test_composite_drop_rate_bayesian_smoothing_and_churn_cap(tmp_path: Path) -> None:
    db_path = tmp_path / "composite_test.db"
    init_db(db_path)

    # 3001: 小班課 (高點 3 -> 2, drop=0.3333, cum=0.3333, churn=0.10 -> raw=0.2983)
    # 3002: 大班高退選課 (高點 60 -> 42, drop=0.30, cum=0.30, churn=0.30 -> raw=0.30)
    # 3003: 高換手課 cap=10 (8 -> 10 -> 4 -> 10, drop=0, cum=6/16=0.375, churn=14/10=1.4 -> 截斷為 1.0)
    # 3004: 零退選零流動穩定課 (50 -> 50 -> raw=0.0, 不應進高退選榜)
    snaps = [
        ("2026-09-01T10:00:00+08:00", [(3, 10), (60, 60), (8, 10), (50, 50)]),
        ("2026-09-02T10:00:00+08:00", [(2, 10), (42, 60), (10, 10), (50, 50)]),
        ("2026-09-03T10:00:00+08:00", [(2, 10), (42, 60), (4, 10), (50, 50)]),
        ("2026-09-04T10:00:00+08:00", [(2, 10), (42, 60), (10, 10), (50, 50)]),
    ]
    for ts, rows in snaps:
        rid = create_scrape_run(db_path, schyy="115", smt="1", scope_type="all")
        courses_payload = []
        for idx, (reg, cap) in enumerate(rows):
            code = f"300{idx + 1}"
            teacher = "陳老師" if idx in (0, 1) else "林老師"
            courses_payload.append(
                {
                    "code": code,
                    "title_zh": f"測試課程{idx + 1}",
                    "raw_title": f"測試課程{idx + 1}(四技日間部)",
                    "division_name": "四技日間部",
                    "cap": cap,
                    "registered": reg,
                    "teacher": teacher,
                    "course_type": "選修",
                }
            )
        save_scraped_courses(
            db_path,
            run_id=rid,
            schyy="115",
            smt="1",
            captured_at=ts,
            courses=courses_payload,
        )
        finish_scrape_run(
            db_path, rid, status="completed", total_pages=1, completed_pages=1, courses_count=4
        )

    ov = compute_overview(db_path, schyy="115", smt="1")
    prior = ov["kpis"]["composite_drop_prior"]
    assert prior is not None
    # 全校無篩選時 composite_drop_rate 應等於先驗均值
    assert ov["kpis"]["composite_drop_rate"] == prior
    assert ov["kpis"]["raw_composite_drop_rate"] == prior

    # 查詢與排序：大班 3002 應因貝氏平滑排名高於小班 3001
    q_res = query_courses(db_path, schyy="115", smt="1", sort_by="composite_drop_rate", sort_dir="desc")
    by_code = {x["code"]: x for x in q_res["items"]}

    # 3003 churn=1.4 被截斷至 1.0: 0.50*0 + 0.35*0.375 + 0.15*1.0 = 0.28125 -> 0.2812 (round half to even)
    assert by_code["3003"]["churn_rate"] == 1.4
    assert by_code["3003"]["raw_composite_drop_rate"] == 0.2812
    assert by_code["3004"]["raw_composite_drop_rate"] == 0.0

    # 小班 3001 (n=3) 向先驗收縮幅度大於大班 3002 (n=60)
    assert by_code["3002"]["composite_drop_rate"] > by_code["3001"]["composite_drop_rate"]
    assert by_code["3001"]["composite_drop_rate"] < by_code["3001"]["raw_composite_drop_rate"]

    # 排行榜：零退選零流動課程 3004 不得進入 highest_composite_drop_rate
    ranks = compute_rankings(db_path, schyy="115", smt="1")
    comp_codes = [x["code"] for x in ranks["highest_composite_drop_rate"]]
    assert comp_codes[0] == "3002"
    assert "3004" not in comp_codes
    assert all("composite_drop_rate" in t for t in ranks["top_teachers"])

    # CSV 匯出含新欄位
    csv_text = export_courses_csv(db_path, schyy="115", smt="1").decode("utf-8-sig")
    assert "綜合退選率" in csv_text
    assert "原始綜合退選率" in csv_text


def test_parse_schedule_slots() -> None:
    slots = parse_schedule_slots("一 02-04 (E613) 三 A-B (E614)")
    assert slots == [("一", 2), ("一", 3), ("一", 4), ("三", 11), ("三", 12)]


def test_overview_rankings_heatmap_historical_and_export(tmp_path: Path) -> None:
    db_path = tmp_path / "test.db"
    init_db(db_path)

    # 115-1 兩次快照
    r1 = create_scrape_run(db_path, schyy="115", smt="1", scope_type="all")
    save_scraped_courses(
        db_path,
        run_id=r1,
        schyy="115",
        smt="1",
        captured_at="2026-09-01T09:00:00+08:00",
        courses=[
            {
                "code": "1001",
                "title_zh": "微積分",
                "raw_title": "微積分(四技日間部)",
                "division_name": "四技日間部",
                "cap": 50,
                "lower_limit": 15,
                "registered": 50,
                "male": 30,
                "female": 20,
                "teacher": "王老師",
                "course_type": "必修",
                "schedule_raw": "一 02-04 (E101)",
            },
            {
                "code": "1002",
                "title_zh": "進階控制",
                "raw_title": "進階控制(四技日間部)",
                "division_name": "四技日間部",
                "cap": 40,
                "lower_limit": 15,
                "registered": 10,
                "male": 8,
                "female": 2,
                "teacher": "李老師",
                "course_type": "選修",
                "schedule_raw": "三 05-07 (E202)",
            },
        ],
    )
    finish_scrape_run(
        db_path, r1, status="completed", total_pages=1, completed_pages=1, courses_count=2
    )

    r2 = create_scrape_run(db_path, schyy="115", smt="1", scope_type="all")
    save_scraped_courses(
        db_path,
        run_id=r2,
        schyy="115",
        smt="1",
        captured_at="2026-09-05T09:00:00+08:00",
        courses=[
            {
                "code": "1001",
                "title_zh": "微積分",
                "raw_title": "微積分(四技日間部)",
                "division_name": "四技日間部",
                "cap": 50,
                "lower_limit": 15,
                "registered": 40,
                "male": 24,
                "female": 16,
                "teacher": "王老師",
                "course_type": "必修",
                "schedule_raw": "一 02-04 (E101)",
            },
            {
                "code": "1002",
                "title_zh": "進階控制",
                "raw_title": "進階控制(四技日間部)",
                "division_name": "四技日間部",
                "cap": 40,
                "lower_limit": 15,
                "registered": 12,
                "male": 10,
                "female": 2,
                "teacher": "李老師",
                "course_type": "選修",
                "schedule_raw": "三 05-07 (E202)",
            },
        ],
    )
    finish_scrape_run(
        db_path, r2, status="completed", total_pages=1, completed_pages=1, courses_count=2
    )

    ov = compute_overview(db_path, schyy="115", smt="1")
    assert ov["kpis"]["total_courses"] == 2
    assert ov["kpis"]["total_registered"] == 52
    assert ov["kpis"]["under_minimum_courses"] == 1
    assert ov["kpis"]["snapshot_runs_count"] == 2

    ranks = compute_rankings(db_path, schyy="115", smt="1")
    assert ranks["highest_drop_rate"][0]["code"] == "1001"
    assert ranks["highest_drop_rate"][0]["drop_rate"] == 0.2
    assert ranks["under_minimum_risk"][0]["code"] == "1002"

    hm = compute_heatmap(db_path, schyy="115", smt="1")
    mon_p2 = next(c for c in hm["cells"] if c["day"] == "一" and c["period"] == 2)
    assert mon_p2["course_count"] == 1
    assert mon_p2["total_registered"] == 40

    hist = compute_historical_trends(db_path, keyword="微積分")
    assert len(hist["semester_summaries"]) == 1
    assert len(hist["matched_records"]) == 1

    csv_bytes = export_courses_csv(db_path, schyy="115", smt="1")
    assert csv_bytes.startswith(b"\xef\xbb\xbf")
    assert "微積分" in csv_bytes.decode("utf-8-sig")


def test_drop_analysis_by_subject_teacher_and_semester_isolation(tmp_path: Path) -> None:
    db_path = tmp_path / "drop_test.db"
    init_db(db_path)

    # 114-2 舊學期相同課名與教師（不能影響 115-1 退選計算）
    r_old = create_scrape_run(db_path, schyy="114", smt="2", scope_type="all")
    save_scraped_courses(
        db_path,
        run_id=r_old,
        schyy="114",
        smt="2",
        captured_at="2026-03-01T10:00:00+08:00",
        courses=[
            {
                "code": "0901",
                "title_zh": "電子學",
                "raw_title": "電子學(四技日間部)",
                "cap": 50,
                "registered": 50,
                "teacher": "張老師",
            }
        ],
    )
    finish_scrape_run(
        db_path, r_old, status="completed", total_pages=1, completed_pages=1, courses_count=1
    )

    # 115-1 兩次快照，張老師開兩班電子學（50->40, 40->32）+ 李老師開數位邏輯（30->30）
    r1 = create_scrape_run(db_path, schyy="115", smt="1", scope_type="all")
    save_scraped_courses(
        db_path,
        run_id=r1,
        schyy="115",
        smt="1",
        captured_at="2026-09-01T10:00:00+08:00",
        courses=[
            {"code": "1101", "title_zh": "電子學", "raw_title": "電子學(四技日間部)", "cap": 50, "registered": 50, "teacher": "張老師"},
            {"code": "1102", "title_zh": "電子學", "raw_title": "電子學(四技日間部)", "cap": 45, "registered": 40, "teacher": "張老師"},
            {"code": "1103", "title_zh": "數位邏輯", "raw_title": "數位邏輯(四技日間部)", "cap": 40, "registered": 30, "teacher": "李老師"},
        ],
    )
    finish_scrape_run(
        db_path, r1, status="completed", total_pages=1, completed_pages=1, courses_count=3
    )

    r2 = create_scrape_run(db_path, schyy="115", smt="1", scope_type="all")
    save_scraped_courses(
        db_path,
        run_id=r2,
        schyy="115",
        smt="1",
        captured_at="2026-09-05T10:00:00+08:00",
        courses=[
            {"code": "1101", "title_zh": "電子學", "raw_title": "電子學(四技日間部)", "cap": 50, "registered": 40, "teacher": "張老師"},
            {"code": "1102", "title_zh": "電子學", "raw_title": "電子學(四技日間部)", "cap": 45, "registered": 32, "teacher": "張老師"},
            {"code": "1103", "title_zh": "數位邏輯", "raw_title": "數位邏輯(四技日間部)", "cap": 40, "registered": 30, "teacher": "李老師"},
        ],
    )
    finish_scrape_run(
        db_path, r2, status="completed", total_pages=1, completed_pages=1, courses_count=3
    )

    # 依科目=電子學 & 老師=張老師 篩選 115-1
    res = compute_drop_analysis(db_path, schyy="115", smt="1", subject="電子學", teacher="張老師")
    assert res["options"]["subjects"] == ["數位邏輯", "電子學"]
    assert res["options"]["teachers"] == ["張老師", "李老師"]
    assert res["options"]["subject_teachers"]["電子學"] == ["張老師"]
    assert res["summary"]["course_count"] == 2
    assert res["summary"]["total_peak_registered"] == 90
    assert res["summary"]["total_registered"] == 72
    assert res["summary"]["drop_from_peak"] == 18
    assert res["summary"]["drop_rate"] == 0.2
    assert res["summary"]["composite_drop_rate"] is not None
    assert res["summary"]["raw_composite_drop_rate"] is not None
    assert len(res["groups"]) == 1
    assert res["groups"][0]["course_codes"] == ["1101", "1102"]
    assert res["groups"][0]["composite_drop_rate"] is not None
    assert len(res["timeline"]) == 2
    assert [pt["total_registered"] for pt in res["timeline"]] == [90, 72]

    # 114-2 僅一次快照，退選率必為 None
    res_old = compute_drop_analysis(db_path, schyy="114", smt="2", subject="電子學", teacher="張老師")
    assert res_old["summary"]["course_count"] == 1
    assert res_old["summary"]["drop_rate"] is None
    assert res_old["summary"]["composite_drop_rate"] is None


def test_parse_class_hierarchy_real_ncut_cases() -> None:
    assert parse_class_hierarchy("四技日間部", "四訊二三四選") == (
        "資訊工程系",
        ["二年級", "三年級", "四年級"],
        ["不分班"],
    )
    assert parse_class_hierarchy("四技日間部", "四訊二乙") == (
        "資訊工程系",
        ["二年級"],
        ["乙班"],
    )
    # 含 (跨領域) 括號不可誤歸為通識教育中心
    assert parse_class_hierarchy("四技日間部", "四冷三選(跨領域)") == (
        "冷凍空調與能源系",
        ["三年級"],
        ["不分班"],
    )
    assert parse_class_hierarchy("產業四技", "產攜冷三甲乙") == (
        "冷凍空調與能源系",
        ["三年級"],
        ["甲班", "乙班"],
    )
    assert parse_class_hierarchy("碩士班", "電子碩一甲") == (
        "電子工程系",
        ["一年級"],
        ["甲班"],
    )
    assert parse_class_hierarchy("四技進修部", "合班(企三甲、英二甲)") == (
        "跨班合班課程",
        ["二年級", "三年級"],
        ["合班"],
    )
    assert parse_class_hierarchy("四技日間部", "EA1") == (
        "大一共同分級課程",
        ["一年級"],
        ["不分班"],
    )
    assert parse_class_hierarchy("四技日間部", "四技通識必修") == (
        "通識教育中心",
        ["不分年級"],
        ["不分班"],
    )
    assert parse_class_hierarchy(
        "四技日間部", "", "(3130)電子工程系 Department of Electronic Engineering"
    ) == (
        "電子工程系",
        ["不分年級"],
        ["不分班"],
    )
    assert parse_class_hierarchy(
        "四技日間部",
        "教育部AI聯盟(TAICA)",
        "(3130)電子工程系 Department of Electronic Engineering",
        code="TA31",
    ) == (
        "全校共同 / 跨系選修",
        ["不分年級"],
        ["不分班"],
    )
    assert parse_class_hierarchy(
        "四技日間部",
        "",
        "(3130)電子工程系 Department of Electronic Engineering",
        code="W190",
    ) == (
        "全校共同 / 跨系選修",
        ["不分年級"],
        ["不分班"],
    )


def test_class_name_filtering_across_endpoints(tmp_path: Path) -> None:
    db_path = tmp_path / "cls_test.db"
    init_db(db_path)

    rid = create_scrape_run(db_path, schyy="115", smt="1", scope_type="all")
    save_scraped_courses(
        db_path,
        run_id=rid,
        schyy="115",
        smt="1",
        captured_at="2026-09-01T10:00:00+08:00",
        courses=[
            {
                "code": "2001",
                "title_zh": "電路學",
                "raw_title": "電路學(四技日間部)",
                "division_name": "四技日間部",
                "class_name": "四子二甲",
                "cap": 50,
                "registered": 45,
                "teacher": "林老師",
                "course_type": "必修",
                "schedule_raw": "一 02-04",
            },
            {
                "code": "2002",
                "title_zh": "資料結構",
                "raw_title": "資料結構(四技日間部)",
                "division_name": "四技日間部",
                "class_name": "四訊二乙",
                "cap": 55,
                "registered": 50,
                "teacher": "李老師",
                "course_type": "必修",
                "schedule_raw": "一 05-06",
            },
            {
                "code": "2003",
                "title_zh": "資料庫系統與實習",
                "raw_title": "資料庫系統與實習(四技日間部)",
                "division_name": "四技日間部",
                "class_name": "四訊二三四選",
                "cap": 50,
                "registered": 40,
                "teacher": "王老師",
                "course_type": "選修",
                "schedule_raw": "三 03-04",
            },
            {
                "code": "2004",
                "title_zh": "人文通識講座",
                "raw_title": "人文通識講座(四技日間部)",
                "division_name": "四技日間部",
                "class_name": "四技通識必修",
                "cap": 60,
                "registered": 58,
                "teacher": "趙老師",
                "course_type": "必修",
                "schedule_raw": "四 03-04",
            },
            {
                "code": "2005",
                "title_zh": "大一英文（一）",
                "raw_title": "大一英文（一）(四技日間部)",
                "division_name": "四技日間部",
                "class_name": "EA1",
                "cap": 50,
                "registered": 48,
                "teacher": "錢老師",
                "course_type": "必修",
                "schedule_raw": "五 01-02",
            },
            {
                "code": "2006",
                "title_zh": "微處理機",
                "raw_title": "微處理機(四技進修部)",
                "division_name": "四技進修部",
                "class_name": "夜四子三甲",
                "cap": 50,
                "registered": 30,
                "teacher": "陳老師",
                "course_type": "選修",
                "schedule_raw": "二 11-12",
            },
        ],
    )
    finish_scrape_run(db_path, rid, status="completed", total_pages=1, completed_pages=1, courses_count=6)

    ov_all = compute_overview(db_path, schyy="115", smt="1")
    assert ov_all["filter_options"]["hierarchy"]["四技日間部"]["電子工程系"] == {"二年級": ["甲班"]}
    # 有具體乙班時，下拉選單隱藏「不分班」，只顯示具體班級且不出現重複的「選修」
    assert ov_all["filter_options"]["hierarchy"]["四技日間部"]["資訊工程系"] == {
        "二年級": ["乙班"],
        "三年級": ["不分班"],
        "四年級": ["不分班"],
    }

    # 選具體班級「乙班」時，自動包含系上不分班選修「四訊二三四選」(共 2 門)
    ov_cascade = compute_overview(
        db_path,
        schyy="115",
        smt="1",
        division="四技日間部",
        department="資訊工程系",
        grade="二年級",
        section="乙班",
    )
    assert ov_cascade["kpis"]["total_courses"] == 2
    assert ov_cascade["kpis"]["total_registered"] == 90

    # 搭配修別="選修" 可查到四訊二三四選，而非 0 門
    q_elective = query_courses(
        db_path,
        schyy="115",
        smt="1",
        division="四技日間部",
        department="資訊工程系",
        grade="二年級",
        section="乙班",
        course_type="選修",
    )
    assert q_elective["total"] == 1
    assert q_elective["items"][0]["code"] == "2003"

    # 開啟 include_common=True：一併納入同 division 的「四技通識必修」(不分年級)，不混入一年級專屬 EA1
    q_with_common = query_courses(
        db_path,
        schyy="115",
        smt="1",
        division="四技日間部",
        department="資訊工程系",
        grade="二年級",
        section="乙班",
        include_common=True,
    )
    assert [item["code"] for item in q_with_common["items"]] == ["2004", "2002", "2003"] or {
        item["code"] for item in q_with_common["items"]
    } == {"2002", "2003", "2004"}

    drops_cls = compute_drop_analysis(
        db_path,
        schyy="115",
        smt="1",
        division="四技進修部",
        department="電子工程系",
        grade="三年級",
        section="甲班",
    )
    assert drops_cls["summary"]["course_count"] == 1
    assert drops_cls["options"]["subjects"] == ["微處理機"]
    assert drops_cls["options"]["divisions"] == ["四技日間部", "四技進修部"]
    assert "四技進修部" in drops_cls["options"]["hierarchy"]

    hm_cls = compute_heatmap(
        db_path,
        schyy="115",
        smt="1",
        division="四技日間部",
        department="電子工程系",
        grade="二年級",
        section="甲班",
    )
    mon_p2 = next(c for c in hm_cls["cells"] if c["day"] == "一" and c["period"] == 2)
    tue_p11 = next(c for c in hm_cls["cells"] if c["day"] == "二" and c["period"] == 11)
    assert mon_p2["course_count"] == 1
    assert tue_p11["course_count"] == 0


def test_semester_comparison_single_vs_multi(tmp_path: Path) -> None:
    db_path = tmp_path / "cmp_test.db"
    init_db(db_path)

    # 113-1: 電子學 40->30 (drop_rate=0.25)
    for ts, reg in [("2024-09-01T10:00:00+08:00", 40), ("2024-09-10T10:00:00+08:00", 30)]:
        rid = create_scrape_run(db_path, schyy="113", smt="1", scope_type="all")
        save_scraped_courses(
            db_path,
            run_id=rid,
            schyy="113",
            smt="1",
            captured_at=ts,
            courses=[
                {"code": "1001", "title_zh": "電子學", "raw_title": "電子學(四技日間部)", "cap": 50, "registered": reg, "teacher": "張老師"},
            ],
        )
        finish_scrape_run(db_path, rid, status="completed", total_pages=1, completed_pages=1, courses_count=1)

    # 114-1: 電子學 50->45 (drop_rate=0.10)
    for ts, reg in [("2025-09-01T10:00:00+08:00", 50), ("2025-09-10T10:00:00+08:00", 45)]:
        rid = create_scrape_run(db_path, schyy="114", smt="1", scope_type="all")
        save_scraped_courses(
            db_path,
            run_id=rid,
            schyy="114",
            smt="1",
            captured_at=ts,
            courses=[
                {"code": "1001", "title_zh": "電子學", "raw_title": "電子學(四技日間部)", "cap": 50, "registered": reg, "teacher": "張老師"},
            ],
        )
        finish_scrape_run(db_path, rid, status="completed", total_pages=1, completed_pages=1, courses_count=1)

    # 115-1 基準單學期: 電子學 50->45 (drop_rate=0.10) + 數位邏輯 20
    for ts, reg in [("2026-09-01T10:00:00+08:00", 50), ("2026-09-10T10:00:00+08:00", 45)]:
        rid = create_scrape_run(db_path, schyy="115", smt="1", scope_type="all")
        save_scraped_courses(
            db_path,
            run_id=rid,
            schyy="115",
            smt="1",
            captured_at=ts,
            courses=[
                {"code": "1001", "title_zh": "電子學", "raw_title": "電子學(四技日間部)", "cap": 50, "registered": reg, "teacher": "張老師"},
                {"code": "1002", "title_zh": "數位邏輯", "raw_title": "數位邏輯(四技日間部)", "cap": 40, "registered": 20, "teacher": "李老師"},
            ],
        )
        finish_scrape_run(db_path, rid, status="completed", total_pages=1, completed_pages=1, courses_count=2)

    cmp = compute_semester_comparison(
        db_path,
        base_schyy="115",
        base_smt="1",
        compare_semesters=[("113", "1"), ("114", "1")],
        subject="電子學",
        teacher="張老師",
    )
    assert cmp["base"]["total_registered"] == 45
    assert cmp["base"]["drop_rate"] == 0.1
    assert cmp["base"]["composite_drop_rate"] is not None
    assert cmp["multi_avg"]["semester_count"] == 2
    assert cmp["multi_avg"]["avg_total_registered"] == 37.5
    # (0.25 + 0.10) / 2 = 0.175
    assert cmp["multi_avg"]["avg_drop_rate"] == 0.175
    assert cmp["multi_avg"]["avg_composite_drop_rate"] is not None
    assert cmp["deltas"]["registered_diff"] == 7.5
    assert cmp["deltas"]["drop_rate_diff"] == -0.075
    assert cmp["deltas"]["composite_drop_rate_diff"] is not None
    assert len(cmp["per_semester"]) == 3


def test_effective_semester_excludes_zero_change_history(tmp_path: Path) -> None:
    """驗證學期結束後重複抓取且 0 變動之舊學期不會稀釋老師跨學期綜合退選率。"""
    from ncut_tracker.analytics import (
        build_cross_semester_insights,
        classify_drop_level,
        get_course_decision_detail,
        query_teachers,
        resolve_benchmark_for_course_type,
    )

    db_path = tmp_path / "eff_test.db"
    init_db(db_path)

    # 114-1：2 次快照但 0 變動（假零值學期）
    for ts in ("2026-11-27T10:00:00+08:00", "2026-12-21T10:00:00+08:00"):
        rid = create_scrape_run(db_path, schyy="114", smt="1", scope_type="all")
        save_scraped_courses(
            db_path,
            run_id=rid,
            schyy="114",
            smt="1",
            captured_at=ts,
            courses=[
                {"code": "2001", "title_zh": "電路學", "raw_title": "電路學", "cap": 50, "registered": 40, "teacher": "陳老師", "course_type": "必修"},
            ],
        )
        finish_scrape_run(db_path, rid, status="completed", total_pages=1, completed_pages=1, courses_count=1)

    # 115-1：2 次快照且有真實退選變動
    for ts, r_a, r_b in [
        ("2026-11-27T10:00:00+08:00", 50, 50),
        ("2026-12-08T10:00:00+08:00", 40, 50),
    ]:
        rid = create_scrape_run(db_path, schyy="115", smt="1", scope_type="all")
        save_scraped_courses(
            db_path,
            run_id=rid,
            schyy="115",
            smt="1",
            captured_at=ts,
            courses=[
                {"code": "3001", "title_zh": "電路學", "raw_title": "電路學", "cap": 50, "registered": r_a, "teacher": "陳老師", "course_type": "必修"},
                {"code": "3002", "title_zh": "電路學", "raw_title": "電路學", "cap": 50, "registered": r_b, "teacher": "林老師", "course_type": "必修"},
            ],
        )
        finish_scrape_run(db_path, rid, status="completed", total_pages=1, completed_pages=1, courses_count=2)

    insights = build_cross_semester_insights(db_path)
    assert insights["effective_semesters"] == ["115-1"]
    assert insights["observations"]["114-1"]["has_drop_data"] is False
    assert insights["observations"]["115-1"]["has_drop_data"] is True

    # 陳老師僅應計入 115-1 之 1 門有效課（不可把 114-1 假 0% 混入）
    chen = insights["teacher_index"]["陳老師"]
    assert chen["effective_semester_count"] == 1
    assert chen["effective_course_count"] == 1
    assert chen["total_course_count"] == 2
    assert chen["composite_drop_rate"] is not None
    assert chen["composite_drop_rate"] > 0.05

    # 修別樣本不足 20 門應退回全校平均
    bench = resolve_benchmark_for_course_type(insights["benchmarks"], "必修")
    assert bench["scope"] == "全校平均"
    assert classify_drop_level(0.01, {"scope": "全校平均", "mean": 0.005, "std": 0.002})["label"] == "偏高"
    assert classify_drop_level(0.001, {"scope": "全校平均", "mean": 0.005, "std": 0.002})["label"] == "偏低"
    assert classify_drop_level(0.005, {"scope": "全校平均", "mean": 0.005, "std": 0.002})["label"] == "普通"

    res_teachers = query_teachers(db_path, q="陳老師")
    assert res_teachers["total"] == 1
    assert res_teachers["items"][0]["teacher"] == "陳老師"

    dec = get_course_decision_detail(db_path, schyy="115", smt="1", code="3001")
    assert dec is not None
    assert len(dec["same_term_other_teachers"]) == 1
    assert dec["same_term_other_teachers"][0]["teacher"] == "林老師"
    all_sems = {r["label"]: r for r in dec["historical_subject"]["all_teachers_by_semester"]}
    assert all_sems["114-1"]["has_drop_data"] is False
    assert all_sems["114-1"]["composite_drop_rate"] is None
    assert all_sems["115-1"]["has_drop_data"] is True


def test_zero_peak_course_excluded_and_low_sample_sorted_after_sufficient(tmp_path: Path) -> None:
    from ncut_tracker.analytics import classify_drop_level

    db_path = tmp_path / "zero_peak_low_sample.db"
    init_db(db_path)

    # 9001: 全程 0 人但有上限 40（不應取得先驗值或標示偏高）
    # 9002: 極小樣本 高點 2 -> 0（應標示樣本少，且排序於足量樣本之後）
    # 9003: 足量樣本 高點 40 -> 36（有效樣本，排序應優於極小樣本 9002）
    # 9004: 足量樣本 高點 40 -> 40（壓低基準平均，檢驗 9001 / 9002 不會誤標偏高）
    snaps = [
        ("2026-12-21T01:00:00+08:00", [("9001", "零人老師", 0, 40), ("9002", "小樣本老師", 2, 40), ("9003", "一般老師", 40, 40), ("9004", "穩定老師", 40, 40)]),
        ("2026-12-22T01:00:00+08:00", [("9001", "零人老師", 0, 40), ("9002", "小樣本老師", 0, 40), ("9003", "一般老師", 36, 40), ("9004", "穩定老師", 40, 40)]),
    ]
    for ts, rows in snaps:
        rid = create_scrape_run(db_path, schyy="115", smt="2", scope_type="all")
        save_scraped_courses(
            db_path,
            run_id=rid,
            schyy="115",
            smt="2",
            captured_at=ts,
            courses=[
                {
                    "code": code,
                    "title_zh": f"課程{code}",
                    "raw_title": f"課程{code}(四技日間部)",
                    "division_name": "四技日間部",
                    "cap": cap,
                    "registered": reg,
                    "teacher": teacher,
                    "course_type": "選修",
                }
                for code, teacher, reg, cap in rows
            ],
        )
        finish_scrape_run(db_path, rid, status="completed", total_pages=1, completed_pages=1, courses_count=len(rows))

    q_res = query_courses(db_path, schyy="115", smt="2", sort_by="teacher_composite_drop_rate", sort_dir="desc")
    items = q_res["items"]
    by_code = {x["code"]: x for x in items}

    # 高點 0 課程不得產生退選率或誤標為偏高
    assert by_code["9001"]["churn_rate"] is None
    assert by_code["9001"]["raw_composite_drop_rate"] is None
    assert by_code["9001"]["composite_drop_rate"] is None
    assert by_code["9001"]["benchmark_level"] == "no_data"

    # 極小樣本課程與老師皆應標記為 low_sample（樣本少）
    assert by_code["9002"]["benchmark_level"] == "low_sample"
    assert by_code["9002"]["benchmark_label"] == "樣本少"
    assert by_code["9002"]["teacher_benchmark_level"] == "low_sample"
    assert by_code["9002"]["teacher_effective_peak_registered"] == 2

    # 足量樣本老師（9003、9004）應排在小樣本老師（9002）之前，無資料（9001）排最後
    codes_order = [x["code"] for x in items]
    assert codes_order == ["9003", "9004", "9002", "9001"]

    # 直接呼叫 classify_drop_level 指定 sample_size < 5 亦應回傳樣本少
    low_s = classify_drop_level(0.12, {"scope": "全校平均", "mean": 0.005, "std": 0.01}, sample_size=2)
    assert low_s["level"] == "low_sample"
    assert low_s["label"] == "樣本少"
