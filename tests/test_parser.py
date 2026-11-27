"""HTML 解析與 metadata 擷取單元測試。"""

from __future__ import annotations

from ncut_tracker.scraper import (
    extract_verification_token,
    has_no_data_message,
    parse_course_table,
    parse_last_page,
    parse_metadata,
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
