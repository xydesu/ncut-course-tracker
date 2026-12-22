"""選取率、退選率、換手率、時段熱力圖與跨學期歷年分析引擎。"""

from __future__ import annotations

import csv
import io
import re
from collections import defaultdict
import math
from pathlib import Path
from statistics import median
from typing import Any

from .config import get_db_path
from .db import (
    get_available_semesters,
    load_semester_courses_and_snapshots,
)

WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"]
MAX_PERIOD = 14

COMPOSITE_WEIGHT_DROP = 0.50
COMPOSITE_WEIGHT_CUMULATIVE = 0.35
COMPOSITE_WEIGHT_CHURN = 0.15
COMPOSITE_PRIOR_STRENGTH = 15.0
BENCHMARK_MIN_COURSES = 20
BENCHMARK_MIN_SAMPLE_PEAK = 5

_INSIGHTS_CACHE: dict[tuple[str, int, int], dict[str, Any]] = {}

GRADE_ORDER = ["一年級", "二年級", "三年級", "四年級", "五年級", "不分年級"]
SECTION_ORDER = ["甲班", "乙班", "丙班", "丁班", "戊班", "合班", "不分班"]
SPECIFIC_SECTIONS = {"甲班", "乙班", "丙班", "丁班", "戊班", "合班"}
COMMON_DEPARTMENTS = {
    "通識教育中心",
    "體育室",
    "軍訓室（國防教育）",
    "語言中心（全校共選）",
    "全校共同 / 跨系選修",
    "大一共同分級課程",
}
DIVISION_ORDER = [
    "四技日間部",
    "四技進修部",
    "產業四技",
    "二技日間部",
    "二技進修部",
    "二專日間部",
    "二專進修部",
    "碩士班",
    "碩專進修部",
    "博士班",
    "第三人生大學",
    "跨校選課",
]

_CN_TO_GRADE = {
    "一": "一年級",
    "二": "二年級",
    "三": "三年級",
    "四": "四年級",
    "五": "五年級",
    "1": "一年級",
    "2": "二年級",
    "3": "三年級",
    "4": "四年級",
    "5": "五年級",
}
_SEC_CHARS = {
    "甲": "甲班",
    "乙": "乙班",
    "丙": "丙班",
    "丁": "丁班",
    "戊": "戊班",
}

_DEPT_RULES: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"^合班\("), "跨班合班課程"),
    (re.compile(r"教育部AI聯盟|TAICA", re.I), "全校共同 / 跨系選修"),
    (re.compile(r"^(?:EA|EB|EC|ED|MA|MB|MC|MD)\d+$", re.I), "大一共同分級課程"),
    (re.compile(r"通識|^跨領域|明秀書院"), "通識教育中心"),
    (re.compile(r"體育|大三、大四選|大三大四選|特殊班大"), "體育室"),
    (re.compile(r"國防|軍訓"), "軍訓室（國防教育）"),
    (re.compile(r"語言全校共選|華語全校共選"), "語言中心（全校共選）"),
    (re.compile(r"專修部-|海清-"), "華語專修班"),
    (re.compile(r"智資碩"), "智慧製造與資訊應用碩士學位學程"),
    (re.compile(r"精密(?:產)?博"), "精密製造科技研究所"),
    (re.compile(r"電資博"), "前瞻電資科技研究所"),
    (re.compile(r"健管|樂活健|職四健"), "健康產業科技研發與管理系"),
    (re.compile(r"行流|四技流|四流|院二流|專二流|專流|行銷|配銷|專業選修\d|碩職專選\d|共同選修4"), "行銷與流通管理系"),
    (re.compile(r"資工|四訊|產攜訊|職四訊|產學四訊|產攜僑生四訊"), "資訊工程系"),
    (re.compile(r"資管|四資|產攜資|職四資|院二資|產攜僑生四資"), "資訊管理系"),
    (re.compile(r"電子|四子|產攜子|職四子|院二子|僑生四子|產攜僑生四子|夜四子"), "電子工程系"),
    (re.compile(r"電機|四電|產攜電|職四電|院二電|專二電|產學四電|夜四電"), "電機工程系"),
    (re.compile(r"機械|四機|產攜機|職四機|院二機|專二機|產學四機|^機-|夜四機"), "機械工程系"),
    (re.compile(r"化材|四化|產攜化|職四化|產學四化|夜四化"), "化工與材料工程系"),
    (re.compile(r"冷凍|冷碩|四冷|產攜冷|職四冷|院二冷|產學二冷|夜四冷"), "冷凍空調與能源系"),
    (re.compile(r"工管|四工|產攜工|職四工|院二工|專二工|夜四工"), "工業工程與管理系"),
    (re.compile(r"企管|四企|產攜企|職四企|夜四企"), "企業管理系"),
    (re.compile(r"景觀|四景|專二景|夜四景"), "景觀系"),
    (re.compile(r"應英|四英|職四英|二專英|夜四英"), "應用英語系"),
    (re.compile(r"文創|四文|夜四文"), "文化創意事業系"),
    (re.compile(r"四慧|產攜慧|職四慧|海青四慧"), "人工智慧應用工程系"),
    (re.compile(r"四智|產攜智|職四智|海青四智"), "智慧自動化工程系"),
]

# 先移除前導學制與科別簡稱，避免「四技」「職四」「產攜四」「院二」「專二」中的數字誤判為年級
_PREFIX_STRIP_RE = re.compile(
    r"^(?:\(新五專\)二專|產攜僑生四|僑生四|產學四|產學二|海青四|產攜四|產攜|職四技|職四|院二|專二|四技|夜四|日間部|專修部-|海清-|四|專)?"
    r"(?:行流|健管|資工|資管研|資管|電子|電機|機械|化材|冷凍|冷|工管|企管|景觀|文創|智資|精密產|精密|電資|樂活健|"
    r"訊|資|子|電訓|電|機訓|機|化|冷訓|工|企|流|景|健|英|文|慧|智)?"
    r"(?:夜職碩|日碩|碩專|碩職|碩|產博|博)?"
)


def _clean_dpt_name(dpt_name: str) -> str:
    """移除系所名稱中的前導代碼與英文翻譯後綴。"""
    cleaned = re.sub(r"^\([A-Za-z0-9]+\)", "", (dpt_name or "").strip()).strip()
    cleaned = re.split(
        r"\s+(?:Department|Institute|Ph\.D|Master|International|Chemical|Refrigeration|Electric|Landscape)\b",
        cleaned,
        maxsplit=1,
    )[0].strip()
    return cleaned


def parse_class_hierarchy(
    division_name: str,
    class_name: str,
    dpt_name: str = "",
    code: str = "",
) -> tuple[str, list[str], list[str]]:
    """將原始開課班級與系所字串解析為正規化 (科別, 年級清單, 班級清單)。"""
    cls = (class_name or "").strip()
    _ = (division_name or "").strip()
    if not cls:
        if code.strip().upper().startswith(("W", "TA")):
            return "全校共同 / 跨系選修", ["不分年級"], ["不分班"]
        dept = _clean_dpt_name(dpt_name) or "全校共同 / 跨系選修"
        return dept, ["不分年級"], ["不分班"]

    dept = ""
    for pat, name in _DEPT_RULES:
        if pat.search(cls):
            dept = name
            break
    if not dept:
        dept = _clean_dpt_name(dpt_name) or "全校共同 / 跨系選修"

    if re.match(r"^(?:EA|EB|EC|ED|MA|MB|MC|MD)\d+$", cls, re.I):
        return dept, ["一年級"], ["不分班"]
    if cls.startswith("合班("):
        inner = cls[3:].rstrip(")")
        gs: list[str] = []
        for m in re.finditer(r"[一二三四五](?=[甲乙丙丁戊])", inner):
            g = _CN_TO_GRADE[m.group(0)]
            if g not in gs:
                gs.append(g)
        gs = sorted(gs, key=GRADE_ORDER.index) if gs else ["不分年級"]
        return dept, gs, ["合班"]
    m_prod = re.match(r"^\d{3}[春秋]資工(\d)", cls)
    if m_prod:
        return dept, [_CN_TO_GRADE.get(m_prod.group(1), "不分年級")], ["不分班"]
    if re.search(r"國防|軍訓|語言全校共選|華語全校共選", cls):
        return dept, ["不分年級"], ["不分班"]
    if cls.startswith("專修部-") or cls.startswith("海清-"):
        secs = [sec_name for ch, sec_name in _SEC_CHARS.items() if f"_{ch}" in cls]
        return dept, ["不分年級"], secs or ["不分班"]
    if "特殊班大一" in cls:
        return dept, ["一年級"], ["不分班"]
    if "特殊班大二" in cls:
        return dept, ["二年級"], ["不分班"]
    if "大三、大四選" in cls or "大三大四選" in cls:
        return dept, ["三年級", "四年級"], ["不分班"]
    if cls == "海青四甲、產攜四甲":
        return dept, ["四年級"], ["甲班"]

    # 去除括號補充說明（如 (A班-單號)、(電商)、(共)）再依連接符號切分
    cleaned = re.sub(r"\([^)]*\)", " ", cls)
    cleaned = re.sub(r"（[^）]*）", " ", cleaned)
    parts = re.split(r"[+、,]+", cleaned)
    grades_set: set[str] = set()
    sections_set: set[str] = set()

    for part in parts:
        p = part.strip()
        if not p:
            continue
        tail = _PREFIX_STRIP_RE.sub("", p, count=1).strip()
        m_num_g = re.search(r"([1-5]+)年級", tail)
        if m_num_g:
            for ch in m_num_g.group(1):
                if ch in _CN_TO_GRADE:
                    grades_set.add(_CN_TO_GRADE[ch])
        else:
            for ch in re.findall(r"[一二三四五]", tail):
                grades_set.add(_CN_TO_GRADE[ch])
            m_phd = re.search(r"博\s*([1-5])", p)
            if m_phd:
                grades_set.add(_CN_TO_GRADE[m_phd.group(1)])

        for ch, sec_name in _SEC_CHARS.items():
            if ch in tail:
                sections_set.add(sec_name)

    grades = sorted(grades_set, key=GRADE_ORDER.index) if grades_set else ["不分年級"]
    sections = sorted(sections_set, key=SECTION_ORDER.index) if sections_set else ["不分班"]
    return dept, grades, sections


def build_class_hierarchy_options(items: list[dict[str, Any]]) -> dict[str, Any]:
    """依課程清單建立 學制 -> 科別 -> 年級 -> 班級 四層結構選項。"""
    div_rank = {d: i for i, d in enumerate(DIVISION_ORDER)}
    grade_rank = {g: i for i, g in enumerate(GRADE_ORDER)}
    sec_rank = {s: i for i, s in enumerate(SECTION_ORDER)}

    raw_tree: dict[str, dict[str, dict[str, set[str]]]] = defaultdict(
        lambda: defaultdict(lambda: defaultdict(set))
    )
    divs_set: set[str] = set()
    for item in items:
        dv = (item.get("division_name") or "").strip()
        dept = (item.get("department") or "").strip()
        grades = item.get("grades") or ["不分年級"]
        sections = item.get("sections") or ["不分班"]
        if not dv or not dept:
            continue
        divs_set.add(dv)
        for g in grades:
            for s in sections:
                raw_tree[dv][dept][g].add(s)

    divisions = sorted(divs_set, key=lambda d: (div_rank.get(d, 999), d))
    hierarchy: dict[str, dict[str, dict[str, list[str]]]] = {}
    for dv in divisions:
        dept_map = raw_tree[dv]
        hierarchy[dv] = {}
        for dept in sorted(dept_map.keys()):
            g_map = dept_map[dept]
            grade_out: dict[str, list[str]] = {}
            for g in sorted(g_map.keys(), key=lambda g: (grade_rank.get(g, 999), g)):
                sec_set = g_map[g]
                specific = [s for s in sec_set if s in SPECIFIC_SECTIONS]
                visible = specific if specific else list(sec_set)
                grade_out[g] = sorted(visible, key=lambda s: (sec_rank.get(s, 999), s))
            hierarchy[dv][dept] = grade_out

    return {"divisions": divisions, "hierarchy": hierarchy}

_SCHEDULE_TOKEN_RE = re.compile(
    r"([一二三四五六日])\s+([0-9A-Za-z]{1,2})(?:\s*[-~～]\s*([0-9A-Za-z]{1,2}))?"
)

_LETTER_PERIOD_MAP = {
    "A": 11,
    "B": 12,
    "C": 13,
    "D": 14,
}


def _parse_period_num(token: str) -> int | None:
    s = token.strip().upper()
    if s in _LETTER_PERIOD_MAP:
        return _LETTER_PERIOD_MAP[s]
    if s.isdigit():
        val = int(s)
        if 1 <= val <= MAX_PERIOD:
            return val
    return None


def parse_schedule_slots(schedule_raw: str) -> list[tuple[str, int]]:
    """將上課時間字串解析為 (星期, 節次) 清單。"""
    if not schedule_raw:
        return []
    slots: list[tuple[str, int]] = []
    seen: set[tuple[str, int]] = set()
    for m in _SCHEDULE_TOKEN_RE.finditer(schedule_raw):
        day = m.group(1)
        p_start = _parse_period_num(m.group(2))
        p_end = _parse_period_num(m.group(3)) if m.group(3) else p_start
        if p_start is None:
            continue
        if p_end is None or p_end < p_start:
            p_end = p_start
        for p in range(p_start, min(p_end, MAX_PERIOD) + 1):
            key = (day, p)
            if key not in seen:
                seen.add(key)
                slots.append(key)
    return slots


def classify_enrollment_status(
    *,
    registered: int,
    cap: int | None,
    lower_limit: int | None,
    fill_rate: float | None,
) -> str:
    """依人數上下限與選取率分類開課狀態。"""
    if cap is None or cap <= 0:
        return "zero" if registered == 0 else "unlimited"
    if registered > cap:
        return "over_enrolled"
    if registered == cap:
        return "full"
    if lower_limit is not None and lower_limit > 0 and registered < lower_limit:
        return "under_minimum"
    if registered == 0:
        return "zero"
    if fill_rate is not None and fill_rate >= 0.85:
        return "high_demand"
    return "normal"


def _compute_raw_composite_drop_rate(
    drop_rate: float | None,
    cumulative_drop_rate: float | None,
    churn_rate: float | None,
) -> float | None:
    """依固定權重 (50% 自高點、35% 累計、15% 換手截斷上限 100%) 計算原始綜合退選率。"""
    parts: list[tuple[float, float]] = []
    if drop_rate is not None:
        parts.append((COMPOSITE_WEIGHT_DROP, float(drop_rate)))
    if cumulative_drop_rate is not None:
        parts.append((COMPOSITE_WEIGHT_CUMULATIVE, float(cumulative_drop_rate)))
    if churn_rate is not None:
        parts.append((COMPOSITE_WEIGHT_CHURN, min(float(churn_rate), 1.0)))
    if not parts:
        return None
    total_weight = sum(w for w, _ in parts)
    weighted_sum = sum(w * v for w, v in parts)
    return round(weighted_sum / total_weight, 4)


def _apply_bayesian_shrinkage(
    raw_rate: float | None,
    sample_size: int | float,
    prior_rate: float | None,
    prior_strength: float = COMPOSITE_PRIOR_STRENGTH,
) -> float | None:
    """以先驗均值對小樣本比率進行貝氏平滑收縮。"""
    if raw_rate is None:
        return None
    if prior_rate is None:
        return round(float(raw_rate), 4)
    n = max(0.0, float(sample_size))
    return round(
        (n * float(raw_rate) + prior_strength * float(prior_rate)) / (n + prior_strength),
        4,
    )


def compute_semester_composite_prior(metrics: list[dict[str, Any]]) -> float | None:
    """計算單學期所有有效課程依高點人數加權之原始綜合退選率作為貝氏先驗均值。"""
    valid = [
        m
        for m in metrics
        if m.get("raw_composite_drop_rate") is not None and m.get("peak_registered", 0) > 0
    ]
    if not valid:
        return None
    total_peak = sum(int(m["peak_registered"]) for m in valid)
    if total_peak <= 0:
        return None
    return round(
        sum(int(m["peak_registered"]) * float(m["raw_composite_drop_rate"]) for m in valid)
        / total_peak,
        4,
    )


def apply_bayesian_composite_drop_rate(metrics: list[dict[str, Any]]) -> float | None:
    """為學期內每門課程計算並寫入經貝氏平滑後之綜合退選率，回傳學期先驗均值。"""
    prior = compute_semester_composite_prior(metrics)
    for m in metrics:
        if int(m.get("peak_registered") or 0) <= 0:
            m["composite_drop_rate"] = None
            continue
        m["composite_drop_rate"] = _apply_bayesian_shrinkage(
            m.get("raw_composite_drop_rate"),
            m.get("peak_registered", 0),
            prior,
        )
    return prior


def _compute_group_composite_drop_rate(
    items: list[dict[str, Any]],
    prior_rate: float | None,
) -> tuple[float | None, float | None]:
    """依高點人數加權彙總群組原始綜合退選率，並套用貝氏平滑，回傳 (raw, smoothed)。"""
    valid = [
        x
        for x in items
        if x.get("raw_composite_drop_rate") is not None and x.get("peak_registered", 0) > 0
    ]
    if not valid:
        return None, None
    total_peak = sum(int(x["peak_registered"]) for x in valid)
    if total_peak <= 0:
        return None, None
    raw_group = round(
        sum(int(x["peak_registered"]) * float(x["raw_composite_drop_rate"]) for x in valid)
        / total_peak,
        4,
    )
    smoothed = _apply_bayesian_shrinkage(raw_group, total_peak, prior_rate)
    return raw_group, smoothed


def compute_course_metrics(
    course: dict[str, Any],
    snapshots: list[dict[str, Any]],
) -> dict[str, Any]:
    """結合課程主檔與時間序列快照，計算選取率、退選率與流動指標。"""
    ordered = sorted(snapshots, key=lambda s: (s["captured_at"], s.get("id", 0)))
    snap_count = len(ordered)

    latest_snap = ordered[-1] if ordered else None
    registered = int(latest_snap["registered"]) if latest_snap else 0
    male = latest_snap.get("male") if latest_snap else None
    female = latest_snap.get("female") if latest_snap else None

    cap = latest_snap.get("cap") if latest_snap and latest_snap.get("cap") is not None else course.get("cap")
    lower_limit = (
        latest_snap.get("lower_limit")
        if latest_snap and latest_snap.get("lower_limit") is not None
        else course.get("lower_limit")
    )

    fill_rate: float | None = None
    remaining_seats: int | None = None
    over_enrolled_count = 0
    if cap is not None and cap > 0:
        fill_rate = round(registered / cap, 4)
        remaining_seats = cap - registered
        over_enrolled_count = max(0, registered - cap)

    under_minimum_deficit = 0
    if lower_limit is not None and lower_limit > 0 and registered < lower_limit:
        under_minimum_deficit = lower_limit - registered

    status = classify_enrollment_status(
        registered=registered,
        cap=cap,
        lower_limit=lower_limit,
        fill_rate=fill_rate,
    )

    male_ratio: float | None = None
    female_ratio: float | None = None
    if male is not None and female is not None and (male + female) > 0:
        total_mf = male + female
        male_ratio = round(male / total_mf, 4)
        female_ratio = round(female / total_mf, 4)

    initial_registered = int(ordered[0]["registered"]) if ordered else 0
    peak_registered = max((int(s["registered"]) for s in ordered), default=0)
    min_registered = min((int(s["registered"]) for s in ordered), default=0)
    net_change = registered - initial_registered
    last_delta = (
        int(ordered[-1]["registered"]) - int(ordered[-2]["registered"])
        if snap_count >= 2
        else 0
    )
    drop_from_peak = max(0, peak_registered - registered)

    drop_rate: float | None = None
    cumulative_adds = 0
    cumulative_drops = 0
    cumulative_drop_rate: float | None = None
    churn_rate: float | None = None

    if snap_count >= 2:
        for s1, s2 in zip(ordered, ordered[1:]):
            diff = int(s2["registered"]) - int(s1["registered"])
            if diff > 0:
                cumulative_adds += diff
            elif diff < 0:
                cumulative_drops += -diff

        if peak_registered > 0:
            drop_rate = round(drop_from_peak / peak_registered, 4)
            denom = cap if (cap is not None and cap > 0) else peak_registered
            if denom > 0:
                churn_rate = round((cumulative_adds + cumulative_drops) / denom, 4)

        total_ever = initial_registered + cumulative_adds
        if total_ever > 0:
            cumulative_drop_rate = round(cumulative_drops / total_ever, 4)

    raw_composite_drop_rate = (
        _compute_raw_composite_drop_rate(drop_rate, cumulative_drop_rate, churn_rate)
        if peak_registered > 0
        else None
    )

    department, grades, sections = parse_class_hierarchy(
        course.get("division_name", ""),
        course.get("class_name", ""),
        course.get("dpt_name", ""),
        code=course.get("code", ""),
    )

    return {
        "schyy": course["schyy"],
        "smt": course["smt"],
        "code": course["code"],
        "title_zh": course.get("title_zh", ""),
        "title_en": course.get("title_en", ""),
        "raw_title": course.get("raw_title", ""),
        "credits": course.get("credits"),
        "hours": course.get("hours"),
        "cap": cap,
        "lower_limit": lower_limit,
        "registered": registered,
        "male": male,
        "female": female,
        "male_ratio": male_ratio,
        "female_ratio": female_ratio,
        "teacher": course.get("teacher", ""),
        "course_type": course.get("course_type", ""),
        "class_name": course.get("class_name", ""),
        "department": department,
        "grades": grades,
        "sections": sections,
        "is_common": department in COMMON_DEPARTMENTS,
        "schedule_raw": course.get("schedule_raw", ""),
        "note": course.get("note", ""),
        "divis_code": course.get("divis_code", ""),
        "division_name": course.get("division_name", ""),
        "dptcd": course.get("dptcd", ""),
        "dpt_name": course.get("dpt_name", ""),
        "outline_url": course.get("outline_url", ""),
        "fill_rate": fill_rate,
        "remaining_seats": remaining_seats,
        "over_enrolled_count": over_enrolled_count,
        "under_minimum_deficit": under_minimum_deficit,
        "enrollment_status": status,
        "snapshot_count": snap_count,
        "initial_registered": initial_registered,
        "peak_registered": peak_registered,
        "min_registered": min_registered,
        "net_change": net_change,
        "last_delta": last_delta,
        "drop_from_peak": drop_from_peak,
        "drop_rate": drop_rate,
        "cumulative_adds": cumulative_adds,
        "cumulative_drops": cumulative_drops,
        "cumulative_drop_rate": cumulative_drop_rate,
        "churn_rate": churn_rate,
        "raw_composite_drop_rate": raw_composite_drop_rate,
        "composite_drop_rate": raw_composite_drop_rate,
        "latest_captured_at": latest_snap["captured_at"] if latest_snap else course.get("last_seen_at"),
    }


def _filter_course_metrics(
    items: list[dict[str, Any]],
    *,
    q: str = "",
    division: str = "",
    department: str = "",
    grade: str = "",
    section: str = "",
    include_common: bool = False,
    course_type: str = "",
    status: str = "",
    dptcd: str = "",
    class_name: str = "",
) -> list[dict[str, Any]]:
    q_norm = q.strip().lower()
    cls_q = class_name.strip()
    dept_q = department.strip()
    grade_q = grade.strip()
    section_q = section.strip()
    exact_cls = bool(cls_q) and any(
        (x.get("class_name") or "").strip() == cls_q for x in items
    )
    out: list[dict[str, Any]] = []
    for item in items:
        if division and item.get("division_name") != division:
            continue
        if course_type and item.get("course_type") != course_type:
            continue
        if status and item.get("enrollment_status") != status:
            continue
        if dptcd and item.get("dptcd") != dptcd:
            continue

        item_dept = item.get("department") or ""
        item_grades = item.get("grades") or []
        item_sections = item.get("sections") or []
        is_common_item = bool(item.get("is_common") or item_dept in COMMON_DEPARTMENTS)
        matched_as_common = bool(
            include_common
            and dept_q
            and dept_q not in COMMON_DEPARTMENTS
            and is_common_item
        )

        if dept_q and item_dept != dept_q and not matched_as_common:
            continue

        if grade_q:
            if matched_as_common:
                if grade_q not in item_grades and "不分年級" not in item_grades:
                    continue
            elif grade_q not in item_grades:
                continue

        if section_q and not matched_as_common:
            if section_q in SPECIFIC_SECTIONS:
                if section_q not in item_sections and "不分班" not in item_sections:
                    continue
            elif section_q not in item_sections:
                continue
        if cls_q:
            item_cls = (item.get("class_name") or "").strip()
            if exact_cls:
                if item_cls != cls_q:
                    continue
            elif cls_q.lower() not in item_cls.lower():
                continue
        if q_norm:
            haystack = " ".join(
                [
                    item.get("code", ""),
                    item.get("title_zh", ""),
                    item.get("title_en", ""),
                    item.get("teacher", ""),
                    item.get("class_name", ""),
                    item.get("department", ""),
                    item.get("note", ""),
                ]
            ).lower()
            if q_norm not in haystack:
                continue
        out.append(item)
    return out


def build_semester_metrics(
    db_path: str | Path | None,
    *,
    schyy: str,
    smt: str,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], dict[str, list[dict[str, Any]]]]:
    """載入並計算指定學期所有課程的指標。"""
    courses, snaps, runs = load_semester_courses_and_snapshots(
        db_path, schyy=schyy, smt=smt
    )
    snaps_by_code: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for s in snaps:
        snaps_by_code[s["code"]].append(s)

    metrics = [
        compute_course_metrics(c, snaps_by_code.get(c["code"], []))
        for c in courses
    ]
    apply_bayesian_composite_drop_rate(metrics)
    return metrics, runs, snaps_by_code


def compute_overview(
    db_path: str | Path | None,
    *,
    schyy: str,
    smt: str,
    division: str = "",
    department: str = "",
    grade: str = "",
    section: str = "",
    include_common: bool = False,
    course_type: str = "",
    class_name: str = "",
) -> dict[str, Any]:
    """計算單學期的總覽 KPI、分佈直方圖、分類統計與快照趨勢。"""
    all_metrics, runs, snaps_by_code = build_semester_metrics(
        db_path, schyy=schyy, smt=smt
    )
    prior_rate = compute_semester_composite_prior(all_metrics)
    metrics = _filter_course_metrics(
        all_metrics,
        division=division,
        department=department,
        grade=grade,
        section=section,
        include_common=include_common,
        course_type=course_type,
        class_name=class_name,
    )

    total_courses = len(metrics)
    capped = [m for m in metrics if m["cap"] is not None and m["cap"] > 0]
    fill_rates = [m["fill_rate"] for m in capped if m["fill_rate"] is not None]
    total_registered = sum(m["registered"] for m in metrics)
    total_capacity = sum(m["cap"] for m in capped)

    overall_fill_rate = (
        round(sum(m["registered"] for m in capped) / total_capacity, 4)
        if total_capacity > 0
        else None
    )
    avg_fill_rate = round(sum(fill_rates) / len(fill_rates), 4) if fill_rates else None
    med_fill_rate = round(median(fill_rates), 4) if fill_rates else None

    drop_rates = [
        m["drop_rate"]
        for m in metrics
        if m["drop_rate"] is not None and m["peak_registered"] >= 5
    ]
    avg_drop_rate = round(sum(drop_rates) / len(drop_rates), 4) if drop_rates else None
    raw_comp_drop, comp_drop = _compute_group_composite_drop_rate(metrics, prior_rate)

    over_enrolled_courses = sum(
        1 for m in metrics if m["enrollment_status"] == "over_enrolled"
    )
    full_courses = sum(
        1 for m in metrics if m["enrollment_status"] in ("full", "over_enrolled")
    )
    under_minimum_courses = sum(
        1 for m in metrics if m["enrollment_status"] == "under_minimum"
    )
    zero_courses = sum(1 for m in metrics if m["enrollment_status"] == "zero")

    # 滿班率直方圖
    buckets = [
        {"label": "0%", "count": 0},
        {"label": "1%-25%", "count": 0},
        {"label": "25%-50%", "count": 0},
        {"label": "50%-75%", "count": 0},
        {"label": "75%-99%", "count": 0},
        {"label": "100% 滿班", "count": 0},
        {"label": ">100% 超收", "count": 0},
        {"label": "無上限", "count": 0},
    ]
    for m in metrics:
        fr = m["fill_rate"]
        if fr is None:
            buckets[7]["count"] += 1
        elif fr == 0:
            buckets[0]["count"] += 1
        elif fr < 0.25:
            buckets[1]["count"] += 1
        elif fr < 0.50:
            buckets[2]["count"] += 1
        elif fr < 0.75:
            buckets[3]["count"] += 1
        elif fr < 1.0:
            buckets[4]["count"] += 1
        elif fr == 1.0:
            buckets[5]["count"] += 1
        else:
            buckets[6]["count"] += 1

    def _group_summary(key: str, default_label: str) -> list[dict[str, Any]]:
        groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for m in metrics:
            label = m.get(key) or default_label
            groups[label].append(m)
        rows: list[dict[str, Any]] = []
        for label, g in groups.items():
            g_cap = [x for x in g if x["cap"] is not None and x["cap"] > 0]
            g_frs = [x["fill_rate"] for x in g_cap if x["fill_rate"] is not None]
            g_drs = [
                x["drop_rate"]
                for x in g
                if x["drop_rate"] is not None and x["peak_registered"] >= 5
            ]
            g_raw_comp, g_comp = _compute_group_composite_drop_rate(g, prior_rate)
            rows.append(
                {
                    "name": label,
                    "course_count": len(g),
                    "total_registered": sum(x["registered"] for x in g),
                    "total_capacity": sum(x["cap"] for x in g_cap),
                    "avg_fill_rate": round(sum(g_frs) / len(g_frs), 4) if g_frs else None,
                    "full_count": sum(
                        1
                        for x in g
                        if x["enrollment_status"] in ("full", "over_enrolled")
                    ),
                    "avg_drop_rate": round(sum(g_drs) / len(g_drs), 4) if g_drs else None,
                    "composite_drop_rate": g_comp,
                    "raw_composite_drop_rate": g_raw_comp,
                }
            )
        rows.sort(key=lambda r: (-r["course_count"], -r["total_registered"]))
        return rows

    # 每次抓取時間點的校級趨勢
    allowed_codes = {m["code"] for m in metrics}
    run_snaps: dict[int, list[dict[str, Any]]] = defaultdict(list)
    for code, code_snaps in snaps_by_code.items():
        if code not in allowed_codes:
            continue
        for s in code_snaps:
            run_snaps[int(s["run_id"])].append(s)

    run_timeline: list[dict[str, Any]] = []
    prev_total: int | None = None
    for r in runs:
        rid = int(r["id"])
        rs = run_snaps.get(rid, [])
        if not rs:
            continue
        tot_reg = sum(int(s["registered"]) for s in rs)
        rs_cap = [s for s in rs if s.get("cap") is not None and s["cap"] > 0]
        frs = [int(s["registered"]) / int(s["cap"]) for s in rs_cap]
        delta = (tot_reg - prev_total) if prev_total is not None else 0
        prev_total = tot_reg
        run_timeline.append(
            {
                "run_id": rid,
                "captured_at": r.get("finished_at") or r["started_at"],
                "scope_type": r["scope_type"],
                "scope_value": r["scope_value"],
                "course_count": len(rs),
                "total_registered": tot_reg,
                "avg_fill_rate": round(sum(frs) / len(frs), 4) if frs else None,
                "delta_from_prev": delta,
            }
        )

    hierarchy_opts = build_class_hierarchy_options(all_metrics)
    all_course_types = sorted(
        {m["course_type"] for m in all_metrics if m.get("course_type")}
    )
    all_class_names = sorted(
        {m["class_name"].strip() for m in all_metrics if (m.get("class_name") or "").strip()}
    )
    division_classes_set: dict[str, set[str]] = defaultdict(set)
    for m in all_metrics:
        dv = m.get("division_name") or ""
        cn = (m.get("class_name") or "").strip()
        if dv and cn:
            division_classes_set[dv].add(cn)

    return {
        "schyy": schyy,
        "smt": smt,
        "kpis": {
            "total_courses": total_courses,
            "courses_with_cap": len(capped),
            "total_registered": total_registered,
            "total_capacity": total_capacity,
            "overall_fill_rate": overall_fill_rate,
            "avg_fill_rate": avg_fill_rate,
            "median_fill_rate": med_fill_rate,
            "over_enrolled_courses": over_enrolled_courses,
            "full_courses": full_courses,
            "under_minimum_courses": under_minimum_courses,
            "zero_courses": zero_courses,
            "snapshot_runs_count": len(runs),
            "avg_drop_rate": avg_drop_rate,
            "composite_drop_rate": comp_drop,
            "raw_composite_drop_rate": raw_comp_drop,
            "composite_drop_prior": prior_rate,
            "total_cumulative_adds": sum(m["cumulative_adds"] for m in metrics),
            "total_cumulative_drops": sum(m["cumulative_drops"] for m in metrics),
            "latest_captured_at": runs[-1].get("finished_at") or runs[-1]["started_at"]
            if runs
            else None,
        },
        "fill_rate_histogram": buckets,
        "by_course_type": _group_summary("course_type", "未標註"),
        "by_division": _group_summary("division_name", "其他/未分類"),
        "run_timeline": run_timeline,
        "filter_options": {
            "divisions": hierarchy_opts["divisions"],
            "hierarchy": hierarchy_opts["hierarchy"],
            "course_types": all_course_types,
            "class_names": all_class_names,
            "division_classes": {k: sorted(v) for k, v in division_classes_set.items()},
        },
    }


def query_courses(
    db_path: str | Path | None,
    *,
    schyy: str,
    smt: str,
    q: str = "",
    division: str = "",
    department: str = "",
    grade: str = "",
    section: str = "",
    include_common: bool = False,
    course_type: str = "",
    status: str = "",
    dptcd: str = "",
    class_name: str = "",
    sort_by: str = "fill_rate",
    sort_dir: str = "desc",
    page: int = 1,
    page_size: int = 50,
) -> dict[str, Any]:
    """搜尋、篩選、排序與分頁課程指標清單。"""
    all_metrics, _, _ = build_semester_metrics(db_path, schyy=schyy, smt=smt)
    filtered = _filter_course_metrics(
        all_metrics,
        q=q,
        division=division,
        department=department,
        grade=grade,
        section=section,
        include_common=include_common,
        course_type=course_type,
        status=status,
        dptcd=dptcd,
        class_name=class_name,
    )

    reverse = sort_dir.lower() != "asc"
    valid_keys = {
        "code",
        "title_zh",
        "registered",
        "cap",
        "fill_rate",
        "drop_rate",
        "cumulative_drop_rate",
        "churn_rate",
        "composite_drop_rate",
        "raw_composite_drop_rate",
        "teacher_composite_drop_rate",
        "net_change",
        "last_delta",
        "drop_from_peak",
        "credits",
    }
    key_name = sort_by if sort_by in valid_keys else "fill_rate"

    # 若跨學期洞察快取可用，先為每筆課程補上基準標籤與老師跨學期綜合退選率
    enriched_filtered = filtered
    obs_info: dict[str, Any] | None = None
    try:
        insights = get_cross_semester_insights(db_path)
        obs_info = insights["observations"].get(f"{schyy}-{smt}")
        benchmarks = insights["benchmarks"]
        teacher_map = insights["teacher_index"]
        enriched_filtered = [
            _enrich_course_with_insights(item, obs_info, benchmarks, teacher_map)
            for item in filtered
        ]
    except Exception:
        enriched_filtered = filtered

    # 先將 None 永遠排到最後；退選率排序另將極小樣本 (< BENCHMARK_MIN_SAMPLE_PEAK) 排於足量樣本之後
    non_null = [x for x in enriched_filtered if x.get(key_name) is not None]
    null_items = [x for x in enriched_filtered if x.get(key_name) is None]
    if key_name == "teacher_composite_drop_rate":
        sufficient = [
            x for x in non_null if int(x.get("teacher_effective_peak_registered") or 0) >= BENCHMARK_MIN_SAMPLE_PEAK
        ]
        low_sample = [
            x for x in non_null if int(x.get("teacher_effective_peak_registered") or 0) < BENCHMARK_MIN_SAMPLE_PEAK
        ]
        sufficient.sort(key=lambda x: x[key_name], reverse=reverse)
        low_sample.sort(key=lambda x: x[key_name], reverse=reverse)
        ordered = sufficient + low_sample + null_items
    elif key_name == "composite_drop_rate":
        sufficient = [x for x in non_null if int(x.get("peak_registered") or 0) >= BENCHMARK_MIN_SAMPLE_PEAK]
        low_sample = [x for x in non_null if int(x.get("peak_registered") or 0) < BENCHMARK_MIN_SAMPLE_PEAK]
        sufficient.sort(key=lambda x: x[key_name], reverse=reverse)
        low_sample.sort(key=lambda x: x[key_name], reverse=reverse)
        ordered = sufficient + low_sample + null_items
    else:
        non_null.sort(key=lambda x: x[key_name], reverse=reverse)
        ordered = non_null + null_items

    total = len(ordered)
    page_size = max(1, min(500, int(page_size)))
    total_pages = max(1, (total + page_size - 1) // page_size)
    page = max(1, min(total_pages, int(page)))
    start = (page - 1) * page_size
    end = start + page_size

    return {
        "items": ordered[start:end],
        "total": total,
        "page": page,
        "page_size": page_size,
        "total_pages": total_pages,
        "semester_observation": obs_info,
    }


def get_course_history(
    db_path: str | Path | None,
    *,
    schyy: str,
    smt: str,
    code: str,
) -> dict[str, Any] | None:
    """取得單一課程完整指標與所有歷史快照點。"""
    metrics_list, _, snaps_by_code = build_semester_metrics(
        db_path, schyy=schyy, smt=smt
    )
    metrics = next((m for m in metrics_list if m["code"] == code), None)
    if metrics is None:
        return None
    course_snaps = sorted(
        snaps_by_code.get(code, []),
        key=lambda s: (s["captured_at"], s.get("id", 0)),
    )
    return {
        "course": metrics,
        "history": [
            {
                "run_id": s["run_id"],
                "captured_at": s["captured_at"],
                "registered": s["registered"],
                "male": s["male"],
                "female": s["female"],
                "cap": s["cap"],
                "lower_limit": s["lower_limit"],
                "fill_rate": round(s["registered"] / s["cap"], 4)
                if s.get("cap") and s["cap"] > 0
                else None,
            }
            for s in course_snaps
        ],
    }


def compute_rankings(
    db_path: str | Path | None,
    *,
    schyy: str,
    smt: str,
    limit: int = 25,
) -> dict[str, Any]:
    """產生各類熱門、退選、換手、超收、停開風險與教師排行榜。"""
    metrics, _, _ = build_semester_metrics(db_path, schyy=schyy, smt=smt)
    prior_rate = compute_semester_composite_prior(metrics)
    limit = max(5, min(100, int(limit)))

    most_over_enrolled = sorted(
        [m for m in metrics if m["fill_rate"] is not None and m["fill_rate"] >= 1.0],
        key=lambda m: (
            -(m["over_enrolled_count"]),
            -(m["fill_rate"] or 0.0),
            -m["registered"],
        ),
    )[:limit]

    most_popular = sorted(
        metrics,
        key=lambda m: (-m["registered"], -(m["fill_rate"] or 0.0)),
    )[:limit]

    highest_composite_drop_rate = sorted(
        [
            m
            for m in metrics
            if m["composite_drop_rate"] is not None
            and (m.get("raw_composite_drop_rate") or 0.0) > 0
        ],
        key=lambda m: (
            -(m["composite_drop_rate"] or 0.0),
            -m["drop_from_peak"],
            -m["peak_registered"],
        ),
    )[:limit]

    highest_drop_rate = sorted(
        [
            m
            for m in metrics
            if m["drop_rate"] is not None
            and m["drop_rate"] > 0
            and m["peak_registered"] >= 5
        ],
        key=lambda m: (-(m["drop_rate"] or 0.0), -m["drop_from_peak"]),
    )[:limit]

    highest_churn = sorted(
        [m for m in metrics if m["churn_rate"] is not None and m["churn_rate"] > 0],
        key=lambda m: (-(m["churn_rate"] or 0.0), -(m["cumulative_adds"] + m["cumulative_drops"])),
    )[:limit]

    latest_movers_up = sorted(
        [m for m in metrics if m["last_delta"] > 0],
        key=lambda m: (-m["last_delta"], -m["registered"]),
    )[:limit]

    latest_movers_down = sorted(
        [m for m in metrics if m["last_delta"] < 0],
        key=lambda m: (m["last_delta"], -m["peak_registered"]),
    )[:limit]

    under_minimum_risk = sorted(
        [m for m in metrics if m["enrollment_status"] == "under_minimum"],
        key=lambda m: (-m["under_minimum_deficit"], m["registered"]),
    )[:limit]

    # 教師彙總
    by_teacher: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for m in metrics:
        for name in _split_teachers(m.get("teacher", "")):
            by_teacher[name].append(m)

    teacher_rows: list[dict[str, Any]] = []
    for name, items in by_teacher.items():
        frs = [x["fill_rate"] for x in items if x["fill_rate"] is not None]
        drs = [
            x["drop_rate"]
            for x in items
            if x["drop_rate"] is not None and x["peak_registered"] >= 5
        ]
        t_raw_comp, t_comp = _compute_group_composite_drop_rate(items, prior_rate)
        teacher_rows.append(
            {
                "teacher": name,
                "course_count": len(items),
                "total_registered": sum(x["registered"] for x in items),
                "avg_fill_rate": round(sum(frs) / len(frs), 4) if frs else None,
                "avg_drop_rate": round(sum(drs) / len(drs), 4) if drs else None,
                "composite_drop_rate": t_comp,
                "raw_composite_drop_rate": t_raw_comp,
                "over_enrolled_count": sum(
                    1 for x in items if x["enrollment_status"] == "over_enrolled"
                ),
            }
        )
    teacher_rows.sort(key=lambda r: (-r["total_registered"], -r["course_count"]))

    return {
        "schyy": schyy,
        "smt": smt,
        "most_over_enrolled": most_over_enrolled,
        "most_popular": most_popular,
        "highest_composite_drop_rate": highest_composite_drop_rate,
        "highest_drop_rate": highest_drop_rate,
        "highest_churn": highest_churn,
        "latest_movers_up": latest_movers_up,
        "latest_movers_down": latest_movers_down,
        "under_minimum_risk": under_minimum_risk,
        "top_teachers": teacher_rows[:limit],
    }


def _split_teachers(raw_teacher: str) -> list[str]:
    """將可能含多位教師的字串拆分為清理後的教師名單。"""
    text = (raw_teacher or "").strip()
    if not text:
        return []
    return [t.strip() for t in re.split(r"[,、/]+", text) if t.strip()]


def _summarize_drop_group(
    items: list[dict[str, Any]],
    *,
    prior_rate: float | None = None,
) -> dict[str, Any]:
    """彙總同組單學期課程之選取與退選數據。"""
    capped = [x for x in items if x["cap"] is not None and x["cap"] > 0]
    frs = [x["fill_rate"] for x in capped if x["fill_rate"] is not None]
    multi = [x for x in items if x["snapshot_count"] >= 2]

    total_registered = sum(x["registered"] for x in items)
    total_cap = sum(x["cap"] for x in capped)
    total_initial = sum(x["initial_registered"] for x in items)
    total_peak = sum(x["peak_registered"] for x in items)

    multi_peak = sum(x["peak_registered"] for x in multi)
    multi_drop = sum(x["drop_from_peak"] for x in multi)
    multi_initial = sum(x["initial_registered"] for x in multi)
    multi_adds = sum(x["cumulative_adds"] for x in multi)
    multi_drops = sum(x["cumulative_drops"] for x in multi)
    multi_cap = sum(
        x["cap"] if (x["cap"] is not None and x["cap"] > 0) else x["peak_registered"]
        for x in multi
    )

    drop_rate = round(multi_drop / multi_peak, 4) if (multi and multi_peak > 0) else None
    total_ever = multi_initial + multi_adds
    cumulative_drop_rate = (
        round(multi_drops / total_ever, 4) if (multi and total_ever > 0) else None
    )
    churn_rate = (
        round((multi_adds + multi_drops) / multi_cap, 4)
        if (multi and multi_cap > 0)
        else None
    )
    raw_composite_drop_rate, composite_drop_rate = _compute_group_composite_drop_rate(
        items, prior_rate
    )

    return {
        "course_count": len(items),
        "total_cap": total_cap,
        "total_initial_registered": total_initial,
        "total_peak_registered": total_peak,
        "total_registered": total_registered,
        "drop_from_peak": multi_drop if multi else 0,
        "drop_rate": drop_rate,
        "cumulative_adds": multi_adds,
        "cumulative_drops": multi_drops,
        "cumulative_drop_rate": cumulative_drop_rate,
        "churn_rate": churn_rate,
        "raw_composite_drop_rate": raw_composite_drop_rate,
        "composite_drop_rate": composite_drop_rate,
        "avg_fill_rate": round(sum(frs) / len(frs), 4) if frs else None,
        "max_snapshot_count": max((x["snapshot_count"] for x in items), default=0),
    }


def compute_drop_analysis(
    db_path: str | Path | None,
    *,
    schyy: str,
    smt: str,
    subject: str = "",
    teacher: str = "",
    division: str = "",
    department: str = "",
    grade: str = "",
    section: str = "",
    include_common: bool = False,
    class_name: str = "",
) -> dict[str, Any]:
    """針對單一學期內課程，依學制、科別、年級、班級、科目與老師篩選並計算退選率與趨勢。"""
    metrics, runs, snaps_by_code = build_semester_metrics(
        db_path, schyy=schyy, smt=smt
    )
    prior_rate = compute_semester_composite_prior(metrics)
    hierarchy_opts = build_class_hierarchy_options(metrics)
    all_class_names = sorted(
        {m["class_name"].strip() for m in metrics if (m.get("class_name") or "").strip()}
    )
    division_classes_set: dict[str, set[str]] = defaultdict(set)
    for m in metrics:
        dv = m.get("division_name") or ""
        cn = (m.get("class_name") or "").strip()
        if dv and cn:
            division_classes_set[dv].add(cn)

    base_metrics = _filter_course_metrics(
        metrics,
        division=division,
        department=department,
        grade=grade,
        section=section,
        include_common=include_common,
        class_name=class_name,
    )

    all_subjects_set: set[str] = set()
    all_teachers_set: set[str] = set()
    subj_to_teachers: dict[str, set[str]] = defaultdict(set)
    teacher_to_subjects: dict[str, set[str]] = defaultdict(set)

    for m in base_metrics:
        subj = (m.get("title_zh") or "").strip()
        if subj:
            all_subjects_set.add(subj)
        teachers_list = _split_teachers(m.get("teacher", ""))
        for t in teachers_list:
            all_teachers_set.add(t)
            if subj:
                subj_to_teachers[subj].add(t)
                teacher_to_subjects[t].add(subj)

    subj_q = subject.strip()
    tch_q = teacher.strip()
    exact_subj = subj_q in all_subjects_set

    filtered: list[dict[str, Any]] = []
    for m in base_metrics:
        m_subj = (m.get("title_zh") or "").strip()
        m_teachers = _split_teachers(m.get("teacher", ""))
        if subj_q:
            if exact_subj:
                if m_subj != subj_q:
                    continue
            elif subj_q.lower() not in m_subj.lower():
                continue
        if tch_q:
            if tch_q not in m_teachers and tch_q.lower() not in (m.get("teacher") or "").lower():
                continue
        filtered.append(m)

    summary = _summarize_drop_group(filtered, prior_rate=prior_rate)
    summary["snapshot_runs_count"] = len(runs)

    # 依（科目, 授課教師）分組彙總
    grouped: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    for m in filtered:
        key = (
            (m.get("title_zh") or m.get("raw_title") or "").strip(),
            (m.get("teacher") or "未標註教師").strip(),
        )
        grouped[key].append(m)

    group_rows: list[dict[str, Any]] = []
    for (g_subj, g_tch), items in grouped.items():
        agg = _summarize_drop_group(items, prior_rate=prior_rate)
        group_rows.append(
            {
                "subject": g_subj,
                "teacher": g_tch,
                "course_codes": [x["code"] for x in items],
                **agg,
            }
        )

    group_rows.sort(
        key=lambda r: (
            0 if r["composite_drop_rate"] is not None else 1,
            -(r["composite_drop_rate"] or 0.0),
            -(r["drop_rate"] or 0.0),
            -r["drop_from_peak"],
            -r["total_registered"],
        )
    )

    filtered_sorted = sorted(
        filtered,
        key=lambda m: (
            0 if m["composite_drop_rate"] is not None else 1,
            -(m["composite_drop_rate"] or 0.0),
            -(m["drop_rate"] or 0.0),
            -m["drop_from_peak"],
            -m["registered"],
        ),
    )

    # 符合條件課程在該學期各次快照的總人數時間線
    allowed_codes = {m["code"] for m in filtered}
    run_snaps: dict[int, list[dict[str, Any]]] = defaultdict(list)
    for code in allowed_codes:
        for s in snaps_by_code.get(code, []):
            run_snaps[int(s["run_id"])].append(s)

    timeline: list[dict[str, Any]] = []
    prev_tot: int | None = None
    for r in runs:
        rid = int(r["id"])
        rs = run_snaps.get(rid, [])
        if not rs:
            continue
        tot_reg = sum(int(s["registered"]) for s in rs)
        delta = (tot_reg - prev_tot) if prev_tot is not None else 0
        prev_tot = tot_reg
        timeline.append(
            {
                "run_id": rid,
                "captured_at": r.get("finished_at") or r["started_at"],
                "course_count": len(rs),
                "total_registered": tot_reg,
                "delta_from_prev": delta,
            }
        )

    return {
        "schyy": schyy,
        "smt": smt,
        "selected_subject": subj_q,
        "selected_teacher": tch_q,
        "selected_division": division.strip(),
        "selected_department": department.strip(),
        "selected_grade": grade.strip(),
        "selected_section": section.strip(),
        "selected_include_common": bool(include_common),
        "selected_class_name": class_name.strip(),
        "options": {
            "subjects": sorted(all_subjects_set),
            "teachers": sorted(all_teachers_set),
            "divisions": hierarchy_opts["divisions"],
            "hierarchy": hierarchy_opts["hierarchy"],
            "class_names": all_class_names,
            "division_classes": {k: sorted(v) for k, v in division_classes_set.items()},
            "subject_teachers": {k: sorted(v) for k, v in subj_to_teachers.items()},
            "teacher_subjects": {k: sorted(v) for k, v in teacher_to_subjects.items()},
        },
        "summary": summary,
        "groups": group_rows[:200],
        "courses": filtered_sorted[:200],
        "timeline": timeline,
    }


def compute_heatmap(
    db_path: str | Path | None,
    *,
    schyy: str,
    smt: str,
    division: str = "",
    department: str = "",
    grade: str = "",
    section: str = "",
    include_common: bool = False,
    course_type: str = "",
    class_name: str = "",
) -> dict[str, Any]:
    """建立 7 (星期一~日) x 14 (第1~14節) 的上課時段熱力矩陣。"""
    metrics, _, _ = build_semester_metrics(db_path, schyy=schyy, smt=smt)
    filtered = _filter_course_metrics(
        metrics,
        division=division,
        department=department,
        grade=grade,
        section=section,
        include_common=include_common,
        course_type=course_type,
        class_name=class_name,
    )

    grid_items: dict[tuple[str, int], list[dict[str, Any]]] = defaultdict(list)
    for m in filtered:
        slots = parse_schedule_slots(m.get("schedule_raw", ""))
        for slot in slots:
            grid_items[slot].append(m)

    cells: list[dict[str, Any]] = []
    max_course_count = 0
    max_registered = 0
    for day in WEEKDAYS:
        for period in range(1, MAX_PERIOD + 1):
            items = grid_items.get((day, period), [])
            c_count = len(items)
            tot_reg = sum(x["registered"] for x in items)
            frs = [x["fill_rate"] for x in items if x["fill_rate"] is not None]
            avg_fr = round(sum(frs) / len(frs), 4) if frs else None
            max_course_count = max(max_course_count, c_count)
            max_registered = max(max_registered, tot_reg)
            top_samples = sorted(items, key=lambda x: -x["registered"])[:5]
            cells.append(
                {
                    "day": day,
                    "period": period,
                    "course_count": c_count,
                    "total_registered": tot_reg,
                    "avg_fill_rate": avg_fr,
                    "sample_courses": [
                        {
                            "code": s["code"],
                            "title_zh": s["title_zh"],
                            "registered": s["registered"],
                            "cap": s["cap"],
                        }
                        for s in top_samples
                    ],
                }
            )

    return {
        "schyy": schyy,
        "smt": smt,
        "days": WEEKDAYS,
        "periods": list(range(1, MAX_PERIOD + 1)),
        "max_course_count": max_course_count,
        "max_registered": max_registered,
        "cells": cells,
    }


def compute_historical_trends(
    db_path: str | Path | None,
    *,
    keyword: str = "",
    teacher: str = "",
) -> dict[str, Any]:
    """跨學年度/學期的全校對比與特定課程/教師歷年趨勢。"""
    semesters = get_available_semesters(db_path)
    # 依學年度/學期升冪排序以利時間軸繪圖
    semesters_asc = sorted(
        semesters, key=lambda s: (int(s["schyy"]), int(s["smt"]))
    )

    semester_summaries: list[dict[str, Any]] = []
    matched_records: list[dict[str, Any]] = []
    kw = keyword.strip().lower()
    tch = teacher.strip().lower()

    for sem in semesters_asc:
        schyy = sem["schyy"]
        smt = sem["smt"]
        metrics, runs, _ = build_semester_metrics(db_path, schyy=schyy, smt=smt)
        capped = [m for m in metrics if m["cap"] is not None and m["cap"] > 0]
        frs = [m["fill_rate"] for m in capped if m["fill_rate"] is not None]
        drs = [
            m["drop_rate"]
            for m in metrics
            if m["drop_rate"] is not None and m["peak_registered"] >= 5
        ]
        prior_rate = compute_semester_composite_prior(metrics)
        semester_summaries.append(
            {
                "schyy": schyy,
                "smt": smt,
                "label": f"{schyy}-{smt}",
                "course_count": len(metrics),
                "total_registered": sum(m["registered"] for m in metrics),
                "total_capacity": sum(m["cap"] for m in capped),
                "avg_fill_rate": round(sum(frs) / len(frs), 4) if frs else None,
                "avg_drop_rate": round(sum(drs) / len(drs), 4) if drs else None,
                "composite_drop_rate": prior_rate,
                "over_enrolled_count": sum(
                    1 for m in metrics if m["enrollment_status"] == "over_enrolled"
                ),
                "under_minimum_count": sum(
                    1 for m in metrics if m["enrollment_status"] == "under_minimum"
                ),
                "run_count": len(runs),
            }
        )

        if kw or tch:
            for m in metrics:
                if kw:
                    hay = f"{m['code']} {m['title_zh']} {m['title_en']}".lower()
                    if kw not in hay:
                        continue
                if tch and tch not in (m.get("teacher") or "").lower():
                    continue
                matched_records.append(m)

    return {
        "semester_summaries": semester_summaries,
        "matched_records": matched_records[:300],
    }


def _mean_or_none(values: list[float | int | None]) -> float | None:
    clean = [float(v) for v in values if v is not None]
    if not clean:
        return None
    return round(sum(clean) / len(clean), 4)


def _diff_or_none(a: float | int | None, b: float | int | None, digits: int = 4) -> float | None:
    if a is None or b is None:
        return None
    return round(float(a) - float(b), digits)


def compute_semester_comparison(
    db_path: str | Path | None,
    *,
    base_schyy: str,
    base_smt: str,
    compare_semesters: list[tuple[str, str]] | None = None,
    subject: str = "",
    teacher: str = "",
) -> dict[str, Any]:
    """對比基準單一學期與多學期平均（支援科目與老師篩選，各學期退選率獨立計算）。"""
    semesters = get_available_semesters(db_path)
    semesters_asc = sorted(
        semesters, key=lambda s: (int(s["schyy"]), int(s["smt"]))
    )

    sem_data: dict[tuple[str, str], tuple[list[dict[str, Any]], list[dict[str, Any]]]] = {}
    sem_prior: dict[tuple[str, str], float | None] = {}
    all_subjects_set: set[str] = set()
    all_teachers_set: set[str] = set()
    subj_to_teachers: dict[str, set[str]] = defaultdict(set)
    teacher_to_subjects: dict[str, set[str]] = defaultdict(set)

    for sem in semesters_asc:
        key = (sem["schyy"], sem["smt"])
        metrics, runs, _ = build_semester_metrics(db_path, schyy=sem["schyy"], smt=sem["smt"])
        sem_data[key] = (metrics, runs)
        sem_prior[key] = compute_semester_composite_prior(metrics)
        for m in metrics:
            subj = (m.get("title_zh") or "").strip()
            if subj:
                all_subjects_set.add(subj)
            for t in _split_teachers(m.get("teacher", "")):
                all_teachers_set.add(t)
                if subj:
                    subj_to_teachers[subj].add(t)
                    teacher_to_subjects[t].add(subj)

    subj_q = subject.strip()
    tch_q = teacher.strip()
    exact_subj = subj_q in all_subjects_set

    def _filter_sem(metrics: list[dict[str, Any]]) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for m in metrics:
            m_subj = (m.get("title_zh") or "").strip()
            m_teachers = _split_teachers(m.get("teacher", ""))
            if subj_q:
                if exact_subj:
                    if m_subj != subj_q:
                        continue
                elif subj_q.lower() not in m_subj.lower():
                    continue
            if tch_q:
                if tch_q not in m_teachers and tch_q.lower() not in (m.get("teacher") or "").lower():
                    continue
            out.append(m)
        return out

    def _summarize_sem(key: tuple[str, str], is_base: bool) -> dict[str, Any]:
        metrics, runs = sem_data.get(key, ([], []))
        filtered = _filter_sem(metrics)
        agg = _summarize_drop_group(filtered, prior_rate=sem_prior.get(key))
        overall_fill = (
            round(
                sum(x["registered"] for x in filtered if x["cap"] is not None and x["cap"] > 0)
                / agg["total_cap"],
                4,
            )
            if agg["total_cap"] > 0
            else None
        )
        return {
            "schyy": key[0],
            "smt": key[1],
            "label": f"{key[0]}-{key[1]}",
            "is_base": is_base,
            "course_count": agg["course_count"],
            "total_registered": agg["total_registered"],
            "total_cap": agg["total_cap"],
            "total_peak_registered": agg["total_peak_registered"],
            "overall_fill_rate": overall_fill,
            "avg_fill_rate": agg["avg_fill_rate"],
            "drop_from_peak": agg["drop_from_peak"],
            "drop_rate": agg["drop_rate"],
            "cumulative_adds": agg["cumulative_adds"],
            "cumulative_drops": agg["cumulative_drops"],
            "cumulative_drop_rate": agg["cumulative_drop_rate"],
            "churn_rate": agg["churn_rate"],
            "raw_composite_drop_rate": agg["raw_composite_drop_rate"],
            "composite_drop_rate": agg["composite_drop_rate"],
            "over_enrolled_count": sum(
                1 for x in filtered if x["enrollment_status"] == "over_enrolled"
            ),
            "under_minimum_count": sum(
                1 for x in filtered if x["enrollment_status"] == "under_minimum"
            ),
            "snapshot_runs_count": len(runs),
            "_filtered_courses": filtered,
        }

    base_key = (base_schyy, base_smt)
    available_keys = [(s["schyy"], s["smt"]) for s in semesters_asc]
    if compare_semesters is None:
        compare_keys = [k for k in available_keys if k != base_key]
    else:
        seen_k: set[tuple[str, str]] = set()
        compare_keys = []
        for k in compare_semesters:
            if k != base_key and k in sem_data and k not in seen_k:
                seen_k.add(k)
                compare_keys.append(k)

    base_raw = _summarize_sem(base_key, True)
    compare_raw_list = [_summarize_sem(k, False) for k in compare_keys]

    matched_courses: list[dict[str, Any]] = []
    for item in [base_raw] + compare_raw_list:
        matched_courses.extend(item.pop("_filtered_courses"))

    matched_courses.sort(
        key=lambda m: (-int(m["schyy"]), -int(m["smt"]), -(m["fill_rate"] or 0.0), m["code"])
    )

    per_semester = sorted(
        [base_raw] + compare_raw_list,
        key=lambda x: (int(x["schyy"]), int(x["smt"])),
    )

    multi_avg: dict[str, Any] | None = None
    deltas: dict[str, Any] | None = None
    if compare_raw_list:
        avg_reg = _mean_or_none([x["total_registered"] for x in compare_raw_list])
        avg_cnt = _mean_or_none([x["course_count"] for x in compare_raw_list])
        avg_cap = _mean_or_none([x["total_cap"] for x in compare_raw_list])
        avg_fill = _mean_or_none([x["avg_fill_rate"] for x in compare_raw_list])
        avg_overall_fill = _mean_or_none([x["overall_fill_rate"] for x in compare_raw_list])
        avg_drop = _mean_or_none([x["drop_rate"] for x in compare_raw_list])
        avg_cum_drop = _mean_or_none([x["cumulative_drop_rate"] for x in compare_raw_list])
        avg_comp_drop = _mean_or_none([x["composite_drop_rate"] for x in compare_raw_list])
        avg_churn = _mean_or_none([x["churn_rate"] for x in compare_raw_list])
        avg_over = _mean_or_none([x["over_enrolled_count"] for x in compare_raw_list])
        avg_under = _mean_or_none([x["under_minimum_count"] for x in compare_raw_list])

        multi_avg = {
            "semester_count": len(compare_raw_list),
            "labels": [x["label"] for x in compare_raw_list],
            "avg_course_count": round(avg_cnt, 1) if avg_cnt is not None else 0.0,
            "avg_total_registered": round(avg_reg, 1) if avg_reg is not None else 0.0,
            "avg_total_cap": round(avg_cap, 1) if avg_cap is not None else 0.0,
            "avg_overall_fill_rate": avg_overall_fill,
            "avg_fill_rate": avg_fill,
            "avg_drop_rate": avg_drop,
            "avg_cumulative_drop_rate": avg_cum_drop,
            "avg_composite_drop_rate": avg_comp_drop,
            "avg_churn_rate": avg_churn,
            "avg_over_enrolled_count": round(avg_over, 1) if avg_over is not None else 0.0,
            "avg_under_minimum_count": round(avg_under, 1) if avg_under is not None else 0.0,
        }

        reg_diff = _diff_or_none(base_raw["total_registered"], avg_reg, 1)
        reg_pct = (
            round(reg_diff / avg_reg, 4)
            if (reg_diff is not None and avg_reg is not None and avg_reg > 0)
            else None
        )
        deltas = {
            "course_count_diff": _diff_or_none(base_raw["course_count"], avg_cnt, 1),
            "registered_diff": reg_diff,
            "registered_pct_change": reg_pct,
            "fill_rate_diff": _diff_or_none(base_raw["avg_fill_rate"], avg_fill, 4),
            "drop_rate_diff": _diff_or_none(base_raw["drop_rate"], avg_drop, 4),
            "cumulative_drop_rate_diff": _diff_or_none(
                base_raw["cumulative_drop_rate"], avg_cum_drop, 4
            ),
            "composite_drop_rate_diff": _diff_or_none(
                base_raw["composite_drop_rate"], avg_comp_drop, 4
            ),
            "churn_rate_diff": _diff_or_none(base_raw["churn_rate"], avg_churn, 4),
            "over_enrolled_diff": _diff_or_none(base_raw["over_enrolled_count"], avg_over, 1),
            "under_minimum_diff": _diff_or_none(base_raw["under_minimum_count"], avg_under, 1),
        }

    return {
        "base_schyy": base_schyy,
        "base_smt": base_smt,
        "selected_compare_labels": [x["label"] for x in compare_raw_list],
        "selected_subject": subj_q,
        "selected_teacher": tch_q,
        "available_semesters": [
            {
                "schyy": s["schyy"],
                "smt": s["smt"],
                "label": f"{s['schyy']}-{s['smt']}",
                "course_count": s["course_count"],
                "run_count": s["run_count"],
            }
            for s in semesters_asc
        ],
        "options": {
            "subjects": sorted(all_subjects_set),
            "teachers": sorted(all_teachers_set),
            "subject_teachers": {k: sorted(v) for k, v in subj_to_teachers.items()},
            "teacher_subjects": {k: sorted(v) for k, v in teacher_to_subjects.items()},
        },
        "base": base_raw,
        "multi_avg": multi_avg,
        "deltas": deltas,
        "per_semester": per_semester,
        "matched_courses": matched_courses[:300],
    }


def export_courses_csv(
    db_path: str | Path | None,
    *,
    schyy: str,
    smt: str,
    q: str = "",
    division: str = "",
    department: str = "",
    grade: str = "",
    section: str = "",
    include_common: bool = False,
    course_type: str = "",
    status: str = "",
    class_name: str = "",
) -> bytes:
    """匯出指定學期課程與計算指標為含 UTF-8 BOM 的 CSV 位元組。"""
    metrics, _, _ = build_semester_metrics(db_path, schyy=schyy, smt=smt)
    filtered = _filter_course_metrics(
        metrics,
        q=q,
        division=division,
        department=department,
        grade=grade,
        section=section,
        include_common=include_common,
        course_type=course_type,
        status=status,
        class_name=class_name,
    )

    headers = [
        "學年度",
        "學期",
        "選課代碼",
        "中文課名",
        "英文課名",
        "學制",
        "系所代碼",
        "系所名稱",
        "修別",
        "學分",
        "學時",
        "開課班級",
        "教師",
        "上課時間",
        "人數上限",
        "人數下限",
        "最新已選人數",
        "男生",
        "女生",
        "選取率(滿班率)",
        "剩餘名額",
        "超收人數",
        "狀態",
        "快照次數",
        "初始人數",
        "最高人數",
        "自高點退選人數",
        "自高點退選率",
        "累計加選人次",
        "累計退選人次",
        "累計退選率",
        "換手流動率",
        "綜合退選率",
        "原始綜合退選率",
        "最新快照時間",
        "備註",
    ]

    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(headers)
    for m in filtered:
        writer.writerow(
            [
                m["schyy"],
                m["smt"],
                m["code"],
                m["title_zh"],
                m["title_en"],
                m["division_name"],
                m["dptcd"],
                m["dpt_name"],
                m["course_type"],
                m["credits"] if m["credits"] is not None else "",
                m["hours"] if m["hours"] is not None else "",
                m["class_name"],
                m["teacher"],
                m["schedule_raw"],
                m["cap"] if m["cap"] is not None else "",
                m["lower_limit"] if m["lower_limit"] is not None else "",
                m["registered"],
                m["male"] if m["male"] is not None else "",
                m["female"] if m["female"] is not None else "",
                f"{m['fill_rate'] * 100:.2f}%" if m["fill_rate"] is not None else "",
                m["remaining_seats"] if m["remaining_seats"] is not None else "",
                m["over_enrolled_count"],
                m["enrollment_status"],
                m["snapshot_count"],
                m["initial_registered"],
                m["peak_registered"],
                m["drop_from_peak"],
                f"{m['drop_rate'] * 100:.2f}%" if m["drop_rate"] is not None else "",
                m["cumulative_adds"],
                m["cumulative_drops"],
                f"{m['cumulative_drop_rate'] * 100:.2f}%"
                if m["cumulative_drop_rate"] is not None
                else "",
                f"{m['churn_rate'] * 100:.2f}%" if m["churn_rate"] is not None else "",
                f"{m['composite_drop_rate'] * 100:.2f}%"
                if m.get("composite_drop_rate") is not None
                else "",
                f"{m['raw_composite_drop_rate'] * 100:.2f}%"
                if m.get("raw_composite_drop_rate") is not None
                else "",
                m["latest_captured_at"] or "",
                m["note"],
            ]
        )

    return ("\ufeff" + buf.getvalue()).encode("utf-8")


def export_courses_json(
    db_path: str | Path | None,
    *,
    schyy: str,
    smt: str,
    q: str = "",
    division: str = "",
    department: str = "",
    grade: str = "",
    section: str = "",
    include_common: bool = False,
    course_type: str = "",
    status: str = "",
    class_name: str = "",
) -> dict[str, Any]:
    """匯出指定學期完整結構化 JSON 報表。"""
    metrics, runs, _ = build_semester_metrics(db_path, schyy=schyy, smt=smt)
    filtered = _filter_course_metrics(
        metrics,
        q=q,
        division=division,
        department=department,
        grade=grade,
        section=section,
        include_common=include_common,
        course_type=course_type,
        status=status,
        class_name=class_name,
    )
    return {
        "schyy": schyy,
        "smt": smt,
        "snapshot_runs": len(runs),
        "total_exported": len(filtered),
        "courses": filtered,
    }


def summarize_semester_observation(
    metrics: list[dict[str, Any]],
    runs: list[dict[str, Any]],
) -> dict[str, Any]:
    """判定單一學期是否具備有效退選觀測變化，避免學期結束後重複快照造成假 0%。"""
    run_count = len(runs)
    multi_courses = [m for m in metrics if int(m.get("snapshot_count") or 0) >= 2]
    changed_courses = [
        m
        for m in multi_courses
        if int(m.get("peak_registered") or 0) > int(m.get("min_registered") or 0)
    ]
    obs_times = [r.get("finished_at") or r.get("started_at") or "" for r in runs if r.get("finished_at") or r.get("started_at")]
    obs_start = obs_times[0] if obs_times else None
    obs_end = obs_times[-1] if obs_times else None
    has_drop_data = len(changed_courses) > 0

    if run_count <= 1:
        label = "單次快照（無退選率）"
    elif has_drop_data:
        label = f"有效退選觀測（{run_count} 次快照，{len(changed_courses)} 門變動）"
    else:
        label = f"無有效退選觀測（{run_count} 次快照，0 門變動）"

    return {
        "run_count": run_count,
        "course_count": len(metrics),
        "multi_snap_courses": len(multi_courses),
        "changed_courses": len(changed_courses),
        "has_drop_data": has_drop_data,
        "obs_start": obs_start,
        "obs_end": obs_end,
        "observation_label": label,
    }


def _compute_rate_stats(values: list[float], scope_label: str) -> dict[str, Any] | None:
    if not values:
        return None
    n = len(values)
    mean_val = sum(values) / n
    if n >= 2:
        var = sum((v - mean_val) ** 2 for v in values) / n
        std_val = math.sqrt(var)
    else:
        std_val = 0.0
    return {
        "scope": scope_label,
        "count": n,
        "mean": round(mean_val, 4),
        "std": round(std_val, 4),
    }


def compute_drop_benchmarks(effective_courses: list[dict[str, Any]]) -> dict[str, Any]:
    """依有效退選學期之課程綜合退選率，建立全校與各修別基準統計。"""
    overall_vals = [
        float(m["composite_drop_rate"])
        for m in effective_courses
        if m.get("composite_drop_rate") is not None and int(m.get("peak_registered") or 0) > 0
    ]
    overall = _compute_rate_stats(overall_vals, "全校平均")

    by_type_raw: dict[str, list[float]] = defaultdict(list)
    for m in effective_courses:
        if m.get("composite_drop_rate") is None or int(m.get("peak_registered") or 0) <= 0:
            continue
        ct = (m.get("course_type") or "").strip()
        if ct:
            by_type_raw[ct].append(float(m["composite_drop_rate"]))

    by_course_type: dict[str, dict[str, Any]] = {}
    for ct, vals in by_type_raw.items():
        if len(vals) >= BENCHMARK_MIN_COURSES:
            stat = _compute_rate_stats(vals, ct)
            if stat is not None:
                by_course_type[ct] = stat

    return {
        "min_courses": BENCHMARK_MIN_COURSES,
        "overall": overall,
        "by_course_type": by_course_type,
    }


def resolve_benchmark_for_course_type(
    benchmarks: dict[str, Any],
    course_type: str = "",
) -> dict[str, Any] | None:
    """優先取用樣本數足夠的同修別基準，否則退回全校平均。"""
    ct = (course_type or "").strip()
    by_type = benchmarks.get("by_course_type") or {}
    if ct and ct in by_type:
        return by_type[ct]
    return benchmarks.get("overall")


def classify_drop_level(
    rate: float | None,
    benchmark: dict[str, Any] | None,
    *,
    sample_size: int | None = None,
) -> dict[str, Any]:
    """依綜合退選率相對基準平均與樣本數判定 偏低 / 普通 / 偏高 / 樣本少。"""
    if rate is None or benchmark is None:
        return {
            "level": "no_data",
            "label": "無資料",
            "diff": None,
            "benchmark_scope": benchmark.get("scope", "") if benchmark else "",
            "benchmark_mean": benchmark.get("mean") if benchmark else None,
        }
    mean_val = float(benchmark["mean"])
    rate_val = float(rate)
    diff = round(rate_val - mean_val, 4)
    if sample_size is not None and int(sample_size) < BENCHMARK_MIN_SAMPLE_PEAK:
        return {
            "level": "low_sample",
            "label": "樣本少",
            "diff": diff,
            "benchmark_scope": benchmark.get("scope", "全校平均"),
            "benchmark_mean": round(mean_val, 4),
        }
    # 退選率呈右偏分佈，以相對比例搭配最小絕對差值避免「偏低」不可達
    if rate_val <= mean_val * 0.65 and diff <= -0.0015:
        level, label = "low", "偏低"
    elif rate_val >= mean_val * 1.6 and diff >= 0.003:
        level, label = "high", "偏高"
    else:
        level, label = "normal", "普通"
    return {
        "level": level,
        "label": label,
        "diff": diff,
        "benchmark_scope": benchmark.get("scope", "全校平均"),
        "benchmark_mean": round(mean_val, 4),
    }


def _aggregate_drop_metrics_raw(items: list[dict[str, Any]], prior_rate: float | None) -> dict[str, Any]:
    """彙總一組課程的原始與平滑退選率（僅納入具多筆快照之有效樣本）。"""
    valid_comp = [
        x
        for x in items
        if x.get("raw_composite_drop_rate") is not None and int(x.get("peak_registered") or 0) > 0
    ]
    total_peak = sum(int(x.get("peak_registered") or 0) for x in valid_comp)
    total_drop_from_peak = sum(int(x.get("drop_from_peak") or 0) for x in valid_comp)
    total_initial = sum(int(x.get("initial_registered") or 0) for x in valid_comp)
    total_adds = sum(int(x.get("cumulative_adds") or 0) for x in valid_comp)
    total_drops = sum(int(x.get("cumulative_drops") or 0) for x in valid_comp)
    total_cap_for_churn = sum(
        int(x["cap"]) if (x.get("cap") is not None and int(x["cap"]) > 0) else int(x.get("peak_registered") or 0)
        for x in valid_comp
    )

    raw_comp: float | None = None
    smoothed_comp: float | None = None
    if valid_comp and total_peak > 0:
        raw_comp = round(
            sum(int(x["peak_registered"]) * float(x["raw_composite_drop_rate"]) for x in valid_comp)
            / total_peak,
            4,
        )
        smoothed_comp = _apply_bayesian_shrinkage(raw_comp, total_peak, prior_rate)

    drop_rate = round(total_drop_from_peak / total_peak, 4) if (valid_comp and total_peak > 0) else None
    total_ever = total_initial + total_adds
    cumulative_drop_rate = round(total_drops / total_ever, 4) if (valid_comp and total_ever > 0) else None
    churn_rate = (
        round((total_adds + total_drops) / total_cap_for_churn, 4)
        if (valid_comp and total_cap_for_churn > 0)
        else None
    )

    return {
        "effective_course_count": len(valid_comp),
        "effective_peak_registered": total_peak,
        "drop_from_peak": total_drop_from_peak,
        "drop_rate": drop_rate,
        "cumulative_adds": total_adds,
        "cumulative_drops": total_drops,
        "cumulative_drop_rate": cumulative_drop_rate,
        "churn_rate": churn_rate,
        "raw_composite_drop_rate": raw_comp,
        "composite_drop_rate": smoothed_comp,
    }


def _compact_course_record(m: dict[str, Any], has_drop_data: bool) -> dict[str, Any]:
    return {
        "schyy": m["schyy"],
        "smt": m["smt"],
        "label": f"{m['schyy']}-{m['smt']}",
        "code": m["code"],
        "title_zh": m.get("title_zh", ""),
        "teacher": m.get("teacher", ""),
        "course_type": m.get("course_type", ""),
        "class_name": m.get("class_name", ""),
        "department": m.get("department", ""),
        "division_name": m.get("division_name", ""),
        "schedule_raw": m.get("schedule_raw", ""),
        "registered": int(m.get("registered") or 0),
        "cap": m.get("cap"),
        "fill_rate": m.get("fill_rate"),
        "peak_registered": int(m.get("peak_registered") or 0),
        "drop_from_peak": int(m.get("drop_from_peak") or 0) if has_drop_data else 0,
        "drop_rate": m.get("drop_rate") if has_drop_data else None,
        "cumulative_drop_rate": m.get("cumulative_drop_rate") if has_drop_data else None,
        "churn_rate": m.get("churn_rate") if has_drop_data else None,
        "raw_composite_drop_rate": m.get("raw_composite_drop_rate") if has_drop_data else None,
        "composite_drop_rate": m.get("composite_drop_rate") if has_drop_data else None,
        "snapshot_count": int(m.get("snapshot_count") or 0),
        "has_drop_data": has_drop_data,
        "enrollment_status": m.get("enrollment_status", ""),
    }


def _cache_key_for_db(db_path: str | Path | None) -> tuple[str, int, int] | None:
    try:
        resolved = get_db_path(db_path)
        st = resolved.stat()
        return (str(resolved.resolve()), st.st_mtime_ns, st.st_size)
    except OSError:
        return None


def build_cross_semester_insights(db_path: str | Path | None) -> dict[str, Any]:
    """跨所有學期計算有效退選判定、修別基準統計與教師完整跨學期彙總索引。"""
    semesters = get_available_semesters(db_path)
    semesters_desc = sorted(
        semesters, key=lambda s: (-int(s["schyy"]), -int(s["smt"]))
    )

    observations: dict[str, dict[str, Any]] = {}
    semester_metrics_map: dict[str, list[dict[str, Any]]] = {}
    semester_list_out: list[dict[str, Any]] = []
    effective_labels: list[str] = []
    all_effective_courses: list[dict[str, Any]] = []

    for sem in semesters_desc:
        schyy = str(sem["schyy"])
        smt = str(sem["smt"])
        label = f"{schyy}-{smt}"
        metrics, runs, _ = build_semester_metrics(db_path, schyy=schyy, smt=smt)
        obs = summarize_semester_observation(metrics, runs)
        observations[label] = obs
        semester_metrics_map[label] = metrics
        if obs["has_drop_data"]:
            effective_labels.append(label)
            all_effective_courses.extend(metrics)
        semester_list_out.append(
            {
                "schyy": schyy,
                "smt": smt,
                "label": label,
                "course_count": int(sem["course_count"]),
                "run_count": int(obs["run_count"]),
                "latest_captured_at": sem.get("latest_captured_at"),
                **{k: obs[k] for k in ("multi_snap_courses", "changed_courses", "has_drop_data", "obs_start", "obs_end", "observation_label")},
            }
        )

    global_prior = compute_semester_composite_prior(all_effective_courses)
    benchmarks = compute_drop_benchmarks(all_effective_courses)

    # 依教師收集所有學期課程
    teacher_all_courses: dict[str, list[tuple[str, dict[str, Any]]]] = defaultdict(list)
    for label, metrics in semester_metrics_map.items():
        for m in metrics:
            for tname in _split_teachers(m.get("teacher", "")):
                teacher_all_courses[tname].append((label, m))

    teacher_index: dict[str, dict[str, Any]] = {}
    teacher_profiles: list[dict[str, Any]] = []

    for tname, pairs in teacher_all_courses.items():
        all_items = [m for _, m in pairs]
        eff_items = [
            m
            for label, m in pairs
            if observations[label]["has_drop_data"] and m.get("raw_composite_drop_rate") is not None
        ]
        eff_sems = sorted(
            {label for label, m in pairs if observations[label]["has_drop_data"] and m.get("raw_composite_drop_rate") is not None},
            reverse=True,
        )
        all_sems = sorted({label for label, _ in pairs}, reverse=True)
        capped = [x for x in all_items if x.get("cap") is not None and int(x["cap"]) > 0]
        frs = [float(x["fill_rate"]) for x in capped if x.get("fill_rate") is not None]

        agg_all = _aggregate_drop_metrics_raw(eff_items, global_prior)
        bench = classify_drop_level(
            agg_all["composite_drop_rate"],
            benchmarks.get("overall"),
            sample_size=agg_all["effective_peak_registered"],
        )

        # 依修別拆解
        by_type_groups: dict[str, list[tuple[str, dict[str, Any]]]] = defaultdict(list)
        by_subj_groups: dict[str, list[tuple[str, dict[str, Any]]]] = defaultdict(list)
        by_sem_groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for label, m in pairs:
            ct = (m.get("course_type") or "未分類").strip() or "未分類"
            by_type_groups[ct].append((label, m))
            subj = (m.get("title_zh") or m.get("raw_title") or "").strip()
            if subj:
                by_subj_groups[subj].append((label, m))
            by_sem_groups[label].append(m)

        by_course_type_rows: list[dict[str, Any]] = []
        for ct, g_pairs in by_type_groups.items():
            g_all = [m for _, m in g_pairs]
            g_eff = [
                m
                for label, m in g_pairs
                if observations[label]["has_drop_data"] and m.get("raw_composite_drop_rate") is not None
            ]
            g_agg = _aggregate_drop_metrics_raw(g_eff, global_prior)
            ct_bench = resolve_benchmark_for_course_type(benchmarks, ct)
            g_cls = classify_drop_level(
                g_agg["composite_drop_rate"],
                ct_bench,
                sample_size=g_agg["effective_peak_registered"],
            )
            g_frs = [float(x["fill_rate"]) for x in g_all if x.get("fill_rate") is not None]
            by_course_type_rows.append(
                {
                    "course_type": ct,
                    "course_count": len(g_all),
                    "total_registered": sum(int(x.get("registered") or 0) for x in g_all),
                    "avg_fill_rate": round(sum(g_frs) / len(g_frs), 4) if g_frs else None,
                    **g_agg,
                    "benchmark_level": g_cls["level"],
                    "benchmark_label": g_cls["label"],
                    "benchmark_scope": g_cls["benchmark_scope"],
                    "benchmark_mean": g_cls["benchmark_mean"],
                    "benchmark_diff": g_cls["diff"],
                }
            )
        by_course_type_rows.sort(key=lambda r: (-r["course_count"], -(r["composite_drop_rate"] or 0.0)))

        by_subject_rows: list[dict[str, Any]] = []
        for subj, g_pairs in by_subj_groups.items():
            g_all = [m for _, m in g_pairs]
            g_eff = [
                m
                for label, m in g_pairs
                if observations[label]["has_drop_data"] and m.get("raw_composite_drop_rate") is not None
            ]
            g_agg = _aggregate_drop_metrics_raw(g_eff, global_prior)
            primary_ct = (g_all[0].get("course_type") or "").strip()
            ct_bench = resolve_benchmark_for_course_type(benchmarks, primary_ct)
            g_cls = classify_drop_level(
                g_agg["composite_drop_rate"],
                ct_bench,
                sample_size=g_agg["effective_peak_registered"],
            )
            g_frs = [float(x["fill_rate"]) for x in g_all if x.get("fill_rate") is not None]
            by_subject_rows.append(
                {
                    "subject": subj,
                    "course_type": primary_ct,
                    "semesters": sorted({label for label, _ in g_pairs}, reverse=True),
                    "course_count": len(g_all),
                    "total_registered": sum(int(x.get("registered") or 0) for x in g_all),
                    "avg_fill_rate": round(sum(g_frs) / len(g_frs), 4) if g_frs else None,
                    **g_agg,
                    "benchmark_level": g_cls["level"],
                    "benchmark_label": g_cls["label"],
                    "benchmark_diff": g_cls["diff"],
                }
            )
        by_subject_rows.sort(
            key=lambda r: (
                0 if r["composite_drop_rate"] is not None else 1,
                -(r["composite_drop_rate"] or 0.0),
                -r["course_count"],
            )
        )

        per_sem_rows: list[dict[str, Any]] = []
        for label in sorted(by_sem_groups.keys(), reverse=True):
            g_all = by_sem_groups[label]
            obs = observations[label]
            g_eff = (
                [x for x in g_all if x.get("raw_composite_drop_rate") is not None]
                if obs["has_drop_data"]
                else []
            )
            g_agg = _aggregate_drop_metrics_raw(g_eff, global_prior)
            g_frs = [float(x["fill_rate"]) for x in g_all if x.get("fill_rate") is not None]
            per_sem_rows.append(
                {
                    "label": label,
                    "schyy": label.split("-")[0],
                    "smt": label.split("-")[1],
                    "has_drop_data": obs["has_drop_data"],
                    "observation_label": obs["observation_label"],
                    "run_count": obs["run_count"],
                    "course_count": len(g_all),
                    "total_registered": sum(int(x.get("registered") or 0) for x in g_all),
                    "avg_fill_rate": round(sum(g_frs) / len(g_frs), 4) if g_frs else None,
                    **g_agg,
                }
            )

        departments = sorted({(x.get("department") or "").strip() for x in all_items if (x.get("department") or "").strip()})
        max_snap = max((int(x.get("snapshot_count") or 0) for x in eff_items), default=max((int(x.get("snapshot_count") or 0) for x in all_items), default=0))

        summary = {
            "teacher": tname,
            "departments": departments[:5],
            "total_course_count": len(all_items),
            "total_semester_count": len(all_sems),
            "effective_semester_count": len(eff_sems),
            "effective_semesters": eff_sems,
            "total_registered": sum(int(x.get("registered") or 0) for x in all_items),
            "avg_fill_rate": round(sum(frs) / len(frs), 4) if frs else None,
            "over_enrolled_count": sum(1 for x in all_items if x.get("enrollment_status") == "over_enrolled"),
            "max_snapshot_count": max_snap,
            **agg_all,
            "benchmark_level": bench["level"],
            "benchmark_label": bench["label"],
            "benchmark_scope": bench["benchmark_scope"],
            "benchmark_mean": bench["benchmark_mean"],
            "benchmark_diff": bench["diff"],
        }
        teacher_index[tname] = summary
        teacher_profiles.append(
            {
                **summary,
                "by_course_type": by_course_type_rows,
                "by_subject": by_subject_rows,
                "per_semester": per_sem_rows,
            }
        )

    teacher_profiles.sort(
        key=lambda r: (
            0 if r["composite_drop_rate"] is not None else 1,
            0 if int(r.get("effective_peak_registered") or 0) >= BENCHMARK_MIN_SAMPLE_PEAK else 1,
            -(r["composite_drop_rate"] or 0.0),
            -r["total_registered"],
            r["teacher"],
        )
    )

    return {
        "semesters": semester_list_out,
        "observations": observations,
        "effective_semesters": effective_labels,
        "global_prior": global_prior,
        "benchmarks": benchmarks,
        "teacher_index": teacher_index,
        "teacher_profiles": teacher_profiles,
    }


def get_cross_semester_insights(db_path: str | Path | None) -> dict[str, Any]:
    """取得含 mtime 失效機制的跨學期分析洞察快取。"""
    key = _cache_key_for_db(db_path)
    if key is not None and key in _INSIGHTS_CACHE:
        return _INSIGHTS_CACHE[key]
    data = build_cross_semester_insights(db_path)
    if key is not None:
        if len(_INSIGHTS_CACHE) >= 8:
            _INSIGHTS_CACHE.clear()
        _INSIGHTS_CACHE[key] = data
    return data


def get_semester_observations(db_path: str | Path | None) -> list[dict[str, Any]]:
    """回傳各學期列表與有效退選觀測狀態。"""
    return get_cross_semester_insights(db_path)["semesters"]


def _enrich_course_with_insights(
    item: dict[str, Any],
    obs_info: dict[str, Any] | None,
    benchmarks: dict[str, Any],
    teacher_index: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    has_drop_data = bool(obs_info.get("has_drop_data")) if obs_info else (item.get("raw_composite_drop_rate") is not None)
    peak_val = int(item.get("peak_registered") or 0)
    ct_bench = resolve_benchmark_for_course_type(benchmarks, item.get("course_type", ""))
    course_rate = item.get("composite_drop_rate") if (has_drop_data and peak_val > 0) else None
    course_cls = classify_drop_level(course_rate, ct_bench, sample_size=peak_val)

    names = _split_teachers(item.get("teacher", ""))
    primary_name = names[0] if names else ""
    t_summary = teacher_index.get(primary_name) if primary_name else None

    out = dict(item)
    out["semester_has_drop_data"] = has_drop_data
    out["benchmark_level"] = course_cls["level"]
    out["benchmark_label"] = course_cls["label"]
    out["benchmark_scope"] = course_cls["benchmark_scope"]
    out["benchmark_mean"] = course_cls["benchmark_mean"]
    out["benchmark_diff"] = course_cls["diff"]
    if t_summary:
        out["teacher_name_primary"] = primary_name
        out["teacher_composite_drop_rate"] = t_summary.get("composite_drop_rate")
        out["teacher_raw_composite_drop_rate"] = t_summary.get("raw_composite_drop_rate")
        out["teacher_benchmark_level"] = t_summary.get("benchmark_level", "no_data")
        out["teacher_benchmark_label"] = t_summary.get("benchmark_label", "無資料")
        out["teacher_effective_course_count"] = t_summary.get("effective_course_count", 0)
        out["teacher_effective_peak_registered"] = t_summary.get("effective_peak_registered", 0)
        out["teacher_effective_semester_count"] = t_summary.get("effective_semester_count", 0)
        out["teacher_total_course_count"] = t_summary.get("total_course_count", 0)
        out["teacher_snapshot_count"] = t_summary.get("max_snapshot_count", 0)
    else:
        out["teacher_name_primary"] = primary_name
        out["teacher_composite_drop_rate"] = None
        out["teacher_raw_composite_drop_rate"] = None
        out["teacher_benchmark_level"] = "no_data"
        out["teacher_benchmark_label"] = "無資料"
        out["teacher_effective_course_count"] = 0
        out["teacher_effective_peak_registered"] = 0
        out["teacher_effective_semester_count"] = 0
        out["teacher_total_course_count"] = 0
        out["teacher_snapshot_count"] = 0
    return out


def query_teachers(
    db_path: str | Path | None,
    *,
    q: str = "",
    schyy: str = "",
    smt: str = "",
    division: str = "",
    department: str = "",
    grade: str = "",
    section: str = "",
    include_common: bool = False,
    sort_by: str = "composite_drop_rate",
    sort_dir: str = "desc",
    min_effective_courses: int = 0,
    only_with_drop_data: bool = False,
    page: int = 1,
    page_size: int = 50,
) -> dict[str, Any]:
    """跨學期搜尋、篩選、排序與分頁老師綜合退選表現。"""
    insights = get_cross_semester_insights(db_path)
    q_norm = q.strip().lower()
    profiles = insights["teacher_profiles"]

    allowed_teachers: set[str] | None = None
    has_class_filter = any((division.strip(), department.strip(), grade.strip(), section.strip()))
    if has_class_filter:
        allowed_teachers = set()
        target_sems = (
            [(schyy.strip(), smt.strip())]
            if (schyy.strip() and smt.strip())
            else [(s["schyy"], s["smt"]) for s in insights["semesters"]]
        )
        for s_y, s_m in target_sems:
            metrics, _, _ = build_semester_metrics(db_path, schyy=s_y, smt=s_m)
            matched_courses = _filter_course_metrics(
                metrics,
                division=division,
                department=department,
                grade=grade,
                section=section,
                include_common=include_common,
            )
            for mc in matched_courses:
                for tname in _split_teachers(mc.get("teacher", "")):
                    allowed_teachers.add(tname)

    filtered: list[dict[str, Any]] = []
    for p in profiles:
        if allowed_teachers is not None and p["teacher"] not in allowed_teachers:
            continue
        if only_with_drop_data and p.get("composite_drop_rate") is None:
            continue
        if int(p.get("effective_course_count") or 0) < int(min_effective_courses):
            continue
        if q_norm:
            hay = " ".join(
                [p["teacher"], " ".join(p.get("departments") or [])]
                + [s.get("subject", "") for s in (p.get("by_subject") or [])[:30]]
            ).lower()
            if q_norm not in hay:
                continue
        filtered.append(p)

    valid_keys = {
        "composite_drop_rate",
        "drop_rate",
        "cumulative_drop_rate",
        "churn_rate",
        "total_registered",
        "total_course_count",
        "effective_course_count",
        "avg_fill_rate",
        "over_enrolled_count",
        "teacher",
    }
    key_name = sort_by if sort_by in valid_keys else "composite_drop_rate"
    reverse = sort_dir.lower() != "asc"

    non_null = [x for x in filtered if x.get(key_name) is not None]
    null_items = [x for x in filtered if x.get(key_name) is None]
    if key_name == "composite_drop_rate":
        sufficient = [x for x in non_null if int(x.get("effective_peak_registered") or 0) >= BENCHMARK_MIN_SAMPLE_PEAK]
        low_sample = [x for x in non_null if int(x.get("effective_peak_registered") or 0) < BENCHMARK_MIN_SAMPLE_PEAK]
        sufficient.sort(key=lambda x: x[key_name], reverse=reverse)
        low_sample.sort(key=lambda x: x[key_name], reverse=reverse)
        ordered = sufficient + low_sample + null_items
    else:
        non_null.sort(key=lambda x: x[key_name], reverse=reverse)
        ordered = non_null + null_items

    total = len(ordered)
    page_size = max(1, min(200, int(page_size)))
    total_pages = max(1, (total + page_size - 1) // page_size)
    page = max(1, min(total_pages, int(page)))
    start = (page - 1) * page_size
    end = start + page_size

    # 列表頁僅回傳摘要欄位，避免一次回傳過大 JSON
    summary_items = [
        {k: v for k, v in item.items() if k not in ("by_course_type", "by_subject", "per_semester")}
        for item in ordered[start:end]
    ]

    return {
        "items": summary_items,
        "total": total,
        "page": page,
        "page_size": page_size,
        "total_pages": total_pages,
        "global_prior": insights["global_prior"],
        "effective_semesters": insights["effective_semesters"],
        "benchmarks": insights["benchmarks"],
    }


def get_teacher_profile(
    db_path: str | Path | None,
    *,
    teacher_name: str,
) -> dict[str, Any] | None:
    """取得單一老師的跨學期完整檔案（依修別、依課名、依學期與課程明細）。"""
    target = teacher_name.strip()
    if not target:
        return None
    insights = get_cross_semester_insights(db_path)
    profile = next((p for p in insights["teacher_profiles"] if p["teacher"] == target), None)
    if profile is None:
        return None

    courses_list: list[dict[str, Any]] = []
    for sem in insights["semesters"]:
        schyy, smt = sem["schyy"], sem["smt"]
        has_drop = bool(sem["has_drop_data"])
        metrics, _, _ = build_semester_metrics(db_path, schyy=schyy, smt=smt)
        for m in metrics:
            if target in _split_teachers(m.get("teacher", "")):
                courses_list.append(_compact_course_record(m, has_drop))

    return {
        **profile,
        "courses": courses_list,
        "global_prior": insights["global_prior"],
        "effective_semesters": insights["effective_semesters"],
        "benchmarks": insights["benchmarks"],
    }


def get_course_decision_detail(
    db_path: str | Path | None,
    *,
    schyy: str,
    smt: str,
    code: str,
) -> dict[str, Any] | None:
    """取得單一課程的四區選課決策詳情（快照、老師檔案拆解、歷年同課雙軌、同課其他老師）。"""
    base_hist = get_course_history(db_path, schyy=schyy, smt=smt, code=code)
    if base_hist is None:
        return None

    insights = get_cross_semester_insights(db_path)
    obs_info = insights["observations"].get(f"{schyy}-{smt}")
    benchmarks = insights["benchmarks"]
    global_prior = insights["global_prior"]
    course_raw = base_hist["course"]
    course = _enrich_course_with_insights(
        course_raw, obs_info, benchmarks, insights["teacher_index"]
    )
    target_title = (course.get("title_zh") or "").strip()
    course_teachers = _split_teachers(course.get("teacher", ""))
    course_teachers_set = set(course_teachers)

    # 區 2：授課老師跨學期檔案拆解（支援合授多位老師）
    teacher_details: list[dict[str, Any]] = []
    for tname in course_teachers:
        prof = next((p for p in insights["teacher_profiles"] if p["teacher"] == tname), None)
        if prof is not None:
            teacher_details.append(prof)

    # 區 3 & 4：歷年同中文課名雙軌紀錄 + 本學期同課名其他老師橫向比較
    all_by_sem: list[dict[str, Any]] = []
    same_teacher_by_sem: list[dict[str, Any]] = []
    all_eff_items: list[dict[str, Any]] = []
    same_eff_items: list[dict[str, Any]] = []
    same_term_others: list[dict[str, Any]] = []

    if target_title:
        for sem in insights["semesters"]:
            s_schyy, s_smt = sem["schyy"], sem["smt"]
            s_label = sem["label"]
            has_drop = bool(sem["has_drop_data"])
            metrics, _, _ = build_semester_metrics(db_path, schyy=s_schyy, smt=s_smt)
            same_title_items = [
                m for m in metrics if (m.get("title_zh") or "").strip() == target_title
            ]
            if not same_title_items:
                continue

            if s_schyy == schyy and s_smt == smt:
                for m in same_title_items:
                    if m["code"] == code:
                        continue
                    enriched_other = _enrich_course_with_insights(
                        m, obs_info, benchmarks, insights["teacher_index"]
                    )
                    same_term_others.append(enriched_other)

            # 全部老師彙總
            eff_all = [x for x in same_title_items if has_drop and x.get("raw_composite_drop_rate") is not None]
            agg_all = _aggregate_drop_metrics_raw(eff_all, global_prior)
            all_eff_items.extend(eff_all)
            frs_all = [float(x["fill_rate"]) for x in same_title_items if x.get("fill_rate") is not None]
            all_by_sem.append(
                {
                    "schyy": s_schyy,
                    "smt": s_smt,
                    "label": s_label,
                    "has_drop_data": has_drop,
                    "observation_label": sem["observation_label"],
                    "course_count": len(same_title_items),
                    "total_registered": sum(int(x.get("registered") or 0) for x in same_title_items),
                    "avg_fill_rate": round(sum(frs_all) / len(frs_all), 4) if frs_all else None,
                    **agg_all,
                }
            )

            # 本課老師彙總
            same_tch_items = [
                m
                for m in same_title_items
                if course_teachers_set and bool(course_teachers_set.intersection(_split_teachers(m.get("teacher", ""))))
            ]
            if same_tch_items:
                eff_same = [x for x in same_tch_items if has_drop and x.get("raw_composite_drop_rate") is not None]
                agg_same = _aggregate_drop_metrics_raw(eff_same, global_prior)
                same_eff_items.extend(eff_same)
                frs_same = [float(x["fill_rate"]) for x in same_tch_items if x.get("fill_rate") is not None]
                same_teacher_by_sem.append(
                    {
                        "schyy": s_schyy,
                        "smt": s_smt,
                        "label": s_label,
                        "has_drop_data": has_drop,
                        "observation_label": sem["observation_label"],
                        "course_count": len(same_tch_items),
                        "total_registered": sum(int(x.get("registered") or 0) for x in same_tch_items),
                        "avg_fill_rate": round(sum(frs_same) / len(frs_same), 4) if frs_same else None,
                        **agg_same,
                    }
                )

    same_term_others.sort(
        key=lambda x: (
            0 if x.get("teacher_composite_drop_rate") is not None else 1,
            x.get("teacher_composite_drop_rate") or 0.0,
            x.get("code", ""),
        )
    )

    return {
        "course": course,
        "semester_observation": obs_info,
        "history": base_hist["history"],
        "global_prior": global_prior,
        "benchmarks": benchmarks,
        "teachers": teacher_details,
        "historical_subject": {
            "subject": target_title,
            "all_teachers_summary": _aggregate_drop_metrics_raw(all_eff_items, global_prior),
            "same_teacher_summary": _aggregate_drop_metrics_raw(same_eff_items, global_prior),
            "all_teachers_by_semester": all_by_sem,
            "same_teacher_by_semester": same_teacher_by_sem,
        },
        "same_term_other_teachers": same_term_others,
    }
