# 勤益選課數據觀測站（NCUT Course Insights）

[![CI](https://github.com/xydesu/ncut-course-tracker/actions/workflows/ci.yml/badge.svg)](https://github.com/xydesu/ncut-course-tracker/actions/workflows/ci.yml)
[![Scrape & Deploy Pages](https://github.com/xydesu/ncut-course-tracker/actions/workflows/scrape-and-deploy.yml/badge.svg)](https://github.com/xydesu/ncut-course-tracker/actions/workflows/scrape-and-deploy.yml)
![Python 3.12+](https://img.shields.io/badge/python-3.12%2B-blue)

針對國立勤益科技大學歷年開課查詢系統（`https://nmsd.ncut.edu.tw/wbcmss/Query/HistoryCourseView`）設計的課程人數追蹤與選退選數據分析平台。透過定時抓取多時間點選課人數快照並存入本機 SQLite 資料庫，提供選取率（滿班率）、退選率、換手流動率、教師跨學期表現、上課時段熱力分佈與跨學期對比，並支援輸出純靜態網站部署至 GitHub Pages。

線上觀測站：<https://xydesu.github.io/ncut-course-tracker/>

> **資料聲明**：本專案為非官方之公開開課統計整理工具，實際開課異動、名額與選課資格請以學校教務系統公告為準。

## 核心功能

### 選課決策四分頁儀表板

- **課程查詢（預設首頁）**：支援代碼／課名／老師／科別／備註關鍵字搜尋，提供「學制 → 科別 → 年級 → 班級」四層聯動篩選（「含通識／全校共選」可一併納入共同課程，篩選條件跨分頁同步）、修別與選課狀態篩選（超收、已額滿、熱門搶手、正常選課、低於下限停開風險、零人選修、無上限），以及多條件排序。點擊任一課程可開啟**四區選課決策詳情**：
  1. 本課關鍵指標與本學期人數折線趨勢（含歷次快照男女與人數明細）
  2. 授課老師綜合退選率與修別／課名拆解
  3. 歷年同課紀錄（全校全部老師 vs 本課老師）
  4. 本學期同課名其他老師橫向比較
  另支援勾選最多 **4 門課程**進行並排比較。
- **老師檔案與排行**：跨學期彙總教師綜合退選率排行，支援學制／科別／年級／班級聯動篩選與「僅顯示有退選觀測資料」過濾；點擊教師可展開依修別與依課名拆解及歷年開課明細。
- **上課時段熱力圖**：呈現週一至週日 × 第 1 至 14 節的 `7 × 14` 時段矩陣，可切換「總修課人次」、「開課數量」與「平均選取率」指標，點擊任一時段格檢視該時段代表課程。
- **全校總覽與跨學期對比**：提供 KPI 摘要、選取率區間分佈圖、歷次觀測總選課人次與平均選取率趨勢、各修別與各學制統計表，以及「單學期 vs 多學期」並排對比（可再依科目或教師篩選）。
- **報表匯出與外觀設定**：支援一鍵下載 UTF-8 BOM `.csv`（相容 Excel 直接開啟）與結構化 `.json`，介面支援淺色／深色／跟隨系統三段主題切換。

### 抓取與排程引擎

- **多模式非同步抓取**：支援「全校課程」、「指定學制（自動展開所屬系所）」與「指定系所代碼」三種範圍模式，以及 `auto` 自動偵測最新已開課之正規學年度／學期。各 worker 使用獨立工作階段與 Token，支援斷線重試與手動中止。
- **內建 Web 背景排程**：透過 FastAPI + asyncio 排程器執行週期性抓取（5～1440 分鐘）與手動佇列任務；設定可選環境變數 `NCUT_ADMIN_TOKEN` 保護管理端點。
- **零後端靜態站點建置**：透過 `build-site` 將各學期課程指標、歷史快照、跨學期洞見與匯出檔輸出為純靜態資源包，並為 CSS/JS 注入內容雜湊版本號防止快取。

## 統計指標與口徑說明

- **選取率（滿班率）**：`已選人數 / 人數上限`
- **自高點退選率**：`(歷史最高人數 - 最新人數) / 歷史最高人數`（累積至少 2 次快照且高點人數 > 0 時計算）
- **累計退選率**：`累計減少人次 / (初始人數 + 累計增加人次)`
- **換手流動率**：`(累計增加人次 + 累計減少人次) / 人數基準`
- **綜合退選率（貝氏平滑）**：整合「自高點退選率（50%）+ 累計退選率（35%）+ 換手流動率上限截斷 100%（15%）」，並以該學期高點人數加權均值為先驗進行貝氏平滑（先驗權重 `m = 15`）以抑制小班樣本波動；群組與教師彙總採高點人數加權。
- **排除與基準規則**：高點人數為 0 的課程不計入退選率（避免誤判）；教師跨學期綜合退選率僅納入實際發生人數變動的有效觀測學期（排除 0 變動舊學期）；相對基準優先採同修別平均（樣本不足 20 門時改採全校平均）。
- **其他欄位**：超收人數、剩餘名額、男女比例與停開風險預警（低於開課下限）。

## 環境準備與安裝

需求：`Python 3.12+`（相依套件：`beautifulsoup4`、`fastapi`、`httpx`、`uvicorn[standard]`；開發測試：`pytest`）。

```powershell
# 建立虛擬環境並安裝專案與開發相依套件
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -e .
.\.venv\Scripts\python.exe -m pip install pytest
```

若使用 `uv`：

```powershell
uv sync
```

## 快速啟動與 CLI 用法

啟動本機 Web 儀表板與背景排程服務（預設 `http://127.0.0.1:8000`）：

```powershell
.\.venv\Scripts\python.exe -m ncut_tracker.cli serve --host 127.0.0.1 --port 8000
```

安裝後亦可直接使用 `ncut-tracker` 指令。常用子指令如下：

```powershell
# 自動偵測最新已開課之正規學年度／學期並抓取全校課程（預設 --schyy auto --smt auto）
.\.venv\Scripts\python.exe -m ncut_tracker.cli scrape --concurrency 4

# 抓取 115 學年度上學期指定系所（例如 3130 電子工程系）
.\.venv\Scripts\python.exe -m ncut_tracker.cli scrape --schyy 115 --smt 1 --dptcd 3130

# 抓取 115 學年度上學期指定學制（例如 3 四技日間部）
.\.venv\Scripts\python.exe -m ncut_tracker.cli scrape --schyy 115 --smt 1 --divis 3 --concurrency 4

# 抓取 115 學年度上學期全校課程
.\.venv\Scripts\python.exe -m ncut_tracker.cli scrape --schyy 115 --smt 1 --concurrency 4

# 匯出 CSV / JSON 分析報表
.\.venv\Scripts\python.exe -m ncut_tracker.cli export --schyy 115 --smt 1 --format csv --out report_115_1.csv
.\.venv\Scripts\python.exe -m ncut_tracker.cli export --schyy 115 --smt 1 --format json --out report_115_1.json

# 執行 SQLite WAL checkpoint 合併資料檔
.\.venv\Scripts\python.exe -m ncut_tracker.cli checkpoint

# 本機建置 GitHub Pages 純靜態站點
.\.venv\Scripts\python.exe -m ncut_tracker.cli build-site --out _site
```

### 環境變數

| 變數名稱 | 預設值 | 說明 |
| --- | --- | --- |
| `NCUT_TRACKER_DB` | `data/ncut_courses.db` | 覆寫 SQLite 資料庫檔案路徑 |
| `NCUT_ADMIN_TOKEN` | 未設定 | 設定後，管理端點（`/api/jobs/*`、`/api/scheduler/config`）須於請求標頭提供相符的 `X-Admin-Token` |

## 專案結構

```text
src/ncut_tracker/
├── analytics.py       # 選退選指標、貝氏平滑、時段熱力圖、教師與跨學期分析
├── app.py             # FastAPI 應用程式與 REST API 路由
├── cli.py             # 命令列介面（serve / scrape / export / build-site / checkpoint）
├── config.py          # 路徑、URL 與 SSLContext 設定
├── db.py              # SQLite 資料表初始化與快照讀寫
├── scheduler.py       # asyncio 背景定時排程與任務佇列
├── scraper.py         # 非同步爬蟲、學期自動偵測與 HTML 解析器
├── static_builder.py  # GitHub Pages 純靜態資源包建置器
└── static/            # 前端儀表板（index.html / app.js / styles.css）
tests/                 # 分析、API、解析器與靜態建置測試
```

## 測試

```powershell
.\.venv\Scripts\python.exe -m pytest -v
```

## GitHub Actions 自動化與 Pages 部署

專案內建兩份工作流程：

- [ci.yml](.github/workflows/ci.yml)：於 `main` 分支 push 或 pull request 時執行語法編譯檢查（`compileall`）與 `pytest`。
- [scrape-and-deploy.yml](.github/workflows/scrape-and-deploy.yml)：每日凌晨 03:00（UTC+8，即 UTC `0 19 * * *`）自動偵測最新已開課之正規學年度／學期並抓取課程快照；更新後的 SQLite 資料庫以單一最新快照存放於 orphan `data` 分支（避免二進位歷史膨脹），再由 `build-site` 建置靜態網站部署至 GitHub Pages。Push 至 `main` 時僅重建並重新部署靜態站點；亦支援透過 `workflow_dispatch` 手動指定 `run_scrape`、`schyy`、`smt`、`scope_type`、`scope_value` 與 `concurrency`。
