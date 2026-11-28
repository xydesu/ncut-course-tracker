"""HTML 解析與 metadata 擷取單元測試。"""

from __future__ import annotations

import asyncio

import pytest

from ncut_tracker.scraper import (
    build_latest_semester_candidates,
    extract_verification_token,
    has_no_data_message,
    is_auto_value,
    parse_course_table,
    parse_last_page,
    parse_metadata,
    resolve_target_semester,
    split_title_and_division,
)

SAMPLE_METADATA_HTML = """
<!DOCTYPE html>
<html><body>
<form id="SearchForm" method="post">
  <input name="__RequestVerificationToken" type="hidden" value="TOK_ABC_123" />
  <select name="schyy">
    <option value="114">114 (2025 Fall - 2026 Spring)</option>
    <option value="115">115 (2026 Fall - 2027 Spring)</option>
  </select>
  <select name="smt">
    <option value="1">上學期 Fall Semester</option>
    <option value="2">下學期 Spring Semester</option>
  </select>
  <select name="divis">
    <option value="3">(3)四技日間部 4-year Bachelor</option>
    <option value="4">(4)碩士班 Master</option>
  </select>
  <select name="coursetype">
    <option value="">請選擇</option>
    <option value="1">必修</option>
    <option value="3">選修</option>
  </select>
</form>
<script>
  var dptcdSets = {
    "3": {"3130": "(3130)電子工程系 Department of Electronic Engineering     "},
    "4": {"4130": "(4130)電子工程系碩士班     "}
  };
</script>
</body></html>
"""

SAMPLE_TABLE_HTML = """
<!DOCTYPE html>
<html><body>
<table>
  <tr><th>代碼</th><th>名稱</th></tr>
  <tr>
    <td data-th="代碼">###1</td>
    <td data-th="名稱">輔導系列課程(跨校選課)</td>
    <td data-th="學分/學時"><span title="學分" class="badge">0.0</span><br /><span title="學時" class="badge">0</span></td>
    <td data-th="人數上/下限"><span title="人數上限" class="badge"></span><br /><span title="人數下限" class="badge"></span></td>
    <td data-th="選課人數"><span title="選課人數" class="badge">0</span></td>
    <td data-th="男生/女生"><span title="男生" class="badge">0</span><br /><span title="女生" class="badge">0</span></td>
    <td data-th="教師"></td>
    <td data-th="修別">必修</td>
    <td data-th="開課班級"></td>
    <td data-th="上課時間"></td>
    <td data-th="課程大綱">&nbsp;</td>
    <td data-th="備註"></td>
  </tr>
  <tr>
    <td data-th="代碼">1310</td>
    <td data-th="名稱">控制系統(四技日間部) Control System</td>
    <td data-th="學分/學時"><span title="學分" class="badge">3.0</span><br /><span title="學時" class="badge">3</span></td>
    <td data-th="人數上/下限"><span title="人數上限" class="badge">30</span><br /><span title="人數下限" class="badge">15</span></td>
    <td data-th="選課人數"><span title="選課人數" class="badge">36</span></td>
    <td data-th="男生/女生"><span title="男生" class="badge">30</span><br /><span title="女生" class="badge">6</span></td>
    <td data-th="教師">林水春</td>
    <td data-th="修別">選修</td>
    <td data-th="開課班級">四子三選</td>
    <td data-th="上課時間">一 05-07 (E617-工程館6F)</td>
    <td data-th="課程大綱"><a href="/wbcmss/Query/Outline/1310?schyy=115&amp;smt=1">檢視</a></td>
    <td data-th="備註">限本系學生</td>
  </tr>
</table>
<ul class="pagination">
  <li><a href="/wbcmss/Query/HistoryCourseView?p=2">2</a></li>
  <li><a href="/wbcmss/Query/HistoryCourseView?p=7">7</a></li>
</ul>
</body></html>
"""

NO_DATA_HTML = """
<table><tr><td data-th="查詢結果">無資料</td></tr></table>
"""


def test_parse_metadata_and_token() -> None:
    assert extract_verification_token(SAMPLE_METADATA_HTML) == "TOK_ABC_123"
    meta = parse_metadata(SAMPLE_METADATA_HTML)
    assert [x["value"] for x in meta["schyy"]] == ["114", "115"]
    assert [x["value"] for x in meta["smt"]] == ["1", "2"]
    assert meta["dptcd_sets"]["3"]["3130"] == "(3130)電子工程系 Department of Electronic Engineering"


def test_split_title_and_division() -> None:
    zh, en, div = split_title_and_division("專題研討(一)(四技日間部) Seminar (I)")
    assert zh == "專題研討(一)"
    assert en == "Seminar (I)"
    assert div == "四技日間部"

    zh2, en2, div2 = split_title_and_division("輔導系列課程(跨校選課)")
    assert zh2 == "輔導系列課程"
    assert en2 == ""
    assert div2 == "跨校選課"


def test_parse_course_table_and_pagination() -> None:
    assert parse_last_page(SAMPLE_TABLE_HTML) == 7
    rows = parse_course_table(SAMPLE_TABLE_HTML, divis_code="3", dptcd="3130", dpt_name="電子工程系")
    assert len(rows) == 2

    first = rows[0]
    assert first["code"] == "###1"
    assert first["cap"] is None
    assert first["lower_limit"] is None
    assert first["registered"] == 0
    assert first["division_name"] == "跨校選課"

    second = rows[1]
    assert second["code"] == "1310"
    assert second["title_zh"] == "控制系統"
    assert second["title_en"] == "Control System"
    assert second["division_name"] == "四技日間部"
    assert second["credits"] == 3.0
    assert second["hours"] == 3
    assert second["cap"] == 30
    assert second["lower_limit"] == 15
    assert second["registered"] == 36
    assert second["male"] == 30
    assert second["female"] == 6
    assert second["teacher"] == "林水春"
    assert second["outline_url"] == "https://nmsd.ncut.edu.tw/wbcmss/Query/Outline/1310?schyy=115&smt=1"
    assert second["note"] == "限本系學生"


def test_parse_no_data() -> None:
    assert has_no_data_message(NO_DATA_HTML) is True
    assert parse_course_table(NO_DATA_HTML) == []


def test_parse_metadata_selected_defaults() -> None:
    html = """
    <form>
      <select name="schyy">
        <option value="114">114</option>
        <option value="115" selected="selected">115</option>
        <option value="116">116</option>
      </select>
      <select name="smt">
        <option value="1" selected>上學期</option>
        <option value="2">下學期</option>
        <option value="3">暑修一</option>
        <option value="4">暑修二</option>
      </select>
    </form>
    """
    meta = parse_metadata(html)
    assert meta["default_schyy"] == "115"
    assert meta["default_smt"] == "1"


def test_is_auto_value_and_build_candidates() -> None:
    assert is_auto_value("auto") is True
    assert is_auto_value(" AUTO ") is True
    assert is_auto_value("") is True
    assert is_auto_value(None) is True
    assert is_auto_value("115") is False

    meta = {
        "schyy": [
            {"value": "113", "label": "113"},
            {"value": "114", "label": "114"},
            {"value": "115", "label": "115"},
            {"value": "116", "label": "116"},
        ],
        "smt": [
            {"value": "1", "label": "上學期"},
            {"value": "2", "label": "下學期"},
            {"value": "3", "label": "暑修一"},
            {"value": "4", "label": "暑修二"},
        ],
        "default_schyy": "115",
        "default_smt": "1",
    }
    assert build_latest_semester_candidates(meta) == [
        ("116", "2"),
        ("116", "1"),
        ("115", "2"),
        ("115", "1"),
        ("114", "2"),
        ("114", "1"),
        ("113", "2"),
        ("113", "1"),
    ]
    assert build_latest_semester_candidates(meta, schyy="115", smt="auto") == [
        ("115", "2"),
        ("115", "1"),
    ]
    assert build_latest_semester_candidates(meta, schyy="auto", smt="1") == [
        ("116", "1"),
        ("115", "1"),
        ("114", "1"),
        ("113", "1"),
    ]


def test_resolve_target_semester() -> None:
    meta = {
        "schyy": [
            {"value": "114", "label": "114"},
            {"value": "115", "label": "115"},
            {"value": "116", "label": "116"},
        ],
        "smt": [
            {"value": "1", "label": "上學期"},
            {"value": "2", "label": "下學期"},
            {"value": "3", "label": "暑修一"},
        ],
        "default_schyy": "115",
        "default_smt": "1",
    }

    async def _run_cases() -> None:
        # 116 與 115-2 尚無資料，115-1 有資料 -> 回傳 115-1
        seen: list[tuple[str, str]] = []

        async def probe_115_1(y: str, s: str) -> bool:
            seen.append((y, s))
            return (y, s) == ("115", "1")

        y, s, _ = await resolve_target_semester(metadata=meta, probe_fn=probe_115_1)
        assert (y, s) == ("115", "1")
        assert seen == [("116", "2"), ("116", "1"), ("115", "2"), ("115", "1")]

        # 即使 default_smt 為 1，若 115-2 已開課仍應優先取得 115-2
        async def probe_115_2(y: str, s: str) -> bool:
            return (y, s) in {("115", "2"), ("115", "1")}

        y2, s2, _ = await resolve_target_semester(metadata=meta, probe_fn=probe_115_2)
        assert (y2, s2) == ("115", "2")

        # 116-1 開課後應立即偵測為 116-1
        async def probe_116_1(y: str, s: str) -> bool:
            return (y, s) in {("116", "1"), ("115", "2"), ("115", "1")}

        y3, s3, _ = await resolve_target_semester(metadata=meta, probe_fn=probe_116_1)
        assert (y3, s3) == ("116", "1")

        # 明確指定學年度與學期時不應呼叫 probe_fn
        called = False

        async def probe_should_not_run(y: str, s: str) -> bool:
            nonlocal called
            called = True
            return True

        y4, s4, _ = await resolve_target_semester(
            schyy="114", smt="2", metadata=meta, probe_fn=probe_should_not_run
        )
        assert (y4, s4) == ("114", "2")
        assert called is False

        # 全部無課應拋出 RuntimeError
        async def probe_none(y: str, s: str) -> bool:
            return False

        with pytest.raises(RuntimeError):
            await resolve_target_semester(metadata=meta, probe_fn=probe_none)

    asyncio.run(_run_cases())
