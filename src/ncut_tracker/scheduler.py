"""內建 asyncio 背景常駐排程與手動/批次抓取任務管理器。"""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

from .db import (
    create_scrape_run,
    finish_scrape_run,
    get_scheduler_config,
    get_scrape_runs,
    get_site_metadata,
    local_now_iso,
    save_scheduler_config,
    save_scraped_courses,
    save_site_metadata,
    update_scrape_run_progress,
)
from .scraper import fetch_metadata, is_auto_value, resolve_target_semester, scrape_semester


class TrackerScheduler:
    """管理週期性背景抓取與手動佇列抓取，確保同一時間不重疊執行。"""

    def __init__(self, db_path: str | Path | None = None) -> None:
        self.db_path = db_path
        self._lock = asyncio.Lock()
        self._stop_event = asyncio.Event()
        self._wake_event = asyncio.Event()
        self._cancel_event = asyncio.Event()
        self._loop_task: asyncio.Task[None] | None = None
        self._batch_task: asyncio.Task[None] | None = None
        self._active_job: dict[str, Any] | None = None
        self._pending_targets: list[dict[str, Any]] = []
        self._last_error: str | None = None

    def start(self) -> None:
        """啟動背景排程迴圈。"""
        if self._loop_task is None or self._loop_task.done():
            self._stop_event.clear()
            self._loop_task = asyncio.create_task(self._scheduler_loop())

    async def stop(self) -> None:
        """安全停止排程與目前正在執行的抓取任務。"""
        self._stop_event.set()
        self._cancel_event.set()
        self._wake_event.set()
        for task in (self._batch_task, self._loop_task):
            if task is not None and not task.done():
                task.cancel()
                try:
                    await task
                except asyncio.CancelledError:
                    pass
        self._batch_task = None
        self._loop_task = None

    @property
    def is_running(self) -> bool:
        return self._lock.locked() or (
            self._batch_task is not None and not self._batch_task.done()
        )

    def get_status(self) -> dict[str, Any]:
        """取得目前任務執行進度、排程設定與近期任務紀錄。"""
        return {
            "is_running": self.is_running,
            "active_job": self._active_job,
            "pending_targets": list(self._pending_targets),
            "last_error": self._last_error,
            "scheduler_config": get_scheduler_config(self.db_path),
            "recent_runs": get_scrape_runs(self.db_path, limit=25),
        }

    def update_config(
        self,
        *,
        enabled: bool,
        interval_minutes: int,
        concurrency: int,
        targets: list[dict[str, Any]],
    ) -> dict[str, Any]:
        """更新背景排程設定並喚醒排程迴圈套用。"""
        cfg = save_scheduler_config(
            self.db_path,
            enabled=enabled,
            interval_minutes=interval_minutes,
            concurrency=concurrency,
            targets=targets,
        )
        self._wake_event.set()
        return cfg

    def trigger_scrape(
        self,
        *,
        targets: list[dict[str, Any]],
        concurrency: int = 4,
    ) -> bool:
        """非阻塞觸發單一或批次抓取任務；若已在執行中回傳 False。"""
        if self.is_running:
            return False
        self._cancel_event.clear()
        self._last_error = None
        self._pending_targets = list(targets)
        self._batch_task = asyncio.create_task(
            self._execute_batch(list(targets), concurrency)
        )
        return True

    def cancel_active(self) -> bool:
        """要求中止目前的抓取作業。"""
        if not self.is_running:
            return False
        self._cancel_event.set()
        self._pending_targets = []
        return True

    async def _scheduler_loop(self) -> None:
        while not self._stop_event.is_set():
            cfg = get_scheduler_config(self.db_path)
            if not cfg["enabled"]:
                self._wake_event.clear()
                try:
                    await self._wake_event.wait()
                except asyncio.CancelledError:
                    return
                continue

            wait_seconds = max(60, int(cfg["interval_minutes"]) * 60)
            self._wake_event.clear()
            try:
                await asyncio.wait_for(self._wake_event.wait(), timeout=wait_seconds)
                # 設定更新喚醒後重新讀取設定
                continue
            except asyncio.TimeoutError:
                pass
            except asyncio.CancelledError:
                return

            if self._stop_event.is_set():
                return

            cfg = get_scheduler_config(self.db_path)
            if cfg["enabled"] and cfg["targets"] and not self.is_running:
                self._cancel_event.clear()
                await self._execute_batch(list(cfg["targets"]), int(cfg["concurrency"]))

    async def _execute_batch(
        self, targets: list[dict[str, Any]], concurrency: int
    ) -> None:
        async with self._lock:
            self._pending_targets = list(targets)
            try:
                uses_auto = any(
                    is_auto_value(t.get("schyy")) or is_auto_value(t.get("smt"))
                    for t in targets
                )
                meta = None if uses_auto else get_site_metadata(self.db_path)
                if meta is None:
                    try:
                        meta = save_site_metadata(self.db_path, await fetch_metadata())
                    except Exception:
                        meta = None

                while self._pending_targets:
                    if self._cancel_event.is_set() or self._stop_event.is_set():
                        break
                    target = self._pending_targets.pop(0)
                    await self._run_single_target(target, concurrency, meta)
            finally:
                self._active_job = None
                self._pending_targets = []

    async def _run_single_target(
        self,
        target: dict[str, Any],
        concurrency: int,
        meta: dict[str, Any] | None,
    ) -> None:
        raw_schyy = str(target.get("schyy", "auto"))
        raw_smt = str(target.get("smt", "auto"))
        if is_auto_value(raw_schyy) or is_auto_value(raw_smt):
            try:
                schyy, smt, resolved_meta = await resolve_target_semester(
                    schyy=raw_schyy,
                    smt=raw_smt,
                    metadata=meta,
                )
                if resolved_meta is not None:
                    meta = resolved_meta
            except Exception as exc:
                self._last_error = str(exc)
                return
        else:
            schyy = raw_schyy.strip()
            smt = raw_smt.strip()

        scope_type = str(target.get("scope_type", "all"))
        scope_value = str(target.get("scope_value", ""))

        run_id = create_scrape_run(
            self.db_path,
            schyy=schyy,
            smt=smt,
            scope_type=scope_type,
            scope_value=scope_value,
        )
        self._active_job = {
            "run_id": run_id,
            "schyy": schyy,
            "smt": smt,
            "scope_type": scope_type,
            "scope_value": scope_value,
            "completed_pages": 0,
            "total_pages": 0,
            "courses_count": 0,
            "message": "正在初始化連線...",
            "started_at": local_now_iso(),
        }

        async def _on_progress(
            completed: int, total: int, courses_count: int, message: str
        ) -> None:
            if self._active_job is not None:
                self._active_job.update(
                    {
                        "completed_pages": completed,
                        "total_pages": total,
                        "courses_count": courses_count,
                        "message": message,
                    }
                )
            update_scrape_run_progress(
                self.db_path,
                run_id,
                total_pages=total,
                completed_pages=completed,
                courses_count=courses_count,
            )

        try:
            result = await scrape_semester(
                schyy=schyy,
                smt=smt,
                scope_type=scope_type,
                scope_value=scope_value,
                concurrency=concurrency,
                metadata=meta,
                cancel_event=self._cancel_event,
                on_progress=_on_progress,
            )
            if result.cancelled:
                finish_scrape_run(
                    self.db_path,
                    run_id,
                    status="cancelled",
                    total_pages=result.total_pages,
                    completed_pages=result.completed_pages,
                    courses_count=len(result.courses),
                    error_message="使用者手動中止任務",
                )
                return

            saved = save_scraped_courses(
                self.db_path,
                run_id=run_id,
                schyy=schyy,
                smt=smt,
                courses=result.courses,
            )
            finish_scrape_run(
                self.db_path,
                run_id,
                status="completed",
                total_pages=result.total_pages,
                completed_pages=result.completed_pages,
                courses_count=saved,
            )
        except Exception as exc:
            self._last_error = str(exc)
            cur_total = (self._active_job or {}).get("total_pages", 0)
            cur_done = (self._active_job or {}).get("completed_pages", 0)
            cur_cnt = (self._active_job or {}).get("courses_count", 0)
            finish_scrape_run(
                self.db_path,
                run_id,
                status="failed",
                total_pages=cur_total,
                completed_pages=cur_done,
                courses_count=cur_cnt,
                error_message=str(exc),
            )
