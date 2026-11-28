# NCUT 歷年開課人數追蹤與選退選數據分析系統

針對國立勤益科技大學歷年開課查詢（`https://nmsd.ncut.edu.tw/wbcmss/Query/HistoryCourseView`）設計的自動化追蹤與統計分析平台。透過定時抓取多時間點課程選課人數快照並存入本機 SQLite 資料庫，計算選取率（滿班率）、退選率、換手流動率、超收情形、停開風險、時段熱力分佈與跨學期歷年趨勢。

## 核心功能

- **多模式非同步抓取引擎**：支援「全校課程」、「指定學制（自動展開所屬系所）」與「指定系所代碼」三種範圍模式；各 worker 使用獨立工作階段與 Token 並支援斷線重試與手動中止。
- **內建 Web 背景定時排程**：啟動 Web 服務後即可在介面設定自動追蹤週期（5～1440 分鐘）與目標學期，免開終端機手動輪詢即可持續累積時間序列快照。
- **多維度選退選指標**：
  - **選取率（滿班率）**：`已選人數 / 人數上限`
  - **自高點退選率**：`(歷史最高人數 - 最新人數) / 歷史最高人數`（累積至少 2 次快照後啟用）
  - **累計退選率**：`累計減少人次 / (初始人數 + 累計增加人次)`
  - **換手流動率**：`(累計增加人次 + 累計減少人次) / 人數基準`
  - **綜合退選率（貝氏平滑）**：整合「自高點退選率（50%）+ 累計退選率（35%）+ 換手流動率（上限截斷 100%，15%）」，並以該學期人數加權均值為先驗進行貝氏平滑（先驗權重 $m = 15$）以抑制小班樣本波動；群組與排行彙總採高點人數加權。
  - **其他指標**：超收人數、剩餘名額、男女比例、停開風險預警（低於下限）、教師授課人氣排行、`7 × 14` 上課時段熱力圖與跨學年度歷年比較。
- **本機互動式儀表板與報表匯出**：提供 6 大分析分頁與單課歷史折線圖，並支援一鍵匯出含 UTF-8 BOM 的 `.csv`（可用 Excel 直接開啟）與結構化 `.json`。

## 環境準備與啟動

專案使用 `Python 3.12+` 與 `httpx`、`beautifulsoup4`、`fastapi`、`uvicorn`。

```powershell
# 啟動本機 Web 儀表板與背景排程服務（預設 http://127.0.0.1:8000）
.\.venv\Scripts\python.exe -m ncut_tracker.cli serve --host 127.0.0.1 --port 8000
```

啟動後以瀏覽器開啟 `http://127.0.0.1:8000` 即可使用。

## 命令列用法（CLI）

```powershell
# 自動偵測最新已開課之正規學年度／學期並抓取全校課程（預設 --schyy auto --smt auto）
.\.venv\Scripts\python.exe -m ncut_tracker.cli scrape --concurrency 4

# 立即抓取 115 學年度上學期指定系所（例如 3130 電子工程系）
.\.venv\Scripts\python.exe -m ncut_tracker.cli scrape --schyy 115 --smt 1 --dptcd 3130

# 立即抓取 115 學年度上學期指定學制（例如 3 四技日間部）
.\.venv\Scripts\python.exe -m ncut_tracker.cli scrape --schyy 115 --smt 1 --divis 3 --concurrency 4

# 立即抓取 115 學年度上學期全校課程
.\.venv\Scripts\python.exe -m ncut_tracker.cli scrape --schyy 115 --smt 1 --concurrency 4

# 匯出 CSV / JSON 分析報表
.\.venv\Scripts\python.exe -m ncut_tracker.cli export --schyy 115 --smt 1 --format csv --out report_115_1.csv
```

## 測試

```powershell
.\.venv\Scripts\python.exe -m pytest -v
```

## GitHub Actions 自動抓取與 GitHub Pages 靜態部署

專案內建兩份 GitHub Actions 工作流程：

- [ci.yml](.github/workflows/ci.yml)：於 `main` 分支 push 或 pull request 時執行語法編譯檢查與 `pytest`。
- [scrape-and-deploy.yml](.github/workflows/scrape-and-deploy.yml)：每日凌晨 03:00（UTC+8，即 UTC `0 19 * * *`）自動偵測最新已開課之正規學年度／學期（略過尚未開課的未來學年度，保留舊學期歷史資料）並定時抓取 NCUT 課程資料，將更新後的 SQLite 資料庫以單一最新快照保存於獨立 `data` 分支（避免二進位歷史膨脹），並透過 `build-site` 指令輸出純靜態資源包部署至 GitHub Pages（亦支援 `workflow_dispatch` 手動指定學期或使用 `auto`）。

本機手動建置靜態站點：

```powershell
.\.venv\Scripts\python.exe -m ncut_tracker.cli build-site --out _site
```
