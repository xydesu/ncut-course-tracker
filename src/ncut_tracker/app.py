"""FastAPI Web 伺服器與 REST API 路由。"""

from __future__ import annotations

from contextlib import asynccontextmanager
import os
import secrets
from pathlib import Path
from typing import Any

from fastapi import Depends, FastAPI, Header, HTTPException, Query, Response
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from .analytics import (
    compute_drop_analysis,
    compute_heatmap,
    compute_historical_trends,
    compute_overview,
    compute_rankings,
    compute_semester_comparison,
    export_courses_csv,
    export_courses_json,
    get_course_decision_detail,
    get_course_history,
    get_cross_semester_insights,
    get_semester_observations,
    get_teacher_profile,
    query_courses,
    query_teachers,
)
from .config import STATIC_DIR, get_db_path
from .db import (
    get_available_semesters,
    get_site_metadata,
    init_db,
    save_site_metadata,
)
from .scheduler import TrackerScheduler
from .scraper import fetch_metadata


class ScrapeTarget(BaseModel):
    schyy: str = Field(default="auto", min_length=1, max_length=10)
    smt: str = Field(default="auto", min_length=1, max_length=4)
    scope_type: str = Field(default="all", pattern="^(all|divis|dptcd)$")
    scope_value: str = Field(default="")


class TriggerJobRequest(BaseModel):
    targets: list[ScrapeTarget] = Field(..., min_length=1, max_length=40)
    concurrency: int = Field(default=4, ge=1, le=8)


class SchedulerConfigRequest(BaseModel):
    enabled: bool
    interval_minutes: int = Field(default=60, ge=5, le=1440)
    concurrency: int = Field(default=4, ge=1, le=8)
    targets: list[ScrapeTarget] = Field(..., min_length=1, max_length=20)


def _require_admin_token(
    x_admin_token: str | None = Header(default=None),
) -> None:
    """若設定環境變數 NCUT_ADMIN_TOKEN，管理端點須驗證 X-Admin-Token。"""
    expected = os.environ.get("NCUT_ADMIN_TOKEN", "").strip()
    if not expected:
        return
    if not x_admin_token or not secrets.compare_digest(x_admin_token, expected):
        raise HTTPException(status_code=403, detail="需要管理員存取權杖")


def create_app(db_path: str | Path | None = None) -> FastAPI:
    """建立設定完畢的 FastAPI 應用執行個體。"""
    resolved_db = get_db_path(db_path)
    scheduler = TrackerScheduler(resolved_db)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        init_db(resolved_db)
        scheduler.start()
        try:
            yield
        finally:
            await scheduler.stop()

    app = FastAPI(
        title="NCUT 歷年開課人數追蹤與數據分析系統",
        version="0.1.0",
        lifespan=lifespan,
    )
    app.state.db_path = resolved_db
    app.state.scheduler = scheduler

    if STATIC_DIR.exists():
        app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")

    @app.get("/", include_in_schema=False)
    async def index() -> FileResponse:
        return FileResponse(str(STATIC_DIR / "index.html"))

    @app.get("/api/health")
    async def health() -> dict[str, Any]:
        return {
            "status": "ok",
            "db_path": str(resolved_db),
            "scheduler_running": scheduler.is_running,
        }

    @app.get("/api/metadata")
    async def metadata(force_refresh: bool = False) -> dict[str, Any]:
        cached = get_site_metadata(resolved_db)
        if cached is not None and not force_refresh:
            return cached
        try:
            fresh = await fetch_metadata()
            return save_site_metadata(resolved_db, fresh)
        except Exception as exc:
            if cached is not None:
                return {**cached, "warning": f"即時更新失敗，使用快取資料: {exc}"}
            raise HTTPException(status_code=502, detail=f"無法連線至 NCUT 網站: {exc}")

    @app.get("/api/semesters")
    async def semesters() -> dict[str, Any]:
        items = get_semester_observations(resolved_db)
        return {"semesters": items}

    @app.get("/api/analytics/insights")
    async def analytics_insights() -> dict[str, Any]:
        insights = get_cross_semester_insights(resolved_db)
        return {
            "semesters": insights["semesters"],
            "effective_semesters": insights["effective_semesters"],
            "global_prior": insights["global_prior"],
            "benchmarks": insights["benchmarks"],
            "teacher_count": len(insights["teacher_profiles"]),
        }

    @app.get("/api/analytics/teachers")
    async def analytics_teachers(
        q: str = Query(default=""),
        schyy: str = Query(default=""),
        smt: str = Query(default=""),
        division: str = Query(default=""),
        department: str = Query(default=""),
        grade: str = Query(default=""),
        section: str = Query(default=""),
        include_common: bool = Query(default=False),
        sort_by: str = Query(default="composite_drop_rate"),
        sort_dir: str = Query(default="desc"),
        min_effective_courses: int = Query(default=0, ge=0),
        only_with_drop_data: bool = Query(default=False),
        page: int = Query(default=1, ge=1),
        page_size: int = Query(default=50, ge=1, le=200),
    ) -> dict[str, Any]:
        return query_teachers(
            resolved_db,
            q=q,
            schyy=schyy,
            smt=smt,
            division=division,
            department=department,
            grade=grade,
            section=section,
            include_common=include_common,
            sort_by=sort_by,
            sort_dir=sort_dir,
            min_effective_courses=min_effective_courses,
            only_with_drop_data=only_with_drop_data,
            page=page,
            page_size=page_size,
        )

    @app.get("/api/analytics/teachers/{teacher_name:path}")
    async def analytics_teacher_profile(teacher_name: str) -> dict[str, Any]:
        data = get_teacher_profile(resolved_db, teacher_name=teacher_name)
        if data is None:
            raise HTTPException(status_code=404, detail="找不到指定教師")
        return data

    @app.get("/api/analytics/overview")
    async def analytics_overview(
        schyy: str = Query(...),
        smt: str = Query(...),
        division: str = Query(default=""),
        department: str = Query(default=""),
        grade: str = Query(default=""),
        section: str = Query(default=""),
        include_common: bool = Query(default=False),
        course_type: str = Query(default=""),
        class_name: str = Query(default=""),
    ) -> dict[str, Any]:
        return compute_overview(
            resolved_db,
            schyy=schyy,
            smt=smt,
            division=division,
            department=department,
            grade=grade,
            section=section,
            include_common=include_common,
            course_type=course_type,
            class_name=class_name,
        )

    @app.get("/api/analytics/courses")
    async def analytics_courses(
        schyy: str = Query(...),
        smt: str = Query(...),
        q: str = Query(default=""),
        division: str = Query(default=""),
        department: str = Query(default=""),
        grade: str = Query(default=""),
        section: str = Query(default=""),
        include_common: bool = Query(default=False),
        course_type: str = Query(default=""),
        status: str = Query(default=""),
        dptcd: str = Query(default=""),
        class_name: str = Query(default=""),
        sort_by: str = Query(default="fill_rate"),
        sort_dir: str = Query(default="desc"),
        page: int = Query(default=1, ge=1),
        page_size: int = Query(default=50, ge=1, le=500),
    ) -> dict[str, Any]:
        return query_courses(
            resolved_db,
            schyy=schyy,
            smt=smt,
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
            sort_by=sort_by,
            sort_dir=sort_dir,
            page=page,
            page_size=page_size,
        )

    @app.get("/api/analytics/courses/{schyy}/{smt}/{code}/history")
    async def analytics_course_history(schyy: str, smt: str, code: str) -> dict[str, Any]:
        data = get_course_history(resolved_db, schyy=schyy, smt=smt, code=code)
        if data is None:
            raise HTTPException(status_code=404, detail="找不到指定課程")
        return data

    @app.get("/api/analytics/courses/{schyy}/{smt}/{code}/decision")
    async def analytics_course_decision(schyy: str, smt: str, code: str) -> dict[str, Any]:
        data = get_course_decision_detail(resolved_db, schyy=schyy, smt=smt, code=code)
        if data is None:
            raise HTTPException(status_code=404, detail="找不到指定課程")
        return data

    @app.get("/api/analytics/rankings")
    async def analytics_rankings(
        schyy: str = Query(...),
        smt: str = Query(...),
        limit: int = Query(default=25, ge=5, le=100),
    ) -> dict[str, Any]:
        return compute_rankings(resolved_db, schyy=schyy, smt=smt, limit=limit)

    @app.get("/api/analytics/drops")
    async def analytics_drops(
        schyy: str = Query(...),
        smt: str = Query(...),
        subject: str = Query(default=""),
        teacher: str = Query(default=""),
        division: str = Query(default=""),
        department: str = Query(default=""),
        grade: str = Query(default=""),
        section: str = Query(default=""),
        include_common: bool = Query(default=False),
        class_name: str = Query(default=""),
    ) -> dict[str, Any]:
        return compute_drop_analysis(
            resolved_db,
            schyy=schyy,
            smt=smt,
            subject=subject,
            teacher=teacher,
            division=division,
            department=department,
            grade=grade,
            section=section,
            include_common=include_common,
            class_name=class_name,
        )

    @app.get("/api/analytics/heatmap")
    async def analytics_heatmap(
        schyy: str = Query(...),
        smt: str = Query(...),
        division: str = Query(default=""),
        department: str = Query(default=""),
        grade: str = Query(default=""),
        section: str = Query(default=""),
        include_common: bool = Query(default=False),
        course_type: str = Query(default=""),
        class_name: str = Query(default=""),
    ) -> dict[str, Any]:
        return compute_heatmap(
            resolved_db,
            schyy=schyy,
            smt=smt,
            division=division,
            department=department,
            grade=grade,
            section=section,
            include_common=include_common,
            course_type=course_type,
            class_name=class_name,
        )

    @app.get("/api/analytics/historical")
    async def analytics_historical(
        keyword: str = Query(default=""),
        teacher: str = Query(default=""),
    ) -> dict[str, Any]:
        return compute_historical_trends(
            resolved_db, keyword=keyword, teacher=teacher
        )

    @app.get("/api/analytics/compare")
    async def analytics_compare(
        base_schyy: str = Query(...),
        base_smt: str = Query(...),
        compare: str | None = Query(default=None),
        subject: str = Query(default=""),
        teacher: str = Query(default=""),
    ) -> dict[str, Any]:
        compare_list: list[tuple[str, str]] | None = None
        if compare is not None:
            compare_list = []
            for tok in compare.split(","):
                part = tok.strip()
                if "-" in part:
                    y, s = part.split("-", 1)
                    if y.strip() and s.strip():
                        compare_list.append((y.strip(), s.strip()))
        return compute_semester_comparison(
            resolved_db,
            base_schyy=base_schyy,
            base_smt=base_smt,
            compare_semesters=compare_list,
            subject=subject,
            teacher=teacher,
        )

    @app.get("/api/export/csv")
    async def api_export_csv(
        schyy: str = Query(...),
        smt: str = Query(...),
        q: str = Query(default=""),
        division: str = Query(default=""),
        department: str = Query(default=""),
        grade: str = Query(default=""),
        section: str = Query(default=""),
        include_common: bool = Query(default=False),
        course_type: str = Query(default=""),
        status: str = Query(default=""),
        class_name: str = Query(default=""),
    ) -> Response:
        content = export_courses_csv(
            resolved_db,
            schyy=schyy,
            smt=smt,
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
        filename = f"ncut_courses_{schyy}_{smt}.csv"
        return Response(
            content=content,
            media_type="text/csv; charset=utf-8",
            headers={"Content-Disposition": f'attachment; filename="{filename}"'},
        )

    @app.get("/api/export/json")
    async def api_export_json(
        schyy: str = Query(...),
        smt: str = Query(...),
        q: str = Query(default=""),
        division: str = Query(default=""),
        department: str = Query(default=""),
        grade: str = Query(default=""),
        section: str = Query(default=""),
        include_common: bool = Query(default=False),
        course_type: str = Query(default=""),
        status: str = Query(default=""),
        class_name: str = Query(default=""),
    ) -> JSONResponse:
        payload = export_courses_json(
            resolved_db,
            schyy=schyy,
            smt=smt,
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
        filename = f"ncut_courses_{schyy}_{smt}.json"
        return JSONResponse(
            content=payload,
            headers={"Content-Disposition": f'attachment; filename="{filename}"'},
        )

    @app.get("/api/jobs/status", dependencies=[Depends(_require_admin_token)])
    async def jobs_status() -> dict[str, Any]:
        return scheduler.get_status()

    @app.post("/api/jobs/trigger", dependencies=[Depends(_require_admin_token)])
    async def jobs_trigger(body: TriggerJobRequest) -> dict[str, Any]:
        ok = scheduler.trigger_scrape(
            targets=[t.model_dump() for t in body.targets],
            concurrency=body.concurrency,
        )
        if not ok:
            raise HTTPException(status_code=409, detail="目前已有抓取任務正在執行中")
        return {"started": True, "status": scheduler.get_status()}

    @app.post("/api/jobs/cancel", dependencies=[Depends(_require_admin_token)])
    async def jobs_cancel() -> dict[str, Any]:
        cancelled = scheduler.cancel_active()
        return {"cancelled": cancelled}

    @app.put("/api/scheduler/config", dependencies=[Depends(_require_admin_token)])
    async def update_scheduler_config(body: SchedulerConfigRequest) -> dict[str, Any]:
        cfg = scheduler.update_config(
            enabled=body.enabled,
            interval_minutes=body.interval_minutes,
            concurrency=body.concurrency,
            targets=[t.model_dump() for t in body.targets],
        )
        return {"scheduler_config": cfg}

    return app
