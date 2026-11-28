"""國立勤益科技大學歷年開課查詢非同步爬蟲與 HTML 解析器。"""

from __future__ import annotations

import asyncio
import json
import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

import httpx
from bs4 import BeautifulSoup

from .config import DEFAULT_USER_AGENT, HISTORY_COURSE_URL, NCUT_BASE_URL, create_ssl_context

ProgressCallback = Callable[[int, int, int, str], Awaitable[None] | None]

AUTO_TOKEN = "auto"
REGULAR_SMTS: tuple[str, ...] = ("2", "1")

_DIVISION_MARKER_RE = re.compile(
    r"\(([^()]*(?:日間部|進修部|碩士班|博士班|專修班|學程|大學|選課|二專|四技|二技)[^()]*(?:\([^()]+\))?)\)"
)


def is_auto_value(value: str | None) -> bool:
    """判斷參數值是否代表自動偵測最新學年度／學期。"""
    return value is None or not str(value).strip() or str(value).strip().lower() == AUTO_TOKEN


def _clean_text(text: str | None) -> str:
    if not text:
        return ""
    return re.sub(r"\s+", " ", text).strip()


def _parse_int(value: str | None) -> int | None:
    s = _clean_text(value)
    if not s:
        return None
    try:
        return int(s)
    except ValueError:
        return None


def _parse_float(value: str | None) -> float | None:
    s = _clean_text(value)
    if not s:
        return None
    try:
        return float(s)
    except ValueError:
        return None


def split_title_and_division(raw_title: str) -> tuple[str, str, str]:
    """將原始課名拆解為（中文課名, 英文課名, 學制標籤）。"""
    text = _clean_text(raw_title)
    if not text:
        return "", "", ""

    matches = list(_DIVISION_MARKER_RE.finditer(text))
    if not matches:
        return text, "", ""

    m = matches[-1]
    division_name = m.group(1).strip()
    title_zh = text[: m.start()].strip()
    title_en = text[m.end() :].strip()
    return title_zh or text, title_en, division_name


def parse_metadata(html: str) -> dict[str, Any]:
    """從 HistoryCourseView 頁面解析學年度、學期、學制與系所對照表。"""
    soup = BeautifulSoup(html, "html.parser")

    def _read_select(name: str) -> list[dict[str, str]]:
        sel = soup.find("select", attrs={"name": name})
        if sel is None:
            return []
        items: list[dict[str, str]] = []
        for opt in sel.find_all("option"):
            val = (opt.get("value") or "").strip()
            label = _clean_text(opt.get_text())
            if val:
                items.append({"value": val, "label": label})
        return items

    def _read_selected(name: str) -> str:
        sel = soup.find("select", attrs={"name": name})
        if sel is None:
            return ""
        for opt in sel.find_all("option"):
            if opt.has_attr("selected"):
                val = (opt.get("value") or "").strip()
                if val:
                    return val
        return ""

    schyy_list = _read_select("schyy")
    smt_list = _read_select("smt")
    divis_list = _read_select("divis")
    coursetype_list = _read_select("coursetype")
    default_schyy = _read_selected("schyy")
    default_smt = _read_selected("smt")

    dptcd_sets: dict[str, dict[str, str]] = {}
    m_dpt = re.search(r"var\s+dptcdSets\s*=\s*(\{.*?\});", html, re.S)
    if m_dpt:
        raw_sets = json.loads(m_dpt.group(1))
        for divis_code, dpt_map in raw_sets.items():
            if isinstance(dpt_map, dict):
                dptcd_sets[str(divis_code)] = {
                    str(k): _clean_text(str(v)) for k, v in dpt_map.items()
                }

    return {
        "schyy": schyy_list,
        "smt": smt_list,
        "divis": divis_list,
        "coursetype": coursetype_list,
        "dptcd_sets": dptcd_sets,
        "default_schyy": default_schyy,
        "default_smt": default_smt,
    }


def extract_verification_token(html: str) -> str:
    """從搜尋表單擷取 __RequestVerificationToken。"""
    soup = BeautifulSoup(html, "html.parser")
    inp = soup.find("input", attrs={"name": "__RequestVerificationToken"})
    if inp is not None and inp.get("value"):
        return str(inp["value"])
    m = re.search(
        r'name="__RequestVerificationToken"[^>]*value="([^"]+)"',
        html,
    )
    if not m:
        raise RuntimeError("無法在頁面中找到 __RequestVerificationToken")
    return m.group(1)


def parse_last_page(html: str) -> int:
    """從分頁列解析最大頁數，若無分頁則回傳 1。"""
    pages = [int(x) for x in re.findall(r"HistoryCourseView\?p=(\d+)", html)]
    return max(pages) if pages else 1


def has_no_data_message(html: str) -> bool:
    """判斷查詢結果表格是否回傳「無資料」。"""
    return 'data-th="查詢結果"' in html or ">無資料<" in html


def _badge_text_by_title(td: Any, title: str) -> str | None:
    span = td.find("span", attrs={"title": title})
    if span is None:
        return None
    return _clean_text(span.get_text())


def parse_course_table(
    html: str,
    *,
    divis_code: str = "",
    dptcd: str = "",
    dpt_name: str = "",
) -> list[dict[str, Any]]:
    """解析 HistoryCourseView 課程表格列。"""
    if has_no_data_message(html):
        return []

    soup = BeautifulSoup(html, "html.parser")
    table = soup.find("table")
    if table is None:
        return []

    results: list[dict[str, Any]] = []
    for tr in table.find_all("tr"):
        code_td = tr.find("td", attrs={"data-th": "代碼"})
        if code_td is None:
            continue
        code = _clean_text(code_td.get_text())
        if not code:
            continue

        title_td = tr.find("td", attrs={"data-th": "名稱"})
        raw_title = _clean_text(title_td.get_text()) if title_td else ""
        title_zh, title_en, division_name = split_title_and_division(raw_title)

        cred_td = tr.find("td", attrs={"data-th": "學分/學時"})
        credits: float | None = None
        hours: int | None = None
        if cred_td is not None:
            credits = _parse_float(_badge_text_by_title(cred_td, "學分"))
            hours = _parse_int(_badge_text_by_title(cred_td, "學時"))
            if credits is None and hours is None:
                badges = [_clean_text(b.get_text()) for b in cred_td.find_all("span")]
                if len(badges) >= 1:
                    credits = _parse_float(badges[0])
                if len(badges) >= 2:
                    hours = _parse_int(badges[1])

        limit_td = tr.find("td", attrs={"data-th": "人數上/下限"})
        cap: int | None = None
        lower_limit: int | None = None
        if limit_td is not None:
            cap = _parse_int(_badge_text_by_title(limit_td, "人數上限"))
            lower_limit = _parse_int(_badge_text_by_title(limit_td, "人數下限"))

        reg_td = tr.find("td", attrs={"data-th": "選課人數"})
        registered = 0
        if reg_td is not None:
            reg_val = _parse_int(_badge_text_by_title(reg_td, "選課人數"))
            if reg_val is None:
                reg_val = _parse_int(reg_td.get_text())
            registered = reg_val if reg_val is not None else 0

        mf_td = tr.find("td", attrs={"data-th": "男生/女生"})
        male: int | None = None
        female: int | None = None
        if mf_td is not None:
            male = _parse_int(_badge_text_by_title(mf_td, "男生"))
            female = _parse_int(_badge_text_by_title(mf_td, "女生"))

        teacher_td = tr.find("td", attrs={"data-th": "教師"})
        teacher = _clean_text(teacher_td.get_text()) if teacher_td else ""

        type_td = tr.find("td", attrs={"data-th": "修別"})
        course_type = _clean_text(type_td.get_text()) if type_td else ""

        cls_td = tr.find("td", attrs={"data-th": "開課班級"})
        class_name = _clean_text(cls_td.get_text()) if cls_td else ""

        time_td = tr.find("td", attrs={"data-th": "上課時間"})
        schedule_raw = _clean_text(time_td.get_text()) if time_td else ""

        outline_td = tr.find("td", attrs={"data-th": "課程大綱"})
        outline_url = ""
        if outline_td is not None:
            a_tag = outline_td.find("a", href=True)
            if a_tag is not None:
                href = str(a_tag["href"]).strip()
                if href.startswith("/"):
                    outline_url = NCUT_BASE_URL + href
                else:
                    outline_url = href

        note_td = tr.find("td", attrs={"data-th": "備註"})
        note = _clean_text(note_td.get_text()) if note_td else ""

        results.append(
            {
                "code": code,
                "raw_title": raw_title,
                "title_zh": title_zh,
                "title_en": title_en,
                "division_name": division_name,
                "credits": credits,
                "hours": hours,
                "cap": cap,
                "lower_limit": lower_limit,
                "registered": registered,
                "male": male,
                "female": female,
                "teacher": teacher,
                "course_type": course_type,
                "class_name": class_name,
                "schedule_raw": schedule_raw,
                "outline_url": outline_url,
                "note": note,
                "divis_code": divis_code,
                "dptcd": dptcd,
                "dpt_name": dpt_name,
            }
        )
    return results


@dataclass
class ScrapeResult:
    """單次抓取作業結果摘要。"""

    courses: list[dict[str, Any]]
    total_pages: int
    completed_pages: int
    cancelled: bool = False


class ScrapeCancelledError(Exception):
    """使用者手動中止抓取任務。"""


def _build_async_client() -> httpx.AsyncClient:
    return httpx.AsyncClient(
        verify=create_ssl_context(),
        timeout=httpx.Timeout(30.0, connect=15.0),
        follow_redirects=True,
        headers={"User-Agent": DEFAULT_USER_AGENT},
    )


async def _open_session_and_post(
    client: httpx.AsyncClient,
    *,
    schyy: str,
    smt: str,
    divis: str = "",
    dptcd: str = "",
    retries: int = 3,
) -> str:
    last_exc: Exception | None = None
    for attempt in range(retries):
        try:
            get_resp = await client.get(HISTORY_COURSE_URL)
            get_resp.raise_for_status()
            token = extract_verification_token(get_resp.text)
            form_data = {
                "__RequestVerificationToken": token,
                "schyy": schyy,
                "smt": smt,
                "divis": divis,
                "dptcd": dptcd,
                "gd": "",
                "clscd": "",
                "cnm": "",
                "cid": "",
                "tnm": "",
                "tid": "",
                "coursetype": "",
                "weekday": "",
                "periodbgn": "",
                "periodend": "",
            }
            post_resp = await client.post(HISTORY_COURSE_URL, data=form_data)
            post_resp.raise_for_status()
            return post_resp.text
        except (httpx.HTTPError, RuntimeError) as exc:
            last_exc = exc
            if attempt + 1 < retries:
                await asyncio.sleep(0.8 * (2**attempt))
    raise RuntimeError(f"建立 NCUT 查詢工作階段失敗: {last_exc}") from last_exc


async def _fetch_page_with_recovery(
    client: httpx.AsyncClient,
    *,
    page: int,
    schyy: str,
    smt: str,
    divis: str = "",
    dptcd: str = "",
    retries: int = 3,
) -> str:
    last_exc: Exception | None = None
    for attempt in range(retries):
        try:
            resp = await client.get(f"{HISTORY_COURSE_URL}?p={page}")
            resp.raise_for_status()
            html = resp.text
            if "請設定條件以搜尋課程" in html:
                await _open_session_and_post(
                    client, schyy=schyy, smt=smt, divis=divis, dptcd=dptcd
                )
                resp = await client.get(f"{HISTORY_COURSE_URL}?p={page}")
                resp.raise_for_status()
                html = resp.text
            return html
        except (httpx.HTTPError, RuntimeError) as exc:
            last_exc = exc
            if attempt + 1 < retries:
                await asyncio.sleep(0.8 * (2**attempt))
                await _open_session_and_post(
                    client, schyy=schyy, smt=smt, divis=divis, dptcd=dptcd
                )
    raise RuntimeError(f"讀取第 {page} 頁失敗: {last_exc}") from last_exc


async def fetch_metadata() -> dict[str, Any]:
    """從 NCUT 網站即時取得學年度、學期、學制與系所清單。"""
    async with _build_async_client() as client:
        resp = await client.get(HISTORY_COURSE_URL)
        resp.raise_for_status()
        return parse_metadata(resp.text)


def build_latest_semester_candidates(
    metadata: dict[str, Any],
    *,
    schyy: str = AUTO_TOKEN,
    smt: str = AUTO_TOKEN,
    regular_smts: tuple[str, ...] = REGULAR_SMTS,
    max_years: int = 6,
) -> list[tuple[str, str]]:
    """依學年度由新至舊、正規學期（下->上）順序產生待探測清單。"""
    default_schyy = str(metadata.get("default_schyy") or "").strip()

    if not is_auto_value(schyy):
        year_candidates = [str(schyy).strip()]
    else:
        int_years: dict[int, str] = {}
        for item in metadata.get("schyy", []):
            raw_val = str(item.get("value") or "").strip()
            if not raw_val:
                continue
            try:
                y_num = int(raw_val)
            except ValueError:
                continue
            if y_num not in int_years:
                int_years[y_num] = raw_val

        sorted_years = [int_years[k] for k in sorted(int_years.keys(), reverse=True)]
        if sorted_years:
            limit = max(1, max_years)
            if default_schyy:
                try:
                    default_num = int(default_schyy)
                except ValueError:
                    default_num = None
                if default_num is not None and default_num in int_years:
                    def_idx = sorted_years.index(int_years[default_num])
                    limit = max(limit, def_idx + 1)
            year_candidates = sorted_years[:limit]
        elif default_schyy:
            year_candidates = [default_schyy]
        else:
            year_candidates = []

    if not is_auto_value(smt):
        smt_candidates = [str(smt).strip()]
    else:
        avail_smts = {
            str(item.get("value") or "").strip()
            for item in metadata.get("smt", [])
            if str(item.get("value") or "").strip()
        }
        if avail_smts:
            filtered = [s for s in regular_smts if s in avail_smts]
            smt_candidates = filtered if filtered else list(regular_smts)
        else:
            smt_candidates = list(regular_smts)

    candidates: list[tuple[str, str]] = []
    for y in year_candidates:
        for s in smt_candidates:
            candidates.append((y, s))
    return candidates


async def resolve_target_semester(
    *,
    schyy: str = AUTO_TOKEN,
    smt: str = AUTO_TOKEN,
    metadata: dict[str, Any] | None = None,
    probe_fn: Callable[[str, str], Awaitable[bool]] | None = None,
) -> tuple[str, str, dict[str, Any] | None]:
    """解析目標學年度與學期；遇 auto 時自最新年度往回探測實際已開課之正規學期。"""
    if not is_auto_value(schyy) and not is_auto_value(smt):
        return str(schyy).strip(), str(smt).strip(), metadata

    if metadata is None:
        metadata = await fetch_metadata()

    candidates = build_latest_semester_candidates(metadata, schyy=schyy, smt=smt)
    if not candidates:
        raise RuntimeError("無法從 NCUT 網站取得可用的學年度與學期清單")

    if probe_fn is not None:
        for cand_y, cand_s in candidates:
            if await probe_fn(cand_y, cand_s):
                return cand_y, cand_s, metadata
    else:
        async with _build_async_client() as client:
            for cand_y, cand_s in candidates:
                html = await _open_session_and_post(client, schyy=cand_y, smt=cand_s)
                if not has_no_data_message(html) and len(parse_course_table(html)) > 0:
                    return cand_y, cand_s, metadata

    raise RuntimeError(f"無法在 NCUT 網站偵測到已開課之學期（已檢查 {len(candidates)} 個候選）")


async def _notify_progress(
    cb: ProgressCallback | None,
    completed: int,
    total: int,
    courses_count: int,
    message: str,
) -> None:
    if cb is None:
        return
    res = cb(completed, total, courses_count, message)
    if asyncio.iscoroutine(res):
        await res


async def scrape_semester(
    *,
    schyy: str,
    smt: str,
    scope_type: str = "all",
    scope_value: str = "",
    concurrency: int = 4,
    metadata: dict[str, Any] | None = None,
    cancel_event: asyncio.Event | None = None,
    on_progress: ProgressCallback | None = None,
) -> ScrapeResult:
    """抓取指定學年度/學期的課程列表。

    scope_type:
      - "all": 全校課程（多獨立 Session worker 並行分頁）
      - "dptcd": 指定系所代碼（可逗號分隔多個代碼）
      - "divis": 指定學制代碼（展開 dptcdSets[divis] 下所有系所抓取並去重）
    """
    concurrency = max(1, min(8, int(concurrency)))

    def _check_cancel() -> None:
        if cancel_event is not None and cancel_event.is_set():
            raise ScrapeCancelledError("抓取任務已取消")

    if scope_type == "all":
        return await _scrape_all_scope(
            schyy=schyy,
            smt=smt,
            concurrency=concurrency,
            cancel_event=cancel_event,
            on_progress=on_progress,
        )

    meta = metadata or await fetch_metadata()
    dptcd_sets: dict[str, dict[str, str]] = meta.get("dptcd_sets", {})

    # 整理 (divis_code, dptcd, dpt_name) 待抓清單
    dpt_tasks: list[tuple[str, str, str]] = []
    if scope_type == "divis":
        divis_code = scope_value.strip()
        dpt_map = dptcd_sets.get(divis_code, {})
        if not dpt_map:
            raise ValueError(f"找不到學制代碼 {divis_code} 對應的系所資料")
        for code, name in dpt_map.items():
            dpt_tasks.append((divis_code, code, name))
    elif scope_type == "dptcd":
        targets = [x.strip() for x in scope_value.split(",") if x.strip()]
        if not targets:
            raise ValueError("請指定至少一個系所代碼 (dptcd)")
        reverse_lookup: dict[str, tuple[str, str]] = {}
        for dv, dmap in dptcd_sets.items():
            for dc, dn in dmap.items():
                reverse_lookup[dc] = (dv, dn)
        for dc in targets:
            dv, dn = reverse_lookup.get(dc, ("", ""))
            dpt_tasks.append((dv, dc, dn))
    else:
        raise ValueError(f"不支援的 scope_type: {scope_type}")

    _check_cancel()
    return await _scrape_department_tasks(
        schyy=schyy,
        smt=smt,
        dpt_tasks=dpt_tasks,
        concurrency=concurrency,
        cancel_event=cancel_event,
        on_progress=on_progress,
    )


async def _scrape_all_scope(
    *,
    schyy: str,
    smt: str,
    concurrency: int,
    cancel_event: asyncio.Event | None,
    on_progress: ProgressCallback | None,
) -> ScrapeResult:
    course_map: dict[str, dict[str, Any]] = {}
    lock = asyncio.Lock()

    async with _build_async_client() as lead_client:
        first_html = await _open_session_and_post(
            lead_client, schyy=schyy, smt=smt
        )
        last_page = parse_last_page(first_html)
        first_rows = parse_course_table(first_html)
        for row in first_rows:
            course_map[row["code"]] = row

    completed_pages = 1
    await _notify_progress(
        on_progress,
        completed_pages,
        last_page,
        len(course_map),
        f"已取得第 1/{last_page} 頁",
    )

    if last_page <= 1:
        return ScrapeResult(
            courses=list(course_map.values()),
            total_pages=last_page,
            completed_pages=completed_pages,
            cancelled=False,
        )

    queue: asyncio.Queue[int] = asyncio.Queue()
    for p in range(2, last_page + 1):
        queue.put_nowait(p)

    worker_count = min(concurrency, last_page - 1)
    cancelled = False

    async def worker(worker_idx: int) -> None:
        nonlocal completed_pages, cancelled
        async with _build_async_client() as client:
            await _open_session_and_post(client, schyy=schyy, smt=smt)
            while True:
                if cancel_event is not None and cancel_event.is_set():
                    cancelled = True
                    return
                try:
                    page_num = queue.get_nowait()
                except asyncio.QueueEmpty:
                    return
                try:
                    html = await _fetch_page_with_recovery(
                        client, page=page_num, schyy=schyy, smt=smt
                    )
                    rows = parse_course_table(html)
                    async with lock:
                        for row in rows:
                            course_map[row["code"]] = row
                        completed_pages += 1
                        cur_done = completed_pages
                        cur_count = len(course_map)
                    await _notify_progress(
                        on_progress,
                        cur_done,
                        last_page,
                        cur_count,
                        f"全校抓取進度 {cur_done}/{last_page} 頁",
                    )
                finally:
                    queue.task_done()

    try:
        await asyncio.gather(*(worker(i) for i in range(worker_count)))
    except ScrapeCancelledError:
        cancelled = True

    return ScrapeResult(
        courses=list(course_map.values()),
        total_pages=last_page,
        completed_pages=completed_pages,
        cancelled=cancelled or (cancel_event is not None and cancel_event.is_set()),
    )


async def _scrape_department_tasks(
    *,
    schyy: str,
    smt: str,
    dpt_tasks: list[tuple[str, str, str]],
    concurrency: int,
    cancel_event: asyncio.Event | None,
    on_progress: ProgressCallback | None,
) -> ScrapeResult:
    course_map: dict[str, dict[str, Any]] = {}
    lock = asyncio.Lock()
    total_dpts = len(dpt_tasks)
    done_dpts = 0
    total_pages_seen = 0
    completed_pages = 0
    cancelled = False

    queue: asyncio.Queue[tuple[str, str, str]] = asyncio.Queue()
    for item in dpt_tasks:
        queue.put_nowait(item)

    worker_count = min(concurrency, total_dpts)

    async def worker() -> None:
        nonlocal done_dpts, total_pages_seen, completed_pages, cancelled
        async with _build_async_client() as client:
            while True:
                if cancel_event is not None and cancel_event.is_set():
                    cancelled = True
                    return
                try:
                    divis_code, dptcd, dpt_name = queue.get_nowait()
                except asyncio.QueueEmpty:
                    return
                try:
                    first_html = await _open_session_and_post(
                        client,
                        schyy=schyy,
                        smt=smt,
                        divis=divis_code,
                        dptcd=dptcd,
                    )
                    if has_no_data_message(first_html):
                        async with lock:
                            done_dpts += 1
                            cur_dpt = done_dpts
                            cur_count = len(course_map)
                            cur_done_p = completed_pages
                            cur_tot_p = max(total_pages_seen, cur_done_p)
                        await _notify_progress(
                            on_progress,
                            cur_done_p,
                            cur_tot_p,
                            cur_count,
                            f"系所 {cur_dpt}/{total_dpts} ({dptcd}) 無開課資料",
                        )
                        continue

                    last_p = parse_last_page(first_html)
                    page_rows = parse_course_table(
                        first_html,
                        divis_code=divis_code,
                        dptcd=dptcd,
                        dpt_name=dpt_name,
                    )
                    async with lock:
                        total_pages_seen += last_p
                        completed_pages += 1
                        for row in page_rows:
                            course_map[row["code"]] = row

                    for p in range(2, last_p + 1):
                        if cancel_event is not None and cancel_event.is_set():
                            cancelled = True
                            return
                        p_html = await _fetch_page_with_recovery(
                            client,
                            page=p,
                            schyy=schyy,
                            smt=smt,
                            divis=divis_code,
                            dptcd=dptcd,
                        )
                        p_rows = parse_course_table(
                            p_html,
                            divis_code=divis_code,
                            dptcd=dptcd,
                            dpt_name=dpt_name,
                        )
                        async with lock:
                            completed_pages += 1
                            for row in p_rows:
                                course_map[row["code"]] = row

                    async with lock:
                        done_dpts += 1
                        cur_dpt = done_dpts
                        cur_done_p = completed_pages
                        cur_tot_p = total_pages_seen
                        cur_count = len(course_map)
                    await _notify_progress(
                        on_progress,
                        cur_done_p,
                        cur_tot_p,
                        cur_count,
                        f"已完成系所 {cur_dpt}/{total_dpts} ({dptcd})",
                    )
                finally:
                    queue.task_done()

    await asyncio.gather(*(worker() for _ in range(worker_count)))

    return ScrapeResult(
        courses=list(course_map.values()),
        total_pages=total_pages_seen,
        completed_pages=completed_pages,
        cancelled=cancelled or (cancel_event is not None and cancel_event.is_set()),
    )
