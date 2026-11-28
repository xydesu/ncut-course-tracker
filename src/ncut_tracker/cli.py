"""NCUT 歷年開課追蹤系統命令列介面。"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
from pathlib import Path

import uvicorn

from .analytics import export_courses_csv, export_courses_json
from .app import create_app
from .db import (
    create_scrape_run,
    finish_scrape_run,
    init_db,
    save_scraped_courses,
    save_site_metadata,
    update_scrape_run_progress,
)
from .scraper import fetch_metadata, is_auto_value, resolve_target_semester, scrape_semester
from .static_builder import build_static_site, checkpoint_sqlite


def _configure_stdio_utf8() -> None:
    if sys.stdout and hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    if sys.stderr and hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")


async def _run_cli_scrape(args: argparse.Namespace) -> int:
    db_path = init_db(args.db)
    need_auto = is_auto_value(args.schyy) or is_auto_value(args.smt)

    meta = None
    if need_auto:
        print(
            f"[INFO] 正在偵測 NCUT 最新已開課學年度／學期（設定: {args.schyy}-{args.smt}）...",
            flush=True,
        )
        try:
            resolved_schyy, resolved_smt, meta = await resolve_target_semester(
                schyy=args.schyy,
                smt=args.smt,
            )
        except Exception as exc:
            print(f"[ERROR] 自動偵測最新學期失敗: {exc}", file=sys.stderr, flush=True)
            return 1
        if meta is not None:
            meta = save_site_metadata(db_path, meta)
        print(f"[INFO] 自動偵測目標學期：{resolved_schyy}-{resolved_smt}", flush=True)
    else:
        resolved_schyy = str(args.schyy).strip()
        resolved_smt = str(args.smt).strip()
        if args.divis or args.dptcd:
            print("[INFO] 正在載入 NCUT 學制與系所對照表...", flush=True)
            meta = save_site_metadata(db_path, await fetch_metadata())

    print(f"[START] 目標學期 {resolved_schyy}-{resolved_smt}，資料庫: {db_path}", flush=True)

    if args.dptcd:
        scope_type = "dptcd"
        scope_value = args.dptcd
    elif args.divis:
        scope_type = "divis"
        scope_value = args.divis
    else:
        scope_type = "all"
        scope_value = ""

    run_id = create_scrape_run(
        db_path,
        schyy=resolved_schyy,
        smt=resolved_smt,
        scope_type=scope_type,
        scope_value=scope_value,
    )

    def _progress(done: int, total: int, count: int, msg: str) -> None:
        pct = (done / total * 100.0) if total > 0 else 0.0
        print(
            f"[PROGRESS] [{done}/{total}] ({pct:.1f}%) | 累計課程: {count} | {msg}",
            flush=True,
        )
        update_scrape_run_progress(
            db_path,
            run_id,
            total_pages=total,
            completed_pages=done,
            courses_count=count,
        )

    try:
        res = await scrape_semester(
            schyy=resolved_schyy,
            smt=resolved_smt,
            scope_type=scope_type,
            scope_value=scope_value,
            concurrency=args.concurrency,
            metadata=meta,
            on_progress=_progress,
        )
        saved = save_scraped_courses(
            db_path,
            run_id=run_id,
            schyy=resolved_schyy,
            smt=resolved_smt,
            courses=res.courses,
        )
        finish_scrape_run(
            db_path,
            run_id,
            status="completed",
            total_pages=res.total_pages,
            completed_pages=res.completed_pages,
            courses_count=saved,
        )
        print(
            f"[DONE] Run #{run_id} 完成：共寫入 {saved} 門課程快照（共 {res.completed_pages}/{res.total_pages} 頁）",
            flush=True,
        )
        return 0
    except Exception as exc:
        finish_scrape_run(
            db_path,
            run_id,
            status="failed",
            total_pages=0,
            completed_pages=0,
            courses_count=0,
            error_message=str(exc),
        )
        print(f"[ERROR] 抓取失敗: {exc}", file=sys.stderr, flush=True)
        return 1


def _run_cli_export(args: argparse.Namespace) -> int:
    db_path = init_db(args.db)
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    if args.format == "csv":
        data = export_courses_csv(db_path, schyy=args.schyy, smt=args.smt)
        out_path.write_bytes(data)
    else:
        payload = export_courses_json(db_path, schyy=args.schyy, smt=args.smt)
        out_path.write_text(
            json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8"
        )
    print(f"[DONE] 已匯出報表至 {out_path}", flush=True)
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="ncut-tracker",
        description="國立勤益科技大學歷年開課人數追蹤與選退選分析工具",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_serve = sub.add_parser("serve", help="啟動本機 Web 儀表板與背景排程服務")
    p_serve.add_argument("--host", default="127.0.0.1", help="監聽位址（預設 127.0.0.1）")
    p_serve.add_argument("--port", type=int, default=8000, help="監聽埠號（預設 8000）")
    p_serve.add_argument("--db", default=None, help="SQLite 資料庫路徑")

    p_scrape = sub.add_parser("scrape", help="立即抓取指定學期開課人數快照")
    p_scrape.add_argument(
        "--schyy",
        default="auto",
        help="學年度（例如 115，預設 auto 自動偵測最新已開課學年度）",
    )
    p_scrape.add_argument(
        "--smt",
        default="auto",
        help="學期（1=上, 2=下, 3=暑修一, 4=暑修二，預設 auto 自動偵測最新正規學期）",
    )
    p_scrape.add_argument("--divis", default="", help="指定學制代碼（例如 3=四技日間部）")
    p_scrape.add_argument("--dptcd", default="", help="指定系所代碼（逗號分隔，例如 3130）")
    p_scrape.add_argument("--concurrency", type=int, default=4, help="併發 Session 數（1-8）")
    p_scrape.add_argument("--db", default=None, help="SQLite 資料庫路徑")

    p_export = sub.add_parser("export", help="匯出指定學期選退選分析報表")
    p_export.add_argument("--schyy", required=True, help="學年度")
    p_export.add_argument("--smt", required=True, help="學期")
    p_export.add_argument("--format", choices=["csv", "json"], default="csv", help="輸出格式")
    p_export.add_argument("--out", required=True, help="輸出檔案路徑")
    p_export.add_argument("--db", default=None, help="SQLite 資料庫路徑")

    p_build = sub.add_parser("build-site", help="輸出純靜態網站資料包供 GitHub Pages 部署")
    p_build.add_argument("--out", default="_site", help="輸出目錄（預設 _site）")
    p_build.add_argument("--db", default=None, help="SQLite 資料庫路徑")

    p_ckpt = sub.add_parser("checkpoint", help="執行 SQLite WAL checkpoint 合併資料檔")
    p_ckpt.add_argument("--db", default=None, help="SQLite 資料庫路徑")

    return parser


def main(argv: list[str] | None = None) -> int:
    _configure_stdio_utf8()
    parser = build_parser()
    args = parser.parse_args(argv)

    if args.command == "serve":
        app = create_app(args.db)
        print(
            f"[START] NCUT Course Tracker Web 儀表板已啟動: http://{args.host}:{args.port}",
            flush=True,
        )
        uvicorn.run(app, host=args.host, port=args.port, log_level="info")
        return 0
    if args.command == "scrape":
        return asyncio.run(_run_cli_scrape(args))
    if args.command == "export":
        return _run_cli_export(args)
    if args.command == "build-site":
        info = build_static_site(args.db, args.out)
        print(
            f"[DONE] 已建置靜態網站至 {info['out_dir']}（共 {info['semesters_count']} 學期、{info['total_courses']} 門課程）",
            flush=True,
        )
        return 0
    if args.command == "checkpoint":
        db_p = checkpoint_sqlite(args.db)
        print(f"[DONE] 已完成 SQLite WAL checkpoint: {db_p}", flush=True)
        return 0
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
