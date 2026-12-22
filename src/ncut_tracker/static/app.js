(() => {
  const CLASS_FILTER_STORAGE_KEY = "ncut_class_filter_v1";
  const THEME_STORAGE_KEY = "ncut_theme_v1";
  const COMPARE_STORAGE_KEY = "ncut_compare_list_v1";
  const MAX_COMPARE_ITEMS = 4;
  const VALID_THEMES = new Set(["light", "dark", "system"]);

  function loadCompareList() {
    try {
      const raw = window.localStorage.getItem(COMPARE_STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.slice(0, MAX_COMPARE_ITEMS) : [];
    } catch (_) {
      return [];
    }
  }

  function saveCompareList(list) {
    try {
      window.localStorage.setItem(COMPARE_STORAGE_KEY, JSON.stringify(list.slice(0, MAX_COMPARE_ITEMS)));
    } catch (_) {}
  }

  function loadSavedThemePref() {
    try {
      const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
      if (VALID_THEMES.has(saved)) return saved;
    } catch (_) {}
    return "system";
  }

  function saveThemePref(pref) {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, pref);
    } catch (_) {}
  }

  function getSystemPrefersDark() {
    return Boolean(
      window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches
    );
  }

  function resolveEffectiveTheme(pref) {
    if (pref === "dark") return "dark";
    if (pref === "light") return "light";
    return getSystemPrefersDark() ? "dark" : "light";
  }

  function loadSavedClassFilter() {
    const empty = { division: "", department: "", grade: "", section: "", includeCommon: false };
    try {
      const raw = window.localStorage.getItem(CLASS_FILTER_STORAGE_KEY);
      if (!raw) return empty;
      const parsed = JSON.parse(raw);
      return {
        division: typeof parsed?.division === "string" ? parsed.division : "",
        department: typeof parsed?.department === "string" ? parsed.department : "",
        grade: typeof parsed?.grade === "string" ? parsed.grade : "",
        section: typeof parsed?.section === "string" ? parsed.section : "",
        includeCommon: Boolean(parsed?.includeCommon),
      };
    } catch (_) {
      return empty;
    }
  }

  function saveClassFilter(val) {
    try {
      window.localStorage.setItem(CLASS_FILTER_STORAGE_KEY, JSON.stringify(val));
    } catch (_) {}
  }

  const state = {
    semesters: [],
    currentSchyy: "",
    currentSmt: "",
    activeTab: "courses",
    coursePage: 1,
    teacherPage: 1,
    teacherProfileName: "",
    insightsMeta: null,
    currentModalCourse: null,
    compareItems: loadCompareList(),
    classFilter: loadSavedClassFilter(),
    dropSubject: "",
    dropTeacher: "",
    dropOptions: null,
    filterOptions: null,
    compareBase: "",
    compareList: null,
    compareSubject: "",
    compareTeacher: "",
    themePref: loadSavedThemePref(),
    effectiveTheme: "light",
    charts: {},
    chartBuilders: {},
    lastHeatmapData: null,
  };

  const SMT_LABELS = {
    "1": "上學期",
    "2": "下學期",
    "3": "暑修一",
    "4": "暑修二",
  };

  const STATUS_BADGE = {
    over_enrolled: ["超收", "badge-danger"],
    full: ["已額滿", "badge-warning"],
    high_demand: ["熱門", "badge-info"],
    normal: ["正常", "badge-success"],
    under_minimum: ["停開風險", "badge-danger"],
    zero: ["零人", "badge-neutral"],
    unlimited: ["無上限", "badge-neutral"],
  };

  function $(id) {
    return document.getElementById(id);
  }

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function fmtPct(ratio) {
    if (ratio === null || ratio === undefined) return "—";
    return `${(ratio * 100).toFixed(1)}%`;
  }

  function fmtNum(n) {
    if (n === null || n === undefined) return "—";
    return Number(n).toLocaleString("zh-TW");
  }

  function fmtDelta(d) {
    if (d === null || d === undefined || d === 0) return "0";
    return d > 0 ? `+${d}` : `${d}`;
  }

  const COMPOSITE_WEIGHT_DROP = 0.50;
  const COMPOSITE_WEIGHT_CUMULATIVE = 0.35;
  const COMPOSITE_WEIGHT_CHURN = 0.15;
  const COMPOSITE_PRIOR_STRENGTH = 15;
  const COMPOSITE_TOOLTIP =
    "綜合退選率 = 貝氏平滑(自高點×50% + 累計×35% + 換手(上限100%)×15%，先驗 m=15)，群組採高點人數加權";
  const BENCHMARK_MIN_SAMPLE_PEAK = 5;

  function computeRawCompositeDropJs(dropRate, cumulativeDropRate, churnRate) {
    const parts = [];
    if (dropRate !== null && dropRate !== undefined) {
      parts.push([COMPOSITE_WEIGHT_DROP, Number(dropRate)]);
    }
    if (cumulativeDropRate !== null && cumulativeDropRate !== undefined) {
      parts.push([COMPOSITE_WEIGHT_CUMULATIVE, Number(cumulativeDropRate)]);
    }
    if (churnRate !== null && churnRate !== undefined) {
      parts.push([COMPOSITE_WEIGHT_CHURN, Math.min(Number(churnRate), 1.0)]);
    }
    if (!parts.length) return null;
    const totalWeight = parts.reduce((acc, [w]) => acc + w, 0);
    const weightedSum = parts.reduce((acc, [w, v]) => acc + w * v, 0);
    return Number((weightedSum / totalWeight).toFixed(4));
  }

  function applyBayesianShrinkageJs(rawRate, sampleSize, priorRate, priorStrength = COMPOSITE_PRIOR_STRENGTH) {
    if (rawRate === null || rawRate === undefined) return null;
    if (priorRate === null || priorRate === undefined) return Number(Number(rawRate).toFixed(4));
    const n = Math.max(0, Number(sampleSize) || 0);
    return Number(((n * Number(rawRate) + priorStrength * Number(priorRate)) / (n + priorStrength)).toFixed(4));
  }

  function getItemRawCompositeJs(item) {
    if (item.raw_composite_drop_rate !== undefined) return item.raw_composite_drop_rate;
    return computeRawCompositeDropJs(item.drop_rate, item.cumulative_drop_rate, item.churn_rate);
  }

  function computeCompositePriorJs(courses) {
    let totalPeak = 0;
    let weightedSum = 0;
    for (const c of courses) {
      const raw = getItemRawCompositeJs(c);
      const peak = Number(c.peak_registered || 0);
      if (raw !== null && raw !== undefined && peak > 0) {
        totalPeak += peak;
        weightedSum += peak * Number(raw);
      }
    }
    if (totalPeak <= 0) return null;
    return Number((weightedSum / totalPeak).toFixed(4));
  }

  function computeGroupCompositeDropJs(items, priorRate) {
    let totalPeak = 0;
    let weightedSum = 0;
    for (const x of items) {
      const raw = getItemRawCompositeJs(x);
      const peak = Number(x.peak_registered || 0);
      if (raw !== null && raw !== undefined && peak > 0) {
        totalPeak += peak;
        weightedSum += peak * Number(raw);
      }
    }
    if (totalPeak <= 0) {
      return { raw_composite_drop_rate: null, composite_drop_rate: null };
    }
    const rawGroup = Number((weightedSum / totalPeak).toFixed(4));
    const smoothed = applyBayesianShrinkageJs(rawGroup, totalPeak, priorRate);
    return { raw_composite_drop_rate: rawGroup, composite_drop_rate: smoothed };
  }

  function formatCompositeTooltip(item) {
    if (!item) return COMPOSITE_TOOLTIP;
    const comp = fmtPct(item.composite_drop_rate);
    const raw = fmtPct(item.raw_composite_drop_rate);
    const peak = item.total_peak_registered !== undefined ? item.total_peak_registered : item.peak_registered;
    const parts = [
      `綜合退選率（貝氏平滑 m=15）：${comp}`,
      `原始綜合退選率：${raw}`,
      `高點人數：${fmtNum(peak ?? 0)} 人`,
      `組成：自高點 ${fmtPct(item.drop_rate)} × 50% + 累計 ${fmtPct(item.cumulative_drop_rate)} × 35% + 換手 ${fmtPct(item.churn_rate)} (上限100%) × 15%`,
    ];
    return parts.join("\n");
  }

  function renderCompositeCell(rate, rawRate, peakCount, detailTitle) {
    if (rate === null || rate === undefined) {
      return `<span title="${escapeHtml(detailTitle || COMPOSITE_TOOLTIP)}">—</span>`;
    }
    const showRawSub =
      rawRate !== null &&
      rawRate !== undefined &&
      Math.abs(Number(rawRate) - Number(rate)) >= 0.005;
    const subHtml = showRawSub
      ? `<div class="metric-sub">原始 ${fmtPct(rawRate)}${peakCount !== null && peakCount !== undefined ? ` ・ 高點${fmtNum(peakCount)}` : ""}</div>`
      : "";
    return `<div title="${escapeHtml(detailTitle || COMPOSITE_TOOLTIP)}"><div>${fmtPct(rate)}</div>${subHtml}</div>`;
  }

  function showToast(msg, isError = false) {
    const box = $("toastContainer");
    const el = document.createElement("div");
    el.className = isError ? "toast toast-error" : "toast";
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(() => el.remove(), 4200);
  }

  const IS_STATIC_MODE =
    document.querySelector('meta[name="ncut-data-mode"]')?.getAttribute("content") === "static";

  const staticCache = {
    semesters: null,
    insights: null,
    bundles: new Map(),
  };

  async function fetchJsonDirect(url, options = {}) {
    const resp = await fetch(url, options);
    if (!resp.ok) {
      let detail = `HTTP ${resp.status}`;
      try {
        const data = await resp.json();
        if (data.detail) detail = data.detail;
      } catch (_) {}
      throw new Error(detail);
    }
    return resp.json();
  }

  async function getStaticSemesters() {
    if (!staticCache.semesters) {
      staticCache.semesters = await fetchJsonDirect("./data/semesters.json", { cache: "no-cache" });
    }
    return staticCache.semesters;
  }

  async function getStaticBundle(schyy, smt) {
    const key = `${schyy}-${smt}`;
    if (!staticCache.bundles.has(key)) {
      staticCache.bundles.set(
        key,
        await fetchJsonDirect(`./data/${key}/bundle.json`, { cache: "no-cache" })
      );
    }
    return staticCache.bundles.get(key);
  }

  async function getStaticInsights() {
    if (!staticCache.insights) {
      staticCache.insights = await fetchJsonDirect("./data/insights.json", { cache: "no-cache" });
    }
    return staticCache.insights;
  }

  function resolveBenchmarkJs(benchmarks, courseType) {
    const ct = String(courseType || "").trim();
    if (ct && benchmarks?.by_course_type?.[ct]) return benchmarks.by_course_type[ct];
    return benchmarks?.overall || null;
  }

  function classifyDropLevelJs(rate, benchmark, sampleSize = null) {
    if (rate === null || rate === undefined || !benchmark) {
      return {
        level: "no_data",
        label: "無資料",
        diff: null,
        benchmark_scope: benchmark?.scope || "",
        benchmark_mean: benchmark?.mean ?? null,
      };
    }
    const meanVal = Number(benchmark.mean);
    const rateVal = Number(rate);
    const diff = Number((rateVal - meanVal).toFixed(4));
    if (sampleSize !== null && sampleSize !== undefined && Number(sampleSize) < BENCHMARK_MIN_SAMPLE_PEAK) {
      return {
        level: "low_sample",
        label: "樣本少",
        diff,
        benchmark_scope: benchmark.scope || "全校平均",
        benchmark_mean: Number(meanVal.toFixed(4)),
      };
    }
    let level = "normal";
    let label = "普通";
    if (rateVal <= meanVal * 0.65 && diff <= -0.0015) {
      level = "low";
      label = "偏低";
    } else if (rateVal >= meanVal * 1.6 && diff >= 0.003) {
      level = "high";
      label = "偏高";
    }
    return {
      level,
      label,
      diff,
      benchmark_scope: benchmark.scope || "全校平均",
      benchmark_mean: Number(meanVal.toFixed(4)),
    };
  }

  function enrichCourseWithInsightsJs(item, obsInfo, insights) {
    const hasDrop = obsInfo ? Boolean(obsInfo.has_drop_data) : item.raw_composite_drop_rate !== null;
    const peakVal = Number(item.peak_registered || 0);
    const benchmarks = insights?.benchmarks || {};
    const ctBench = resolveBenchmarkJs(benchmarks, item.course_type);
    const courseRate = hasDrop && peakVal > 0 ? item.composite_drop_rate : null;
    const courseRawRate = hasDrop && peakVal > 0 ? item.raw_composite_drop_rate : null;
    const cls = classifyDropLevelJs(courseRate, ctBench, peakVal);
    const names = splitTeachersJs(item.teacher);
    const primary = names[0] || "";
    const tMap = insights?._teacherMap;
    const tSum = primary && tMap ? tMap.get(primary) : null;
    const tPeak = tSum ? Number(tSum.effective_peak_registered || 0) : 0;
    const tCls = tSum ? classifyDropLevelJs(tSum.composite_drop_rate, benchmarks.overall || null, tPeak) : { level: "no_data", label: "無資料" };

    return {
      ...item,
      composite_drop_rate: courseRate,
      raw_composite_drop_rate: courseRawRate,
      semester_has_drop_data: hasDrop,
      benchmark_level: cls.level,
      benchmark_label: cls.label,
      benchmark_scope: cls.benchmark_scope,
      benchmark_mean: cls.benchmark_mean,
      benchmark_diff: cls.diff,
      teacher_name_primary: primary,
      teacher_composite_drop_rate: tSum ? tSum.composite_drop_rate : null,
      teacher_raw_composite_drop_rate: tSum ? tSum.raw_composite_drop_rate : null,
      teacher_benchmark_level: tCls.level,
      teacher_benchmark_label: tCls.label,
      teacher_effective_course_count: tSum ? tSum.effective_course_count : 0,
      teacher_effective_peak_registered: tPeak,
      teacher_effective_semester_count: tSum ? tSum.effective_semester_count : 0,
      teacher_total_course_count: tSum ? tSum.total_course_count : 0,
      teacher_snapshot_count: tSum ? tSum.max_snapshot_count : 0,
    };
  }

  function getStaticTeacherMap(insights) {
    if (!insights._teacherMap) {
      insights._teacherMap = new Map((insights.teachers || []).map((t) => [t.teacher, t]));
    }
    return insights._teacherMap;
  }

  function aggregateDropMetricsJs(items, priorRate) {
    const valid = items.filter((x) => x.raw_composite_drop_rate !== null && x.raw_composite_drop_rate !== undefined && (x.peak_registered || 0) > 0);
    const totalPeak = valid.reduce((a, x) => a + (x.peak_registered || 0), 0);
    const dropFromPeak = valid.reduce((a, x) => a + (x.drop_from_peak || 0), 0);
    const totalInit = valid.reduce((a, x) => a + (x.initial_registered || 0), 0);
    const totalAdds = valid.reduce((a, x) => a + (x.cumulative_adds || 0), 0);
    const totalDrops = valid.reduce((a, x) => a + (x.cumulative_drops || 0), 0);
    const totalCap = valid.reduce((a, x) => a + (x.cap !== null && x.cap > 0 ? x.cap : (x.peak_registered || 0)), 0);
    let rawComp = null;
    let smoothedComp = null;
    if (valid.length && totalPeak > 0) {
      rawComp = Number((valid.reduce((a, x) => a + x.peak_registered * x.raw_composite_drop_rate, 0) / totalPeak).toFixed(4));
      smoothedComp = applyBayesianShrinkageJs(rawComp, totalPeak, priorRate);
    }
    const totalEver = totalInit + totalAdds;
    return {
      effective_course_count: valid.length,
      effective_peak_registered: totalPeak,
      drop_from_peak: dropFromPeak,
      drop_rate: valid.length && totalPeak > 0 ? Number((dropFromPeak / totalPeak).toFixed(4)) : null,
      cumulative_adds: totalAdds,
      cumulative_drops: totalDrops,
      cumulative_drop_rate: valid.length && totalEver > 0 ? Number((totalDrops / totalEver).toFixed(4)) : null,
      churn_rate: valid.length && totalCap > 0 ? Number(((totalAdds + totalDrops) / totalCap).toFixed(4)) : null,
      raw_composite_drop_rate: rawComp,
      composite_drop_rate: smoothedComp,
    };
  }

  function benchmarkBadgeHtml(level, label, scope = "", mean = null, diff = null) {
    const cls =
      level === "low" ? "bench-low"
      : level === "high" ? "bench-high"
      : level === "low_sample" ? "bench-low-sample"
      : level === "normal" ? "bench-normal"
      : "bench-none";
    const parts = [];
    if (level === "low_sample") parts.push(`高點人數不足 ${BENCHMARK_MIN_SAMPLE_PEAK} 人，僅供參考`);
    if (scope) parts.push(`基準：${scope}${mean !== null && mean !== undefined ? ` ${fmtPct(mean)}` : ""}`);
    if (diff !== null && diff !== undefined) {
      const pp = diff * 100;
      parts.push(`差值：${pp >= 0 ? "+" : ""}${pp.toFixed(2)} pp`);
    }
    const titleAttr = parts.length ? ` title="${escapeHtml(parts.join(" ・ "))}"` : "";
    return `<span class="bench-badge ${cls}"${titleAttr}>${escapeHtml(label || "無資料")}</span>`;
  }

  function compareCourseKey(schyy, smt, code) {
    return `${schyy}-${smt}:${code}`;
  }

  function isInCompareList(schyy, smt, code) {
    const k = compareCourseKey(schyy, smt, code);
    return state.compareItems.some((item) => item.key === k);
  }

  function syncCompareDock() {
    const dock = $("compareDock");
    if (!dock) return;
    const count = state.compareItems.length;
    dock.classList.toggle("hidden", count === 0);
    $("compareDockText").textContent = `已加入 ${count} / ${MAX_COMPARE_ITEMS} 門比較`;
    const modalBtn = $("btnModalToggleCompare");
    if (modalBtn && state.currentModalCourse) {
      const c = state.currentModalCourse;
      modalBtn.textContent = isInCompareList(c.schyy, c.smt, c.code) ? "移出比較" : "加入比較";
    }
  }

  function toggleCompareCourse(courseObj) {
    const key = compareCourseKey(courseObj.schyy, courseObj.smt, courseObj.code);
    const idx = state.compareItems.findIndex((x) => x.key === key);
    if (idx >= 0) {
      state.compareItems.splice(idx, 1);
      showToast(`已從比較清單移除「${courseObj.title_zh}」`);
    } else {
      if (state.compareItems.length >= MAX_COMPARE_ITEMS) {
        showToast(`最多只能同時比較 ${MAX_COMPARE_ITEMS} 門課程`, true);
        return false;
      }
      state.compareItems.push({
        key,
        schyy: courseObj.schyy,
        smt: courseObj.smt,
        code: courseObj.code,
        title_zh: courseObj.title_zh,
        teacher: courseObj.teacher || "",
        course_type: courseObj.course_type || "",
        class_name: courseObj.class_name || "",
        schedule_raw: courseObj.schedule_raw || "",
        registered: courseObj.registered,
        cap: courseObj.cap,
        fill_rate: courseObj.fill_rate,
        composite_drop_rate: courseObj.semester_has_drop_data === false ? null : courseObj.composite_drop_rate,
        benchmark_level: courseObj.benchmark_level || "no_data",
        benchmark_label: courseObj.benchmark_label || "無資料",
        teacher_composite_drop_rate: courseObj.teacher_composite_drop_rate ?? null,
        teacher_benchmark_level: courseObj.teacher_benchmark_level || "no_data",
        teacher_benchmark_label: courseObj.teacher_benchmark_label || "無資料",
        teacher_effective_course_count: courseObj.teacher_effective_course_count || 0,
        teacher_effective_semester_count: courseObj.teacher_effective_semester_count || 0,
      });
      showToast(`已加入比較：「${courseObj.title_zh}」`);
    }
    saveCompareList(state.compareItems);
    syncCompareDock();
    return true;
  }

  function openCompareModal() {
    const body = $("compareModalBody");
    if (!state.compareItems.length) {
      body.innerHTML = `<p class="meta-note">目前尚未加入任何比較課程。</p>`;
    } else {
      body.innerHTML = `<div class="compare-grid-cards">${state.compareItems
        .map(
          (c) => `
          <div class="compare-card">
            <div class="compare-card-head">
              <div>
                <div class="mono-num metric-sub">${escapeHtml(c.schyy)}-${escapeHtml(c.smt)} ・ ${escapeHtml(c.code)}</div>
                <div class="compare-card-title">${escapeHtml(c.title_zh)}</div>
              </div>
              <button type="button" class="btn btn-ghost btn-sm" data-remove-compare="${escapeHtml(c.key)}">移除</button>
            </div>
            <div class="compare-card-row"><span class="compare-card-label">授課老師</span><span class="compare-card-val">${escapeHtml(c.teacher || "—")}</span></div>
            <div class="compare-card-row"><span class="compare-card-label">修別 / 班級</span><span class="compare-card-val">${escapeHtml(c.course_type || "—")} / ${escapeHtml(c.class_name || "—")}</span></div>
            <div class="compare-card-row"><span class="compare-card-label">上課時段</span><span class="compare-card-val">${escapeHtml(c.schedule_raw || "未排")}</span></div>
            <div class="compare-card-row"><span class="compare-card-label">已選 / 上限</span><span class="compare-card-val">${fmtNum(c.registered)} / ${c.cap ?? "不限"}（${fmtPct(c.fill_rate)}）</span></div>
            <div class="compare-card-row"><span class="compare-card-label">本課退選率</span><span class="compare-card-val">${fmtPct(c.composite_drop_rate)} ${benchmarkBadgeHtml(c.benchmark_level, c.benchmark_label)}</span></div>
            <div class="compare-card-row"><span class="compare-card-label">老師綜合退選率</span><span class="compare-card-val">${fmtPct(c.teacher_composite_drop_rate)} ${benchmarkBadgeHtml(c.teacher_benchmark_level, c.teacher_benchmark_label)}</span></div>
            <div class="compare-card-row"><span class="compare-card-label">老師樣本</span><span class="compare-card-val">${fmtNum(c.teacher_effective_course_count)} 門 / ${fmtNum(c.teacher_effective_semester_count)} 學期</span></div>
          </div>`
        )
        .join("")}</div>`;
    }
    $("compareModal").classList.remove("hidden");
  }

  function renderObsBanner(containerId, obs, effectiveSemesters = []) {
    const el = $(containerId);
    if (!el) return;
    if (!obs && (!effectiveSemesters || !effectiveSemesters.length)) {
      el.classList.add("hidden");
      return;
    }
    const effText = effectiveSemesters.length
      ? `目前有效退選觀測學期：${effectiveSemesters.join("、")}`
      : "目前尚無具備人數變動之有效退選觀測學期";
    const isWarn = obs ? !obs.has_drop_data : false;
    el.classList.toggle("obs-warn", isWarn);
    el.classList.remove("hidden");
    const obsLabel = obs ? obs.observation_label : "";
    el.innerHTML = `
      <span><strong>當前學期狀態：</strong>${escapeHtml(obsLabel || "—")}</span>
      <span class="meta-note">${escapeHtml(effText)}</span>
    `;
  }

  function splitTeachersJs(raw) {
    return String(raw || "")
      .split(/[,、/]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  const DIVISION_ORDER = [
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
  ];
  const GRADE_ORDER = ["一年級", "二年級", "三年級", "四年級", "五年級", "不分年級"];
  const SECTION_ORDER = ["甲班", "乙班", "丙班", "丁班", "戊班", "合班", "不分班"];
  const SPECIFIC_SECTIONS = new Set(["甲班", "乙班", "丙班", "丁班", "戊班", "合班"]);
  const COMMON_DEPARTMENTS = new Set([
    "通識教育中心",
    "體育室",
    "軍訓室（國防教育）",
    "語言中心（全校共選）",
    "全校共同 / 跨系選修",
    "大一共同分級課程",
  ]);

  function rankComparator(orderList) {
    const rank = new Map(orderList.map((v, i) => [v, i]));
    return (a, b) => {
      const ra = rank.has(a) ? rank.get(a) : 999;
      const rb = rank.has(b) ? rank.get(b) : 999;
      return ra !== rb ? ra - rb : a.localeCompare(b, "zh-Hant");
    };
  }

  function buildHierarchyFromCoursesJs(courses) {
    const rawTree = new Map();
    const divsSet = new Set();
    for (const c of courses) {
      const dv = String(c.division_name || "").trim();
      const dept = String(c.department || "").trim();
      if (!dv || !dept) continue;
      divsSet.add(dv);
      if (!rawTree.has(dv)) rawTree.set(dv, new Map());
      const deptMap = rawTree.get(dv);
      if (!deptMap.has(dept)) deptMap.set(dept, new Map());
      const gradeMap = deptMap.get(dept);
      const grades = Array.isArray(c.grades) && c.grades.length ? c.grades : ["不分年級"];
      const sections = Array.isArray(c.sections) && c.sections.length ? c.sections : ["不分班"];
      for (const g of grades) {
        if (!gradeMap.has(g)) gradeMap.set(g, new Set());
        const secSet = gradeMap.get(g);
        for (const s of sections) secSet.add(s);
      }
    }
    const divisions = Array.from(divsSet).sort(rankComparator(DIVISION_ORDER));
    const gradeCmp = rankComparator(GRADE_ORDER);
    const secCmp = rankComparator(SECTION_ORDER);
    const hierarchy = {};
    for (const dv of divisions) {
      const deptMap = rawTree.get(dv);
      hierarchy[dv] = {};
      for (const dept of Array.from(deptMap.keys()).sort((a, b) => a.localeCompare(b, "zh-Hant"))) {
        const gradeMap = deptMap.get(dept);
        hierarchy[dv][dept] = {};
        for (const g of Array.from(gradeMap.keys()).sort(gradeCmp)) {
          const allSecs = Array.from(gradeMap.get(g));
          const specific = allSecs.filter((s) => SPECIFIC_SECTIONS.has(s));
          const visible = specific.length ? specific : allSecs;
          hierarchy[dv][dept][g] = visible.sort(secCmp);
        }
      }
    }
    return { divisions, hierarchy };
  }

  function filterCourseListJs(
    items,
    { q = "", division = "", department = "", grade = "", section = "", includeCommon = false, courseType = "", status = "", className = "" }
  ) {
    const qNorm = q.trim().toLowerCase();
    const clsQ = className.trim();
    const deptQ = department.trim();
    const gradeQ = grade.trim();
    const sectionQ = section.trim();
    const exactCls = Boolean(clsQ) && items.some((c) => String(c.class_name || "").trim() === clsQ);
    return items.filter((c) => {
      if (division && c.division_name !== division) return false;
      if (courseType && c.course_type !== courseType) return false;
      if (status && c.enrollment_status !== status) return false;

      const itemDept = String(c.department || "");
      const itemGrades = Array.isArray(c.grades) ? c.grades : [];
      const itemSections = Array.isArray(c.sections) ? c.sections : [];
      const isCommonItem = Boolean(c.is_common || COMMON_DEPARTMENTS.has(itemDept));
      const matchedAsCommon = Boolean(
        includeCommon && deptQ && !COMMON_DEPARTMENTS.has(deptQ) && isCommonItem
      );

      if (deptQ && itemDept !== deptQ && !matchedAsCommon) return false;

      if (gradeQ) {
        if (matchedAsCommon) {
          if (!itemGrades.includes(gradeQ) && !itemGrades.includes("不分年級")) return false;
        } else if (!itemGrades.includes(gradeQ)) {
          return false;
        }
      }

      if (sectionQ && !matchedAsCommon) {
        if (SPECIFIC_SECTIONS.has(sectionQ)) {
          if (!itemSections.includes(sectionQ) && !itemSections.includes("不分班")) return false;
        } else if (!itemSections.includes(sectionQ)) {
          return false;
        }
      }

      if (clsQ) {
        const itemCls = String(c.class_name || "").trim();
        if (exactCls) {
          if (itemCls !== clsQ) return false;
        } else if (!itemCls.toLowerCase().includes(clsQ.toLowerCase())) {
          return false;
        }
      }
      if (qNorm) {
        const hay = `${c.code} ${c.title_zh} ${c.title_en} ${c.teacher} ${c.class_name} ${c.department || ""} ${c.note}`.toLowerCase();
        if (!hay.includes(qNorm)) return false;
      }
      return true;
    });
  }

  function summarizeDropGroupJs(items, runsCount = 0, priorRate = null) {
    const capped = items.filter((x) => x.cap !== null && x.cap > 0);
    const frs = capped.map((x) => x.fill_rate).filter((v) => v !== null && v !== undefined);
    const multi = items.filter((x) => x.snapshot_count >= 2);
    const totalRegistered = items.reduce((a, x) => a + x.registered, 0);
    const totalCap = capped.reduce((a, x) => a + x.cap, 0);
    const totalPeak = items.reduce((a, x) => a + x.peak_registered, 0);
    const multiPeak = multi.reduce((a, x) => a + x.peak_registered, 0);
    const multiDrop = multi.reduce((a, x) => a + x.drop_from_peak, 0);
    const multiInit = multi.reduce((a, x) => a + x.initial_registered, 0);
    const multiAdds = multi.reduce((a, x) => a + x.cumulative_adds, 0);
    const multiDrops = multi.reduce((a, x) => a + x.cumulative_drops, 0);
    const multiCap = multi.reduce((a, x) => a + (x.cap !== null && x.cap > 0 ? x.cap : x.peak_registered), 0);
    const totalEver = multiInit + multiAdds;
    const compStats = computeGroupCompositeDropJs(items, priorRate);
    return {
      course_count: items.length,
      total_cap: totalCap,
      total_peak_registered: totalPeak,
      total_registered: totalRegistered,
      drop_from_peak: multi.length ? multiDrop : 0,
      drop_rate: multi.length && multiPeak > 0 ? Number((multiDrop / multiPeak).toFixed(4)) : null,
      cumulative_adds: multiAdds,
      cumulative_drops: multiDrops,
      cumulative_drop_rate: multi.length && totalEver > 0 ? Number((multiDrops / totalEver).toFixed(4)) : null,
      churn_rate: multi.length && multiCap > 0 ? Number(((multiAdds + multiDrops) / multiCap).toFixed(4)) : null,
      raw_composite_drop_rate: compStats.raw_composite_drop_rate,
      composite_drop_rate: compStats.composite_drop_rate,
      avg_fill_rate: frs.length ? Number((frs.reduce((a, b) => a + b, 0) / frs.length).toFixed(4)) : null,
      snapshot_runs_count: runsCount,
    };
  }

  function parseScheduleSlotsJs(raw) {
    if (!raw) return [];
    const letterMap = { A: 11, B: 12, C: 13, D: 14 };
    const toPeriod = (tok) => {
      const u = tok.trim().toUpperCase();
      if (letterMap[u]) return letterMap[u];
      const n = Number(u);
      return Number.isInteger(n) && n >= 1 && n <= 14 ? n : null;
    };
    const re = /([一二三四五六日])\s+([0-9A-Za-z]{1,2})(?:\s*[-~～]\s*([0-9A-Za-z]{1,2}))?/g;
    const seen = new Set();
    const out = [];
    let m;
    while ((m = re.exec(raw)) !== null) {
      const day = m[1];
      const p1 = toPeriod(m[2]);
      let p2 = m[3] ? toPeriod(m[3]) : p1;
      if (p1 === null) continue;
      if (p2 === null || p2 < p1) p2 = p1;
      for (let p = p1; p <= Math.min(p2, 14); p++) {
        const key = `${day}:${p}`;
        if (!seen.has(key)) {
          seen.add(key);
          out.push([day, p]);
        }
      }
    }
    return out;
  }

  function buildOptionsFromCoursesJs(courses) {
    const allSubjects = new Set();
    const allTeachers = new Set();
    const subjToTch = new Map();
    const tchToSubj = new Map();
    for (const c of courses) {
      const subj = (c.title_zh || "").trim();
      if (subj) allSubjects.add(subj);
      for (const t of splitTeachersJs(c.teacher)) {
        allTeachers.add(t);
        if (subj) {
          if (!subjToTch.has(subj)) subjToTch.set(subj, new Set());
          subjToTch.get(subj).add(t);
          if (!tchToSubj.has(t)) tchToSubj.set(t, new Set());
          tchToSubj.get(t).add(subj);
        }
      }
    }
    const objFromMap = (mp) => {
      const res = {};
      for (const [k, s] of mp.entries()) res[k] = Array.from(s).sort();
      return res;
    };
    return {
      subjects: Array.from(allSubjects).sort(),
      teachers: Array.from(allTeachers).sort(),
      subject_teachers: objFromMap(subjToTch),
      teacher_subjects: objFromMap(tchToSubj),
    };
  }

  function computeRunTimelineJs(bundle, allowedCodes) {
    const runs = bundle.runs || [];
    const histories = bundle.histories || {};
    const byRun = new Map();
    for (const code of allowedCodes) {
      for (const h of histories[code] || []) {
        if (!byRun.has(h.run_id)) byRun.set(h.run_id, []);
        byRun.get(h.run_id).push(h);
      }
    }
    const out = [];
    let prevTotal = null;
    for (const r of runs) {
      const rs = byRun.get(r.id) || [];
      if (!rs.length) continue;
      const totReg = rs.reduce((a, x) => a + x.registered, 0);
      const frs = rs.filter((x) => x.cap && x.cap > 0).map((x) => x.registered / x.cap);
      const delta = prevTotal !== null ? totReg - prevTotal : 0;
      prevTotal = totReg;
      out.push({
        run_id: r.id,
        captured_at: r.captured_at,
        course_count: rs.length,
        total_registered: totReg,
        avg_fill_rate: frs.length ? Number((frs.reduce((a, b) => a + b, 0) / frs.length).toFixed(4)) : null,
        delta_from_prev: delta,
      });
    }
    return out;
  }

  async function staticApiDispatch(url) {
    const parsed = new URL(url, window.location.href);
    const p = parsed.pathname;
    const sp = parsed.searchParams;

    if (p.endsWith("/api/semesters")) {
      return getStaticSemesters();
    }

    const includeCommonParam = sp.get("include_common") === "1" || sp.get("include_common") === "true";

    if (p.endsWith("/api/analytics/overview")) {
      const bundle = await getStaticBundle(sp.get("schyy"), sp.get("smt"));
      const all = bundle.courses || [];
      const priorRate =
        bundle.composite_drop_prior !== undefined
          ? bundle.composite_drop_prior
          : computeCompositePriorJs(all);
      const filtered = filterCourseListJs(all, {
        division: sp.get("division") || "",
        department: sp.get("department") || "",
        grade: sp.get("grade") || "",
        section: sp.get("section") || "",
        includeCommon: includeCommonParam,
        courseType: sp.get("course_type") || "",
        className: sp.get("class_name") || "",
      });
      const capped = filtered.filter((x) => x.cap !== null && x.cap > 0);
      const frs = capped.map((x) => x.fill_rate).filter((v) => v !== null).sort((a, b) => a - b);
      const totalReg = filtered.reduce((a, x) => a + x.registered, 0);
      const totalCap = capped.reduce((a, x) => a + x.cap, 0);
      const capReg = capped.reduce((a, x) => a + x.registered, 0);
      const drs = filtered.filter((x) => x.drop_rate !== null && x.peak_registered >= 5).map((x) => x.drop_rate);
      const compStats = computeGroupCompositeDropJs(filtered, priorRate);
      const med = frs.length
        ? frs.length % 2
          ? frs[(frs.length - 1) / 2]
          : (frs[frs.length / 2 - 1] + frs[frs.length / 2]) / 2
        : null;

      const buckets = [
        { label: "0%", count: 0 },
        { label: "1%-25%", count: 0 },
        { label: "25%-50%", count: 0 },
        { label: "50%-75%", count: 0 },
        { label: "75%-99%", count: 0 },
        { label: "100% 滿班", count: 0 },
        { label: ">100% 超收", count: 0 },
        { label: "無上限", count: 0 },
      ];
      for (const m of filtered) {
        const fr = m.fill_rate;
        if (fr === null || fr === undefined) buckets[7].count++;
        else if (fr === 0) buckets[0].count++;
        else if (fr < 0.25) buckets[1].count++;
        else if (fr < 0.5) buckets[2].count++;
        else if (fr < 0.75) buckets[3].count++;
        else if (fr < 1.0) buckets[4].count++;
        else if (fr === 1.0) buckets[5].count++;
        else buckets[6].count++;
      }

      const groupBy = (key, fallback) => {
        const map = new Map();
        for (const m of filtered) {
          const k = m[key] || fallback;
          if (!map.has(k)) map.set(k, []);
          map.get(k).push(m);
        }
        return Array.from(map.entries())
          .map(([name, g]) => {
            const gc = g.filter((x) => x.cap !== null && x.cap > 0);
            const gfr = gc.map((x) => x.fill_rate).filter((v) => v !== null);
            const gdr = g.filter((x) => x.drop_rate !== null && x.peak_registered >= 5).map((x) => x.drop_rate);
            const gComp = computeGroupCompositeDropJs(g, priorRate);
            return {
              name,
              course_count: g.length,
              total_registered: g.reduce((a, x) => a + x.registered, 0),
              total_capacity: gc.reduce((a, x) => a + x.cap, 0),
              avg_fill_rate: gfr.length ? Number((gfr.reduce((a, b) => a + b, 0) / gfr.length).toFixed(4)) : null,
              full_count: g.filter((x) => x.enrollment_status === "full" || x.enrollment_status === "over_enrolled").length,
              avg_drop_rate: gdr.length ? Number((gdr.reduce((a, b) => a + b, 0) / gdr.length).toFixed(4)) : null,
              composite_drop_rate: gComp.composite_drop_rate,
              raw_composite_drop_rate: gComp.raw_composite_drop_rate,
            };
          })
          .sort((a, b) => b.course_count - a.course_count || b.total_registered - a.total_registered);
      };

      const runs = bundle.runs || [];
      return {
        schyy: bundle.schyy,
        smt: bundle.smt,
        kpis: {
          total_courses: filtered.length,
          courses_with_cap: capped.length,
          total_registered: totalReg,
          total_capacity: totalCap,
          overall_fill_rate: totalCap > 0 ? Number((capReg / totalCap).toFixed(4)) : null,
          avg_fill_rate: frs.length ? Number((frs.reduce((a, b) => a + b, 0) / frs.length).toFixed(4)) : null,
          median_fill_rate: med !== null ? Number(med.toFixed(4)) : null,
          over_enrolled_courses: filtered.filter((x) => x.enrollment_status === "over_enrolled").length,
          full_courses: filtered.filter((x) => x.enrollment_status === "full" || x.enrollment_status === "over_enrolled").length,
          under_minimum_courses: filtered.filter((x) => x.enrollment_status === "under_minimum").length,
          zero_courses: filtered.filter((x) => x.enrollment_status === "zero").length,
          snapshot_runs_count: runs.length,
          avg_drop_rate: drs.length ? Number((drs.reduce((a, b) => a + b, 0) / drs.length).toFixed(4)) : null,
          composite_drop_rate: compStats.composite_drop_rate,
          raw_composite_drop_rate: compStats.raw_composite_drop_rate,
          composite_drop_prior: priorRate,
          total_cumulative_adds: filtered.reduce((a, x) => a + x.cumulative_adds, 0),
          total_cumulative_drops: filtered.reduce((a, x) => a + x.cumulative_drops, 0),
          latest_captured_at: runs.length ? runs[runs.length - 1].captured_at : null,
        },
        fill_rate_histogram: buckets,
        by_course_type: groupBy("course_type", "未標註"),
        by_division: groupBy("division_name", "其他/未分類"),
        run_timeline: computeRunTimelineJs(bundle, new Set(filtered.map((x) => x.code))),
        filter_options: (() => {
          const { divisions, hierarchy } = buildHierarchyFromCoursesJs(all);
          return {
            divisions,
            hierarchy,
            course_types: Array.from(new Set(all.map((x) => x.course_type).filter(Boolean))).sort(),
          };
        })(),
      };
    }

    if (p.endsWith("/api/analytics/insights")) {
      const insights = await getStaticInsights();
      return {
        semesters: insights.semesters || [],
        effective_semesters: insights.effective_semesters || [],
        global_prior: insights.global_prior,
        benchmarks: insights.benchmarks,
        teacher_count: (insights.teachers || []).length,
      };
    }

    if (p.endsWith("/api/analytics/teachers")) {
      const insights = await getStaticInsights();
      const qNorm = (sp.get("q") || "").trim().toLowerCase();
      const onlyValid = sp.get("only_with_drop_data") === "1" || sp.get("only_with_drop_data") === "true";
      const minEff = Number(sp.get("min_effective_courses") || 0);
      const sortBy = sp.get("sort_by") || "composite_drop_rate";
      const reverse = (sp.get("sort_dir") || "desc") !== "asc";
      const fDiv = sp.get("division") || "";
      const fDept = sp.get("department") || "";
      const fGrade = sp.get("grade") || "";
      const fSec = sp.get("section") || "";
      const fSchyy = sp.get("schyy") || "";
      const fSmt = sp.get("smt") || "";

      let allowedTeachers = null;
      if (fDiv || fDept || fGrade || fSec) {
        allowedTeachers = new Set();
        const semData = await getStaticSemesters();
        const targetSems =
          fSchyy && fSmt
            ? [{ schyy: fSchyy, smt: fSmt }]
            : semData.semesters || [];
        const bundles = await Promise.all(targetSems.map((s) => getStaticBundle(s.schyy, s.smt)));
        for (const b of bundles) {
          const matched = filterCourseListJs(b.courses || [], {
            division: fDiv,
            department: fDept,
            grade: fGrade,
            section: fSec,
            includeCommon: includeCommonParam,
          });
          for (const mc of matched) {
            for (const tn of splitTeachersJs(mc.teacher)) allowedTeachers.add(tn);
          }
        }
      }

      const filtered = (insights.teachers || []).filter((t) => {
        if (allowedTeachers !== null && !allowedTeachers.has(t.teacher)) return false;
        if (onlyValid && (t.composite_drop_rate === null || t.composite_drop_rate === undefined)) return false;
        if ((t.effective_course_count || 0) < minEff) return false;
        if (qNorm) {
          const hay = `${t.teacher} ${(t.departments || []).join(" ")}`.toLowerCase();
          if (!hay.includes(qNorm)) return false;
        }
        return true;
      });
      const nonNull = filtered.filter((x) => x[sortBy] !== null && x[sortBy] !== undefined);
      const nulls = filtered.filter((x) => x[sortBy] === null || x[sortBy] === undefined);
      let ordered;
      if (sortBy === "composite_drop_rate") {
        const cmp = (a, b) => (reverse ? b[sortBy] - a[sortBy] : a[sortBy] - b[sortBy]);
        const sufficient = nonNull.filter((x) => Number(x.effective_peak_registered || 0) >= BENCHMARK_MIN_SAMPLE_PEAK).sort(cmp);
        const lowSample = nonNull.filter((x) => Number(x.effective_peak_registered || 0) < BENCHMARK_MIN_SAMPLE_PEAK).sort(cmp);
        ordered = sufficient.concat(lowSample, nulls);
      } else {
        nonNull.sort((a, b) => {
          const av = a[sortBy];
          const bv = b[sortBy];
          if (typeof av === "string") return reverse ? bv.localeCompare(av) : av.localeCompare(bv);
          return reverse ? bv - av : av - bv;
        });
        ordered = nonNull.concat(nulls);
      }
      const pageSize = Math.max(1, Number(sp.get("page_size") || 50));
      const totalPages = Math.max(1, Math.ceil(ordered.length / pageSize));
      const page = Math.max(1, Math.min(totalPages, Number(sp.get("page") || 1)));
      return {
        items: ordered.slice((page - 1) * pageSize, page * pageSize),
        total: ordered.length,
        page,
        page_size: pageSize,
        total_pages: totalPages,
        global_prior: insights.global_prior,
        effective_semesters: insights.effective_semesters || [],
        benchmarks: insights.benchmarks,
      };
    }

    const teacherProfMatch = p.match(/\/api\/analytics\/teachers\/(.+)$/);
    if (teacherProfMatch) {
      const targetName = decodeURIComponent(teacherProfMatch[1]).trim();
      const [insights, semData] = await Promise.all([getStaticInsights(), getStaticSemesters()]);
      const tMap = getStaticTeacherMap(insights);
      const baseProf = tMap.get(targetName);
      if (!baseProf) throw new Error("找不到指定教師");
      const sems = semData.semesters || [];
      const bundles = await Promise.all(sems.map((s) => getStaticBundle(s.schyy, s.smt)));
      const courses = [];
      const bySubj = new Map();
      const globalPrior = insights.global_prior;
      bundles.forEach((b, idx) => {
        const semMeta = sems[idx];
        const hasDrop = Boolean(b.observation?.has_drop_data ?? semMeta?.has_drop_data);
        for (const c of b.courses || []) {
          if (!splitTeachersJs(c.teacher).includes(targetName)) continue;
          const compact = {
            ...c,
            label: `${c.schyy}-${c.smt}`,
            has_drop_data: hasDrop,
            drop_rate: hasDrop ? c.drop_rate : null,
            composite_drop_rate: hasDrop ? c.composite_drop_rate : null,
            raw_composite_drop_rate: hasDrop ? c.raw_composite_drop_rate : null,
          };
          courses.push(compact);
          const subj = String(c.title_zh || c.raw_title || "").trim();
          if (subj) {
            if (!bySubj.has(subj)) bySubj.set(subj, []);
            bySubj.get(subj).push(compact);
          }
        }
      });
      const by_subject = Array.from(bySubj.entries())
        .map(([subject, items]) => {
          const eff = items.filter((x) => x.has_drop_data && x.raw_composite_drop_rate !== null);
          const agg = aggregateDropMetricsJs(eff, globalPrior);
          const ct = items[0]?.course_type || "";
          const cls = classifyDropLevelJs(agg.composite_drop_rate, resolveBenchmarkJs(insights.benchmarks, ct));
          const frs = items.map((x) => x.fill_rate).filter((v) => v !== null && v !== undefined);
          return {
            subject,
            course_type: ct,
            semesters: Array.from(new Set(items.map((x) => x.label))).sort().reverse(),
            course_count: items.length,
            total_registered: items.reduce((a, x) => a + (x.registered || 0), 0),
            avg_fill_rate: frs.length ? Number((frs.reduce((a, b) => a + b, 0) / frs.length).toFixed(4)) : null,
            ...agg,
            benchmark_level: cls.level,
            benchmark_label: cls.label,
            benchmark_diff: cls.diff,
          };
        })
        .sort((a, b) => (b.composite_drop_rate ?? -1) - (a.composite_drop_rate ?? -1) || b.course_count - a.course_count);
      return {
        ...baseProf,
        by_subject,
        courses,
        global_prior: globalPrior,
        effective_semesters: insights.effective_semesters || [],
        benchmarks: insights.benchmarks,
      };
    }

    if (p.endsWith("/api/analytics/courses")) {
      const [bundle, insights] = await Promise.all([
        getStaticBundle(sp.get("schyy"), sp.get("smt")),
        getStaticInsights(),
      ]);
      getStaticTeacherMap(insights);
      const obsInfo = bundle.observation || (insights.semesters || []).find((s) => s.label === `${sp.get("schyy")}-${sp.get("smt")}`) || null;
      const filtered = filterCourseListJs(bundle.courses || [], {
        q: sp.get("q") || "",
        division: sp.get("division") || "",
        department: sp.get("department") || "",
        grade: sp.get("grade") || "",
        section: sp.get("section") || "",
        includeCommon: includeCommonParam,
        courseType: sp.get("course_type") || "",
        status: sp.get("status") || "",
        className: sp.get("class_name") || "",
      }).map((c) => enrichCourseWithInsightsJs(c, obsInfo, insights));
      const sortBy = sp.get("sort_by") || "teacher_composite_drop_rate";
      const reverse = (sp.get("sort_dir") || "desc") !== "asc";
      const nonNull = filtered.filter((x) => x[sortBy] !== null && x[sortBy] !== undefined);
      const nulls = filtered.filter((x) => x[sortBy] === null || x[sortBy] === undefined);
      let ordered;
      if (sortBy === "teacher_composite_drop_rate" || sortBy === "composite_drop_rate") {
        const peakKey = sortBy === "teacher_composite_drop_rate" ? "teacher_effective_peak_registered" : "peak_registered";
        const cmp = (a, b) => (reverse ? b[sortBy] - a[sortBy] : a[sortBy] - b[sortBy]);
        const sufficient = nonNull.filter((x) => Number(x[peakKey] || 0) >= BENCHMARK_MIN_SAMPLE_PEAK).sort(cmp);
        const lowSample = nonNull.filter((x) => Number(x[peakKey] || 0) < BENCHMARK_MIN_SAMPLE_PEAK).sort(cmp);
        ordered = sufficient.concat(lowSample, nulls);
      } else {
        nonNull.sort((a, b) => {
          const av = a[sortBy];
          const bv = b[sortBy];
          if (typeof av === "string") return reverse ? bv.localeCompare(av) : av.localeCompare(bv);
          return reverse ? bv - av : av - bv;
        });
        ordered = nonNull.concat(nulls);
      }
      const pageSize = Math.max(1, Number(sp.get("page_size") || 50));
      const totalPages = Math.max(1, Math.ceil(ordered.length / pageSize));
      const page = Math.max(1, Math.min(totalPages, Number(sp.get("page") || 1)));
      return {
        items: ordered.slice((page - 1) * pageSize, page * pageSize),
        total: ordered.length,
        page,
        page_size: pageSize,
        total_pages: totalPages,
        semester_observation: obsInfo,
      };
    }

    const decisionMatch = p.match(/\/api\/analytics\/courses\/([^/]+)\/([^/]+)\/([^/]+)\/decision$/);
    if (decisionMatch) {
      const [, schyy, smt, rawCode] = decisionMatch;
      const code = decodeURIComponent(rawCode);
      const [bundle, insights, semData] = await Promise.all([
        getStaticBundle(schyy, smt),
        getStaticInsights(),
        getStaticSemesters(),
      ]);
      const tMap = getStaticTeacherMap(insights);
      const obsInfo = bundle.observation || (insights.semesters || []).find((s) => s.label === `${schyy}-${smt}`) || null;
      const rawCourse = (bundle.courses || []).find((c) => c.code === code);
      if (!rawCourse) throw new Error("找不到指定課程");
      const course = enrichCourseWithInsightsJs(rawCourse, obsInfo, insights);
      const history = bundle.histories?.[code] || [];
      const targetTitle = String(course.title_zh || "").trim();
      const courseTeachers = splitTeachersJs(course.teacher);
      const courseTeacherSet = new Set(courseTeachers);
      const globalPrior = insights.global_prior;

      const sems = semData.semesters || [];
      const bundles = await Promise.all(sems.map((s) => getStaticBundle(s.schyy, s.smt)));

      const teacherDetails = courseTeachers
        .map((tname) => {
          const base = tMap.get(tname);
          if (!base) return null;
          const bySubj = new Map();
          bundles.forEach((b, idx) => {
            const hasDrop = Boolean(b.observation?.has_drop_data ?? sems[idx]?.has_drop_data);
            for (const c of b.courses || []) {
              if (!splitTeachersJs(c.teacher).includes(tname)) continue;
              const subj = String(c.title_zh || "").trim();
              if (!subj) continue;
              if (!bySubj.has(subj)) bySubj.set(subj, []);
              bySubj.get(subj).push({ ...c, has_drop_data: hasDrop });
            }
          });
          const by_subject = Array.from(bySubj.entries())
            .map(([subject, items]) => {
              const eff = items.filter((x) => x.has_drop_data && x.raw_composite_drop_rate !== null);
              const agg = aggregateDropMetricsJs(eff, globalPrior);
              const ct = items[0]?.course_type || "";
              const cls = classifyDropLevelJs(agg.composite_drop_rate, resolveBenchmarkJs(insights.benchmarks, ct));
              const frs = items.map((x) => x.fill_rate).filter((v) => v !== null && v !== undefined);
              return {
                subject,
                course_type: ct,
                course_count: items.length,
                avg_fill_rate: frs.length ? Number((frs.reduce((a, b) => a + b, 0) / frs.length).toFixed(4)) : null,
                ...agg,
                benchmark_level: cls.level,
                benchmark_label: cls.label,
              };
            })
            .sort((a, b) => (b.composite_drop_rate ?? -1) - (a.composite_drop_rate ?? -1));
          return { ...base, by_subject };
        })
        .filter(Boolean);

      const allBySem = [];
      const sameBySem = [];
      const sameTermOthers = [];
      if (targetTitle) {
        bundles.forEach((b, idx) => {
          const semMeta = sems[idx];
          const hasDrop = Boolean(b.observation?.has_drop_data ?? semMeta?.has_drop_data);
          const sameTitle = (b.courses || []).filter((c) => String(c.title_zh || "").trim() === targetTitle);
          if (!sameTitle.length) return;
          if (String(b.schyy) === String(schyy) && String(b.smt) === String(smt)) {
            for (const c of sameTitle) {
              if (c.code !== code) sameTermOthers.push(enrichCourseWithInsightsJs(c, obsInfo, insights));
            }
          }
          const effAll = hasDrop ? sameTitle.filter((x) => x.raw_composite_drop_rate !== null) : [];
          const frsAll = sameTitle.map((x) => x.fill_rate).filter((v) => v !== null && v !== undefined);
          allBySem.push({
            schyy: b.schyy,
            smt: b.smt,
            label: `${b.schyy}-${b.smt}`,
            has_drop_data: hasDrop,
            observation_label: b.observation?.observation_label || semMeta?.observation_label || "",
            course_count: sameTitle.length,
            total_registered: sameTitle.reduce((a, x) => a + (x.registered || 0), 0),
            avg_fill_rate: frsAll.length ? Number((frsAll.reduce((a, b) => a + b, 0) / frsAll.length).toFixed(4)) : null,
            ...aggregateDropMetricsJs(effAll, globalPrior),
          });
          const sameTch = sameTitle.filter((c) => splitTeachersJs(c.teacher).some((t) => courseTeacherSet.has(t)));
          if (sameTch.length) {
            const effSame = hasDrop ? sameTch.filter((x) => x.raw_composite_drop_rate !== null) : [];
            const frsSame = sameTch.map((x) => x.fill_rate).filter((v) => v !== null && v !== undefined);
            sameBySem.push({
              schyy: b.schyy,
              smt: b.smt,
              label: `${b.schyy}-${b.smt}`,
              has_drop_data: hasDrop,
              observation_label: b.observation?.observation_label || semMeta?.observation_label || "",
              course_count: sameTch.length,
              total_registered: sameTch.reduce((a, x) => a + (x.registered || 0), 0),
              avg_fill_rate: frsSame.length ? Number((frsSame.reduce((a, b) => a + b, 0) / frsSame.length).toFixed(4)) : null,
              ...aggregateDropMetricsJs(effSame, globalPrior),
            });
          }
        });
      }
      sameTermOthers.sort(
        (a, b) =>
          (a.teacher_composite_drop_rate !== null ? 0 : 1) - (b.teacher_composite_drop_rate !== null ? 0 : 1) ||
          (a.teacher_composite_drop_rate || 0) - (b.teacher_composite_drop_rate || 0) ||
          a.code.localeCompare(b.code)
      );
      return {
        course,
        semester_observation: obsInfo,
        history,
        global_prior: globalPrior,
        benchmarks: insights.benchmarks,
        teachers: teacherDetails,
        historical_subject: {
          subject: targetTitle,
          all_teachers_by_semester: allBySem,
          same_teacher_by_semester: sameBySem,
        },
        same_term_other_teachers: sameTermOthers,
      };
    }

    const histMatch = p.match(/\/api\/analytics\/courses\/([^/]+)\/([^/]+)\/([^/]+)\/history$/);
    if (histMatch) {
      const [, schyy, smt, rawCode] = histMatch;
      const code = decodeURIComponent(rawCode);
      const bundle = await getStaticBundle(schyy, smt);
      const course = (bundle.courses || []).find((c) => c.code === code);
      if (!course) throw new Error("找不到指定課程");
      return { course, history: bundle.histories?.[code] || [] };
    }

    if (p.endsWith("/api/analytics/drops")) {
      const bundle = await getStaticBundle(sp.get("schyy"), sp.get("smt"));
      const all = bundle.courses || [];
      const priorRate =
        bundle.composite_drop_prior !== undefined
          ? bundle.composite_drop_prior
          : computeCompositePriorJs(all);
      const { divisions, hierarchy } = buildHierarchyFromCoursesJs(all);

      const baseAll = filterCourseListJs(all, {
        division: sp.get("division") || "",
        department: sp.get("department") || "",
        grade: sp.get("grade") || "",
        section: sp.get("section") || "",
        includeCommon: includeCommonParam,
        className: sp.get("class_name") || "",
      });
      const options = buildOptionsFromCoursesJs(baseAll);
      options.divisions = divisions;
      options.hierarchy = hierarchy;
      const subj = (sp.get("subject") || "").trim();
      const tch = (sp.get("teacher") || "").trim();
      const exact = options.subjects.includes(subj);
      const filtered = baseAll.filter((c) => {
        if (subj) {
          if (exact ? c.title_zh !== subj : !c.title_zh.toLowerCase().includes(subj.toLowerCase())) return false;
        }
        if (tch) {
          const ts = splitTeachersJs(c.teacher);
          if (!ts.includes(tch) && !String(c.teacher || "").toLowerCase().includes(tch.toLowerCase())) return false;
        }
        return true;
      });
      const grouped = new Map();
      for (const c of filtered) {
        const key = `${c.title_zh}|||${c.teacher || "未標註教師"}`;
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key).push(c);
      }
      const groups = Array.from(grouped.entries())
        .map(([key, items]) => {
          const [gSubj, gTch] = key.split("|||");
          return {
            subject: gSubj,
            teacher: gTch,
            course_codes: items.map((x) => x.code),
            ...summarizeDropGroupJs(items, (bundle.runs || []).length, priorRate),
          };
        })
        .sort(
          (a, b) =>
            (b.composite_drop_rate ?? -1) - (a.composite_drop_rate ?? -1) ||
            (b.drop_rate ?? -1) - (a.drop_rate ?? -1) ||
            b.drop_from_peak - a.drop_from_peak ||
            b.total_registered - a.total_registered
        );

      return {
        schyy: bundle.schyy,
        smt: bundle.smt,
        options,
        summary: summarizeDropGroupJs(filtered, (bundle.runs || []).length, priorRate),
        groups: groups.slice(0, 200),
        courses: filtered
          .slice()
          .sort(
            (a, b) =>
              (b.composite_drop_rate ?? -1) - (a.composite_drop_rate ?? -1) ||
              (b.drop_rate ?? -1) - (a.drop_rate ?? -1) ||
              b.drop_from_peak - a.drop_from_peak ||
              b.registered - a.registered
          )
          .slice(0, 200),
        timeline: computeRunTimelineJs(bundle, new Set(filtered.map((x) => x.code))),
      };
    }

    if (p.endsWith("/api/analytics/rankings")) {
      const bundle = await getStaticBundle(sp.get("schyy"), sp.get("smt"));
      const ms = bundle.courses || [];
      const priorRate =
        bundle.composite_drop_prior !== undefined
          ? bundle.composite_drop_prior
          : computeCompositePriorJs(ms);
      const limit = Number(sp.get("limit") || 25);
      const byTch = new Map();
      for (const c of ms) {
        for (const t of splitTeachersJs(c.teacher)) {
          if (!byTch.has(t)) byTch.set(t, []);
          byTch.get(t).push(c);
        }
      }
      const topTeachers = Array.from(byTch.entries())
        .map(([teacher, items]) => {
          const frs = items.map((x) => x.fill_rate).filter((v) => v !== null);
          const drs = items.filter((x) => x.drop_rate !== null && x.peak_registered >= 5).map((x) => x.drop_rate);
          const compStats = computeGroupCompositeDropJs(items, priorRate);
          return {
            teacher,
            course_count: items.length,
            total_registered: items.reduce((a, x) => a + x.registered, 0),
            avg_fill_rate: frs.length ? Number((frs.reduce((a, b) => a + b, 0) / frs.length).toFixed(4)) : null,
            avg_drop_rate: drs.length ? Number((drs.reduce((a, b) => a + b, 0) / drs.length).toFixed(4)) : null,
            composite_drop_rate: compStats.composite_drop_rate,
            raw_composite_drop_rate: compStats.raw_composite_drop_rate,
            over_enrolled_count: items.filter((x) => x.enrollment_status === "over_enrolled").length,
          };
        })
        .sort((a, b) => b.total_registered - a.total_registered || b.course_count - a.course_count)
        .slice(0, limit);

      return {
        most_over_enrolled: ms.filter((c) => c.fill_rate !== null && c.fill_rate >= 1.0).sort((a, b) => b.over_enrolled_count - a.over_enrolled_count || (b.fill_rate || 0) - (a.fill_rate || 0)).slice(0, limit),
        highest_composite_drop_rate: ms
          .filter((c) => c.composite_drop_rate !== null && c.composite_drop_rate !== undefined && (getItemRawCompositeJs(c) || 0) > 0)
          .sort(
            (a, b) =>
              (b.composite_drop_rate || 0) - (a.composite_drop_rate || 0) ||
              b.drop_from_peak - a.drop_from_peak ||
              b.peak_registered - a.peak_registered
          )
          .slice(0, limit),
        highest_drop_rate: ms.filter((c) => c.drop_rate !== null && c.drop_rate > 0 && c.peak_registered >= 5).sort((a, b) => (b.drop_rate || 0) - (a.drop_rate || 0) || b.drop_from_peak - a.drop_from_peak).slice(0, limit),
        highest_churn: ms.filter((c) => c.churn_rate !== null && c.churn_rate > 0).sort((a, b) => (b.churn_rate || 0) - (a.churn_rate || 0)).slice(0, limit),
        under_minimum_risk: ms.filter((c) => c.enrollment_status === "under_minimum").sort((a, b) => b.under_minimum_deficit - a.under_minimum_deficit).slice(0, limit),
        top_teachers: topTeachers,
      };
    }

    if (p.endsWith("/api/analytics/heatmap")) {
      const bundle = await getStaticBundle(sp.get("schyy"), sp.get("smt"));
      const filtered = filterCourseListJs(bundle.courses || [], {
        division: sp.get("division") || "",
        department: sp.get("department") || "",
        grade: sp.get("grade") || "",
        section: sp.get("section") || "",
        includeCommon: includeCommonParam,
        className: sp.get("class_name") || "",
      });
      const days = ["一", "二", "三", "四", "五", "六", "日"];
      const grid = new Map();
      for (const c of filtered) {
        for (const [d, pr] of parseScheduleSlotsJs(c.schedule_raw)) {
          const k = `${d}:${pr}`;
          if (!grid.has(k)) grid.set(k, []);
          grid.get(k).push(c);
        }
      }
      const cells = [];
      for (const day of days) {
        for (let period = 1; period <= 14; period++) {
          const items = grid.get(`${day}:${period}`) || [];
          const frs = items.map((x) => x.fill_rate).filter((v) => v !== null);
          cells.push({
            day,
            period,
            course_count: items.length,
            total_registered: items.reduce((a, x) => a + x.registered, 0),
            avg_fill_rate: frs.length ? Number((frs.reduce((a, b) => a + b, 0) / frs.length).toFixed(4)) : null,
            sample_courses: items.slice().sort((a, b) => b.registered - a.registered).slice(0, 5).map((s) => ({ code: s.code, title_zh: s.title_zh, registered: s.registered, cap: s.cap })),
          });
        }
      }
      return { days, periods: Array.from({ length: 14 }, (_, i) => i + 1), cells };
    }

    if (p.endsWith("/api/analytics/compare")) {
      const semData = await getStaticSemesters();
      const semsAsc = (semData.semesters || []).slice().sort((a, b) => Number(a.schyy) - Number(b.schyy) || Number(a.smt) - Number(b.smt));
      const bundles = await Promise.all(semsAsc.map((s) => getStaticBundle(s.schyy, s.smt)));
      const allCourses = bundles.flatMap((b) => b.courses || []);
      const options = buildOptionsFromCoursesJs(allCourses);
      const baseKey = `${sp.get("base_schyy")}-${sp.get("base_smt")}`;
      const cmpParam = sp.get("compare");
      const cmpKeys = cmpParam !== null
        ? cmpParam.split(",").map((x) => x.trim()).filter(Boolean)
        : semsAsc.map((s) => `${s.schyy}-${s.smt}`).filter((lbl) => lbl !== baseKey);
      const cmpSet = new Set(cmpKeys);
      const subj = (sp.get("subject") || "").trim();
      const tch = (sp.get("teacher") || "").trim();
      const exact = options.subjects.includes(subj);

      const summarizeBundle = (b, isBase) => {
        const allCourses = b.courses || [];
        const priorRate =
          b.composite_drop_prior !== undefined
            ? b.composite_drop_prior
            : computeCompositePriorJs(allCourses);
        const filtered = allCourses.filter((c) => {
          if (subj && (exact ? c.title_zh !== subj : !c.title_zh.toLowerCase().includes(subj.toLowerCase()))) return false;
          if (tch && !splitTeachersJs(c.teacher).includes(tch) && !String(c.teacher || "").toLowerCase().includes(tch.toLowerCase())) return false;
          return true;
        });
        const agg = summarizeDropGroupJs(filtered, (b.runs || []).length, priorRate);
        return {
          schyy: b.schyy,
          smt: b.smt,
          label: `${b.schyy}-${b.smt}`,
          is_base: isBase,
          ...agg,
          over_enrolled_count: filtered.filter((x) => x.enrollment_status === "over_enrolled").length,
          under_minimum_count: filtered.filter((x) => x.enrollment_status === "under_minimum").length,
          _courses: filtered,
        };
      };

      const baseBundle = bundles.find((b) => `${b.schyy}-${b.smt}` === baseKey) || { schyy: sp.get("base_schyy"), smt: sp.get("base_smt"), runs: [], courses: [] };
      const baseStat = summarizeBundle(baseBundle, true);
      const cmpStats = bundles.filter((b) => cmpSet.has(`${b.schyy}-${b.smt}`) && `${b.schyy}-${b.smt}` !== baseKey).map((b) => summarizeBundle(b, false));
      const matched = [baseStat, ...cmpStats].flatMap((s) => s._courses).sort((a, b) => Number(b.schyy) - Number(a.schyy) || Number(b.smt) - Number(a.smt) || (b.fill_rate || 0) - (a.fill_rate || 0));
      [baseStat, ...cmpStats].forEach((s) => delete s._courses);

      const meanOrNull = (arr) => {
        const clean = arr.filter((v) => v !== null && v !== undefined);
        return clean.length ? Number((clean.reduce((a, b) => a + Number(b), 0) / clean.length).toFixed(4)) : null;
      };
      const diffOrNull = (a, b, d = 4) => (a !== null && a !== undefined && b !== null && b !== undefined ? Number((Number(a) - Number(b)).toFixed(d)) : null);

      let multi_avg = null;
      let deltas = null;
      if (cmpStats.length) {
        const avgReg = meanOrNull(cmpStats.map((x) => x.total_registered));
        const avgCnt = meanOrNull(cmpStats.map((x) => x.course_count));
        const avgCap = meanOrNull(cmpStats.map((x) => x.total_cap));
        const avgFill = meanOrNull(cmpStats.map((x) => x.avg_fill_rate));
        const avgDrop = meanOrNull(cmpStats.map((x) => x.drop_rate));
        const avgCumDrop = meanOrNull(cmpStats.map((x) => x.cumulative_drop_rate));
        const avgCompDrop = meanOrNull(cmpStats.map((x) => x.composite_drop_rate));
        const avgChurn = meanOrNull(cmpStats.map((x) => x.churn_rate));
        const avgOver = meanOrNull(cmpStats.map((x) => x.over_enrolled_count));
        const avgUnder = meanOrNull(cmpStats.map((x) => x.under_minimum_count));
        multi_avg = {
          semester_count: cmpStats.length,
          labels: cmpStats.map((x) => x.label),
          avg_course_count: Number((avgCnt || 0).toFixed(1)),
          avg_total_registered: Number((avgReg || 0).toFixed(1)),
          avg_total_cap: Number((avgCap || 0).toFixed(1)),
          avg_fill_rate: avgFill,
          avg_drop_rate: avgDrop,
          avg_cumulative_drop_rate: avgCumDrop,
          avg_composite_drop_rate: avgCompDrop,
          avg_churn_rate: avgChurn,
          avg_over_enrolled_count: Number((avgOver || 0).toFixed(1)),
          avg_under_minimum_count: Number((avgUnder || 0).toFixed(1)),
        };
        const regDiff = diffOrNull(baseStat.total_registered, avgReg, 1);
        deltas = {
          course_count_diff: diffOrNull(baseStat.course_count, avgCnt, 1),
          registered_diff: regDiff,
          registered_pct_change: regDiff !== null && avgReg > 0 ? Number((regDiff / avgReg).toFixed(4)) : null,
          fill_rate_diff: diffOrNull(baseStat.avg_fill_rate, avgFill, 4),
          drop_rate_diff: diffOrNull(baseStat.drop_rate, avgDrop, 4),
          cumulative_drop_rate_diff: diffOrNull(baseStat.cumulative_drop_rate, avgCumDrop, 4),
          composite_drop_rate_diff: diffOrNull(baseStat.composite_drop_rate, avgCompDrop, 4),
          churn_rate_diff: diffOrNull(baseStat.churn_rate, avgChurn, 4),
          over_enrolled_diff: diffOrNull(baseStat.over_enrolled_count, avgOver, 1),
          under_minimum_diff: diffOrNull(baseStat.under_minimum_count, avgUnder, 1),
        };
      }

      return {
        base_schyy: baseStat.schyy,
        base_smt: baseStat.smt,
        selected_compare_labels: cmpStats.map((x) => x.label),
        available_semesters: semsAsc.map((s) => ({ schyy: s.schyy, smt: s.smt, label: `${s.schyy}-${s.smt}`, course_count: s.course_count, run_count: s.run_count })),
        options,
        base: baseStat,
        multi_avg,
        deltas,
        per_semester: [baseStat, ...cmpStats].sort((a, b) => Number(a.schyy) - Number(b.schyy) || Number(a.smt) - Number(b.smt)),
        matched_courses: matched.slice(0, 300),
      };
    }

    if (p.endsWith("/api/analytics/historical")) {
      const semData = await getStaticSemesters();
      const semsAsc = (semData.semesters || []).slice().sort((a, b) => Number(a.schyy) - Number(b.schyy) || Number(a.smt) - Number(b.smt));
      const kw = (sp.get("keyword") || "").trim().toLowerCase();
      const tch = (sp.get("teacher") || "").trim().toLowerCase();
      if (!kw && !tch) return { matched_records: [] };
      const bundles = await Promise.all(semsAsc.map((s) => getStaticBundle(s.schyy, s.smt)));
      const matched = [];
      for (const b of bundles) {
        for (const c of b.courses || []) {
          if (kw && !`${c.code} ${c.title_zh} ${c.title_en}`.toLowerCase().includes(kw)) continue;
          if (tch && !String(c.teacher || "").toLowerCase().includes(tch)) continue;
          matched.push(c);
        }
      }
      return { matched_records: matched.slice(0, 300) };
    }

    throw new Error(`靜態模式不支援此端點: ${p}`);
  }

  async function apiFetch(url, options = {}) {
    if (IS_STATIC_MODE) {
      return staticApiDispatch(url);
    }
    return fetchJsonDirect(url, options);
  }

  function statusBadgeHtml(status) {
    const [label, cls] = STATUS_BADGE[status] || [status, "badge-neutral"];
    return `<span class="badge ${cls}">${escapeHtml(label)}</span>`;
  }

  function getThemePalette() {
    const cs = window.getComputedStyle(document.documentElement);
    const read = (name, fallback) => cs.getPropertyValue(name).trim() || fallback;
    const isDark = document.documentElement.dataset.theme === "dark";
    return {
      isDark,
      accent: read("--accent", isDark ? "#4da3ff" : "#0f5c99"),
      accentRgb: read("--accent-rgb", isDark ? "77, 163, 255" : "15, 92, 153"),
      success: read("--success", isDark ? "#4ade80" : "#157347"),
      warning: read("--warning", isDark ? "#fbbf24" : "#b45309"),
      danger: read("--danger", isDark ? "#f87171" : "#b91c1c"),
      textPrimary: read("--text-primary", isDark ? "#ececef" : "#142030"),
      textSecondary: read("--text-secondary", isDark ? "#a8a8b0" : "#4a5b70"),
      textMuted: read("--text-muted", isDark ? "#82828c" : "#6f8096"),
      borderColor: read("--border-color", isDark ? "#2f2f33" : "#dce3ec"),
      chartGrid: read("--chart-grid", isDark ? "rgba(255, 255, 255, 0.09)" : "rgba(20, 32, 48, 0.1)"),
      chartText: read("--chart-text", isDark ? "#a8a8b0" : "#4a5b70"),
      chartTooltipBg: read("--chart-tooltip-bg", isDark ? "rgba(28, 28, 30, 0.96)" : "rgba(20, 32, 48, 0.92)"),
      chartTooltipFg: read("--chart-tooltip-fg", isDark ? "#ececef" : "#ffffff"),
      chartBarMuted: read("--chart-bar-muted", isDark ? "#52525b" : "#94a3b8"),
      heatmapEmptyBg: read("--heatmap-empty-bg", isDark ? "#1e1e21" : "#f8fafc"),
      heatmapEmptyFg: read("--heatmap-empty-fg", isDark ? "#7e7e88" : "#4a5b70"),
    };
  }

  function applyChartThemeDefaults(palette) {
    if (typeof window.Chart === "undefined") return;
    window.Chart.defaults.color = palette.chartText;
    window.Chart.defaults.borderColor = palette.chartGrid;
  }

  function updateThemeSwitcherUi(pref) {
    const switcher = $("themeSwitcher");
    if (!switcher) return;
    switcher.querySelectorAll(".theme-btn[data-theme-value]").forEach((btn) => {
      const active = btn.dataset.themeValue === pref;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    });
  }

  function withChartTheme(config, palette) {
    const options = { ...(config.options || {}) };
    const plugins = { ...(options.plugins || {}) };
    const prevLegend = plugins.legend || {};
    plugins.legend = {
      ...prevLegend,
      labels: {
        ...(prevLegend.labels || {}),
        color: palette.chartText,
      },
    };
    plugins.tooltip = {
      ...(plugins.tooltip || {}),
      backgroundColor: palette.chartTooltipBg,
      titleColor: palette.chartTooltipFg,
      bodyColor: palette.chartTooltipFg,
      borderColor: palette.borderColor,
      borderWidth: 1,
    };

    const rawScales = options.scales || {};
    const axisKeys = Array.from(new Set(["x", "y", ...Object.keys(rawScales)]));
    const scales = {};
    for (const axisKey of axisKeys) {
      const prevAxis = rawScales[axisKey] || {};
      scales[axisKey] = {
        ...prevAxis,
        ticks: {
          ...(prevAxis.ticks || {}),
          color: palette.chartText,
        },
        grid: {
          ...(prevAxis.grid || {}),
          color: palette.chartGrid,
        },
        border: {
          ...(prevAxis.border || {}),
          color: palette.borderColor,
        },
      };
      if (prevAxis.title) {
        scales[axisKey].title = {
          ...prevAxis.title,
          color: palette.chartText,
        };
      }
    }

    return {
      ...config,
      options: {
        ...options,
        plugins,
        scales,
      },
    };
  }

  function renderChart(canvasId, configOrBuilder) {
    if (typeof window.Chart === "undefined") return;
    const canvas = $(canvasId);
    if (!canvas) return;
    if (typeof configOrBuilder === "function") {
      state.chartBuilders[canvasId] = configOrBuilder;
    } else {
      delete state.chartBuilders[canvasId];
    }
    const palette = getThemePalette();
    applyChartThemeDefaults(palette);
    const rawConfig =
      typeof configOrBuilder === "function" ? configOrBuilder(palette) : configOrBuilder;
    const themedConfig = withChartTheme(rawConfig, palette);
    if (state.charts[canvasId]) {
      state.charts[canvasId].destroy();
    }
    state.charts[canvasId] = new window.Chart(canvas.getContext("2d"), themedConfig);
  }

  function rerenderActiveVisuals() {
    const modal = $("courseModal");
    for (const canvasId of Object.keys(state.charts)) {
      if (canvasId === "chartCourseHistory" && modal?.classList.contains("hidden")) {
        continue;
      }
      const builder = state.chartBuilders[canvasId];
      if (builder && $(canvasId)) {
        renderChart(canvasId, builder);
      }
    }
    if (state.lastHeatmapData && $("heatmapGridContainer")) {
      renderHeatmapGrid(state.lastHeatmapData);
    }
  }

  function applyTheme(pref, { persist = true, rerender = true } = {}) {
    const normalized = VALID_THEMES.has(pref) ? pref : "system";
    const effective = resolveEffectiveTheme(normalized);
    state.themePref = normalized;
    state.effectiveTheme = effective;
    if (persist) {
      saveThemePref(normalized);
    }
    const root = document.documentElement;
    root.dataset.themePref = normalized;
    root.dataset.theme = effective;
    updateThemeSwitcherUi(normalized);
    applyChartThemeDefaults(getThemePalette());
    if (rerender) {
      rerenderActiveVisuals();
    }
  }

  async function loadSemesters() {
    const [semData, insightsMeta] = await Promise.all([
      apiFetch("/api/semesters"),
      apiFetch("/api/analytics/insights").catch(() => null),
    ]);
    state.semesters = semData.semesters || [];
    state.insightsMeta = insightsMeta;
    populateSemesterSelect();
  }

  function populateSemesterSelect() {
    const sel = $("globalSemesterSelect");
    const pill = $("headerLastUpdated");
    sel.innerHTML = "";
    if (state.semesters.length === 0) {
      $("emptyOnboarding").classList.remove("hidden");
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "尚無已收錄學期";
      sel.appendChild(opt);
      pill.textContent = "尚無資料";
      return;
    }

    $("emptyOnboarding").classList.add("hidden");
    for (const s of state.semesters) {
      const opt = document.createElement("option");
      opt.value = `${s.schyy}:${s.smt}`;
      const tag = s.has_drop_data ? "有效退選" : s.run_count <= 1 ? "單次快照" : "無變動";
      opt.textContent = `${s.schyy} 學年度 ${SMT_LABELS[s.smt] || s.smt}（${s.course_count} 門 / ${tag}）`;
      sel.appendChild(opt);
    }
    const desired =
      state.currentSchyy && state.currentSmt ? `${state.currentSchyy}:${state.currentSmt}` : "";
    const selectedSem =
      (desired && state.semesters.find((s) => `${s.schyy}:${s.smt}` === desired)) ||
      state.semesters[0];
    state.currentSchyy = selectedSem.schyy;
    state.currentSmt = selectedSem.smt;
    sel.value = `${selectedSem.schyy}:${selectedSem.smt}`;
    pill.textContent = selectedSem.latest_captured_at
      ? `更新於 ${selectedSem.latest_captured_at.slice(0, 16).replace("T", " ")}`
      : "已收錄資料";
  }

  const CASCADE_GROUPS = {
    ov: { divId: "ovDivisionFilter", deptId: "ovDeptFilter", gradeId: "ovGradeFilter", secId: "ovSectionFilter", commonId: "ovIncludeCommon" },
    course: { divId: "courseDivisionFilter", deptId: "courseDeptFilter", gradeId: "courseGradeFilter", secId: "courseSectionFilter", commonId: "courseIncludeCommon" },
    teacher: { divId: "teacherDivisionFilter", deptId: "teacherDeptFilter", gradeId: "teacherGradeFilter", secId: "teacherSectionFilter", commonId: "teacherIncludeCommon" },
    hm: { divId: "hmDivisionFilter", deptId: "hmDeptFilter", gradeId: "hmGradeFilter", secId: "hmSectionFilter", commonId: "hmIncludeCommon" },
  };

  function syncCascadeGroup(groupIds, filterOpts, overrideVals = null) {
    const divEl = $(groupIds.divId);
    const deptEl = $(groupIds.deptId);
    const gradeEl = $(groupIds.gradeId);
    const secEl = $(groupIds.secId);
    const commonEl = $(groupIds.commonId);
    const wantCommon = Boolean(overrideVals ? overrideVals.includeCommon : commonEl?.checked);
    if (!divEl || !deptEl || !gradeEl || !secEl || !filterOpts) {
      return { division: "", department: "", grade: "", section: "", includeCommon: wantCommon };
    }

    const syncCommonToggle = (deptVal) => {
      if (!commonEl) return;
      const canToggle = Boolean(deptVal) && !COMMON_DEPARTMENTS.has(deptVal);
      commonEl.disabled = !canToggle;
      commonEl.checked = wantCommon;
    };

    const divisions = filterOpts.divisions || [];
    const hierarchy = filterOpts.hierarchy || {};

    const wantDiv = overrideVals ? overrideVals.division : divEl.value;
    divEl.innerHTML = `<option value="">全部學制</option>` +
      divisions.map((d) => `<option value="${escapeHtml(d)}">${escapeHtml(d)}</option>`).join("");
    const activeDiv = divisions.includes(wantDiv) ? wantDiv : "";
    divEl.value = activeDiv;

    if (!activeDiv) {
      deptEl.innerHTML = `<option value="">請先選學制</option>`;
      deptEl.value = "";
      deptEl.disabled = true;
      gradeEl.innerHTML = `<option value="">請先選科別</option>`;
      gradeEl.value = "";
      gradeEl.disabled = true;
      secEl.innerHTML = `<option value="">請先選年級</option>`;
      secEl.value = "";
      secEl.disabled = true;
      syncCommonToggle("");
      return { division: "", department: "", grade: "", section: "", includeCommon: wantCommon };
    }

    const deptMap = hierarchy[activeDiv] || {};
    const depts = Object.keys(deptMap);
    const wantDept = overrideVals ? overrideVals.department : deptEl.value;
    deptEl.disabled = false;
    deptEl.innerHTML = `<option value="">全部科別（${depts.length}）</option>` +
      depts.map((d) => `<option value="${escapeHtml(d)}">${escapeHtml(d)}</option>`).join("");
    const activeDept = depts.includes(wantDept) ? wantDept : "";
    deptEl.value = activeDept;
    syncCommonToggle(activeDept);

    if (!activeDept) {
      gradeEl.innerHTML = `<option value="">請先選科別</option>`;
      gradeEl.value = "";
      gradeEl.disabled = true;
      secEl.innerHTML = `<option value="">請先選年級</option>`;
      secEl.value = "";
      secEl.disabled = true;
      return { division: activeDiv, department: "", grade: "", section: "", includeCommon: wantCommon };
    }

    const gradeMap = deptMap[activeDept] || {};
    const grades = Object.keys(gradeMap);
    const wantGrade = overrideVals ? overrideVals.grade : gradeEl.value;
    gradeEl.disabled = false;
    gradeEl.innerHTML = `<option value="">全部年級</option>` +
      grades.map((g) => `<option value="${escapeHtml(g)}">${escapeHtml(g)}</option>`).join("");
    const activeGrade = grades.includes(wantGrade) ? wantGrade : "";
    gradeEl.value = activeGrade;

    if (!activeGrade) {
      secEl.innerHTML = `<option value="">請先選年級</option>`;
      secEl.value = "";
      secEl.disabled = true;
      return { division: activeDiv, department: activeDept, grade: "", section: "", includeCommon: wantCommon };
    }

    const secs = gradeMap[activeGrade] || [];
    const wantSec = overrideVals ? overrideVals.section : secEl.value;
    secEl.disabled = false;
    secEl.innerHTML = `<option value="">全部班級</option>` +
      secs.map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join("");
    const activeSec = secs.includes(wantSec) ? wantSec : "";
    secEl.value = activeSec;

    return { division: activeDiv, department: activeDept, grade: activeGrade, section: activeSec, includeCommon: wantCommon };
  }

  function syncAllCascadeGroups(filterOpts) {
    if (!filterOpts) return state.classFilter;
    let normalized = { ...state.classFilter };
    for (const grp of Object.values(CASCADE_GROUPS)) {
      normalized = syncCascadeGroup(grp, filterOpts, normalized);
    }
    state.classFilter = normalized;
    saveClassFilter(state.classFilter);
    return normalized;
  }

  function applyCascadeChange(grp, changedKey) {
    const next = {
      division: $(grp.divId)?.value || "",
      department: $(grp.deptId)?.value || "",
      grade: $(grp.gradeId)?.value || "",
      section: $(grp.secId)?.value || "",
      includeCommon: Boolean($(grp.commonId)?.checked),
    };
    if (changedKey === "divId") {
      next.department = "";
      next.grade = "";
      next.section = "";
    } else if (changedKey === "deptId") {
      next.grade = "";
      next.section = "";
    } else if (changedKey === "gradeId") {
      next.section = "";
    }
    state.classFilter = next;
    saveClassFilter(next);
    state.coursePage = 1;
    state.teacherPage = 1;
    const opts = state.filterOptions || state.dropOptions;
    if (opts) {
      syncAllCascadeGroups(opts);
    }
  }

  function syncFilterDropdowns(filterOpts) {
    state.filterOptions = filterOpts;
    const courseTypes = filterOpts?.course_types || [];
    for (const id of ["ovCourseTypeFilter", "courseTypeFilter"]) {
      const el = $(id);
      const prev = el.value;
      el.innerHTML = `<option value="">全部修別</option>` +
        courseTypes.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join("");
      if (courseTypes.includes(prev)) el.value = prev;
    }
    syncAllCascadeGroups(filterOpts);
  }

  async function ensureFilterOptionsLoaded() {
    if (state.filterOptions) return;
    const ov = await apiFetch(
      `/api/analytics/overview?schyy=${state.currentSchyy}&smt=${state.currentSmt}`
    );
    if (ov?.filter_options) {
      syncFilterDropdowns(ov.filter_options);
    }
  }

  async function refreshActiveTab() {
    if (state.activeTab === "courses") {
      await ensureFilterOptionsLoaded();
      await loadCourses();
    } else if (state.activeTab === "teachers") {
      await ensureFilterOptionsLoaded();
      await loadTeachers();
      if (state.teacherProfileName) {
        await openTeacherProfile(state.teacherProfileName);
      }
    } else if (state.activeTab === "heatmap") {
      await ensureFilterOptionsLoaded();
      await loadHeatmap();
    } else if (state.activeTab === "overview") {
      await Promise.all([loadOverview(), loadSemesterComparison()]);
    }
  }

  async function loadOverview() {
    const cf = state.classFilter;
    const params = new URLSearchParams({
      schyy: state.currentSchyy,
      smt: state.currentSmt,
      division: cf.division,
      department: cf.department,
      grade: cf.grade,
      section: cf.section,
      include_common: cf.includeCommon ? "1" : "0",
      course_type: $("ovCourseTypeFilter").value,
    });
    const data = await apiFetch(`/api/analytics/overview?${params.toString()}`);
    syncFilterDropdowns(data.filter_options);

    const k = data.kpis;
    $("ovLastUpdated").textContent = k.latest_captured_at
      ? `最新資料更新：${k.latest_captured_at.slice(0, 16).replace("T", " ")}（共 ${k.snapshot_runs_count} 次觀測）`
      : "尚未有觀測資料";

    $("kpiGrid").innerHTML = `
      <div class="kpi-card">
        <div class="kpi-label">開課總門數</div>
        <div class="kpi-value">${fmtNum(k.total_courses)}</div>
        <div class="kpi-sub">設有人數上限：${fmtNum(k.courses_with_cap)} 門</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">總選課人次 / 總名額</div>
        <div class="kpi-value">${fmtNum(k.total_registered)}</div>
        <div class="kpi-sub">總名額 ${fmtNum(k.total_capacity)} ・ 整體選取率 ${fmtPct(k.overall_fill_rate)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">平均選取率（滿班率）</div>
        <div class="kpi-value">${fmtPct(k.avg_fill_rate)}</div>
        <div class="kpi-sub">中位數：${fmtPct(k.median_fill_rate)}</div>
      </div>
      <div class="kpi-card" title="${escapeHtml(COMPOSITE_TOOLTIP)}">
        <div class="kpi-label"><span class="metric-hint">綜合退選率（人數加權）</span></div>
        <div class="kpi-value">${fmtPct(k.composite_drop_rate)}</div>
        <div class="kpi-sub">自高點平均 ${fmtPct(k.avg_drop_rate)} ・ 加選 +${fmtNum(k.total_cumulative_adds)} / 退選 -${fmtNum(k.total_cumulative_drops)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">滿班與超收課程</div>
        <div class="kpi-value">${fmtNum(k.full_courses)}</div>
        <div class="kpi-sub">其中超收（&gt;100%）：${fmtNum(k.over_enrolled_courses)} 門</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">停開風險（低於下限）</div>
        <div class="kpi-value">${fmtNum(k.under_minimum_courses)}</div>
        <div class="kpi-sub">零人選修課程：${fmtNum(k.zero_courses)} 門</div>
      </div>
    `;

    renderChart("chartFillHistogram", (palette) => ({
      type: "bar",
      data: {
        labels: data.fill_rate_histogram.map((b) => b.label),
        datasets: [
          {
            label: "課程門數",
            data: data.fill_rate_histogram.map((b) => b.count),
            backgroundColor: palette.accent,
            borderRadius: 4,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
      },
    }));

    renderChart("chartRunTimeline", (palette) => ({
      type: "line",
      data: {
        labels: data.run_timeline.map((r) => r.captured_at.slice(5, 16).replace("T", " ")),
        datasets: [
          {
            label: "總選課人次",
            data: data.run_timeline.map((r) => r.total_registered),
            borderColor: palette.accent,
            backgroundColor: `rgba(${palette.accentRgb}, 0.16)`,
            tension: 0.2,
            yAxisID: "y",
          },
          {
            label: "平均選取率 (%)",
            data: data.run_timeline.map((r) =>
              r.avg_fill_rate !== null ? Number((r.avg_fill_rate * 100).toFixed(1)) : null
            ),
            borderColor: palette.success,
            tension: 0.2,
            yAxisID: "y1",
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        scales: {
          y: { position: "left", title: { display: true, text: "人次" } },
          y1: { position: "right", grid: { drawOnChartArea: false }, title: { display: true, text: "選取率 %" } },
        },
      },
    }));

    const groupCompositeTip = (r) =>
      r.composite_drop_rate !== null && r.composite_drop_rate !== undefined
        ? `綜合退選率（貝氏平滑 m=15）：${fmtPct(r.composite_drop_rate)}\n原始人數加權：${fmtPct(r.raw_composite_drop_rate)}`
        : COMPOSITE_TOOLTIP;

    $("tbodyCourseTypeSummary").innerHTML = data.by_course_type.length
      ? data.by_course_type
          .map(
            (r) => `
          <tr>
            <td>${escapeHtml(r.name)}</td>
            <td class="num">${fmtNum(r.course_count)}</td>
            <td class="num">${fmtNum(r.total_registered)}</td>
            <td class="num">${fmtNum(r.total_capacity)}</td>
            <td class="num">${fmtPct(r.avg_fill_rate)}</td>
            <td class="num">${fmtNum(r.full_count)}</td>
            <td class="num">${renderCompositeCell(r.composite_drop_rate, r.raw_composite_drop_rate, null, groupCompositeTip(r))}</td>
            <td class="num">${fmtPct(r.avg_drop_rate)}</td>
          </tr>`
          )
          .join("")
      : `<tr><td colspan="8" class="meta-note">尚無資料</td></tr>`;

    $("tbodyDivisionSummary").innerHTML = data.by_division.length
      ? data.by_division
          .map(
            (r) => `
          <tr>
            <td>${escapeHtml(r.name)}</td>
            <td class="num">${fmtNum(r.course_count)}</td>
            <td class="num">${fmtNum(r.total_registered)}</td>
            <td class="num">${fmtPct(r.avg_fill_rate)}</td>
            <td class="num">${fmtNum(r.full_count)}</td>
            <td class="num">${renderCompositeCell(r.composite_drop_rate, r.raw_composite_drop_rate, null, groupCompositeTip(r))}</td>
            <td class="num">${fmtPct(r.avg_drop_rate)}</td>
          </tr>`
          )
          .join("")
      : `<tr><td colspan="7" class="meta-note">尚無資料</td></tr>`;
  }

  const lastCourseItemsMap = new Map();

  function renderTeacherButtons(rawTeacher) {
    const names = splitTeachersJs(rawTeacher);
    if (!names.length) return "—";
    return names
      .map(
        (n) => `<button type="button" class="teacher-link" data-open-teacher="${escapeHtml(n)}">${escapeHtml(n)}</button>`
      )
      .join("、");
  }

  function renderCourseDropCell(c) {
    if (
      c.semester_has_drop_data === false ||
      Number(c.peak_registered || 0) <= 0 ||
      c.composite_drop_rate === null ||
      c.composite_drop_rate === undefined
    ) {
      return `<span class="meta-note" title="無有效選課人數變動樣本">—</span>`;
    }
    return `
      <div class="rate-stack" title="${escapeHtml(formatCompositeTooltip(c))}">
        <div class="rate-top">
          <span>${fmtPct(c.composite_drop_rate)}</span>
          ${benchmarkBadgeHtml(c.benchmark_level, c.benchmark_label, c.benchmark_scope, c.benchmark_mean, c.benchmark_diff)}
        </div>
        <div class="metric-sub">原始 ${fmtPct(c.raw_composite_drop_rate)} ・ 高點 ${fmtNum(c.peak_registered)}</div>
      </div>`;
  }

  function renderTeacherDropCell(c) {
    if (c.teacher_composite_drop_rate === null || c.teacher_composite_drop_rate === undefined) {
      return `<div class="rate-stack"><span class="meta-note">—</span><div class="metric-sub">無有效觀測</div></div>`;
    }
    const bench = state.insightsMeta?.benchmarks?.overall || null;
    const diff = bench ? Number((c.teacher_composite_drop_rate - bench.mean).toFixed(4)) : null;
    const sampleTip = `僅統計高點人數大於 0 且具多筆快照之有效課程（有效高點累計 ${fmtNum(c.teacher_effective_peak_registered || 0)} 人次）`;
    return `
      <div class="rate-stack" title="${escapeHtml(sampleTip)}">
        <div class="rate-top">
          <span>${fmtPct(c.teacher_composite_drop_rate)}</span>
          ${benchmarkBadgeHtml(c.teacher_benchmark_level, c.teacher_benchmark_label, bench?.scope || "全校平均", bench?.mean ?? null, diff)}
        </div>
        <div class="metric-sub">有效 ${fmtNum(c.teacher_effective_course_count)} 門 / ${fmtNum(c.teacher_effective_semester_count)} 學期</div>
      </div>`;
  }

  async function loadCourses() {
    const [sortBy, sortDir] = $("courseSortSelect").value.split(":");
    const cf = state.classFilter;
    const params = new URLSearchParams({
      schyy: state.currentSchyy,
      smt: state.currentSmt,
      q: $("courseSearchInput").value.trim(),
      division: cf.division,
      department: cf.department,
      grade: cf.grade,
      section: cf.section,
      include_common: cf.includeCommon ? "1" : "0",
      course_type: $("courseTypeFilter").value,
      status: $("courseStatusFilter").value,
      sort_by: sortBy,
      sort_dir: sortDir || "desc",
      page: String(state.coursePage),
      page_size: "50",
    });

    const data = await apiFetch(`/api/analytics/courses?${params.toString()}`);
    renderObsBanner("courseObsBanner", data.semester_observation, state.insightsMeta?.effective_semesters || []);
    $("courseTotalBadge").textContent = `共 ${fmtNum(data.total)} 門課程`;
    $("coursePageInfo").textContent = `第 ${data.page} / ${data.total_pages} 頁`;
    $("btnCoursePrev").disabled = data.page <= 1;
    $("btnCourseNext").disabled = data.page >= data.total_pages;

    lastCourseItemsMap.clear();
    for (const item of data.items) lastCourseItemsMap.set(item.code, item);

    const tbody = $("tbodyCourses");
    tbody.innerHTML = data.items.length
      ? data.items
          .map((c) => {
            const checked = isInCompareList(c.schyy, c.smt, c.code);
            return `
          <tr data-code="${escapeHtml(c.code)}" class="${checked ? "row-selected" : ""}">
            <td class="col-check"><input type="checkbox" data-compare-code="${escapeHtml(c.code)}" ${checked ? "checked" : ""} aria-label="加入比較 ${escapeHtml(c.title_zh)}" /></td>
            <td class="mono-num">${escapeHtml(c.code)}</td>
            <td class="course-title-cell">
              <div class="course-title-main">${escapeHtml(c.title_zh)}</div>
              <div class="course-title-sub">${escapeHtml(c.schedule_raw || "未排時段")} ・ ${escapeHtml(c.division_name || "")}</div>
            </td>
            <td>${escapeHtml(c.course_type)}</td>
            <td>${renderTeacherButtons(c.teacher)}</td>
            <td>${escapeHtml(c.class_name || "—")}</td>
            <td class="num">${fmtNum(c.registered)} / ${c.cap !== null ? fmtNum(c.cap) : "不限"}</td>
            <td class="num">${fmtPct(c.fill_rate)}</td>
            <td class="num">${renderCourseDropCell(c)}</td>
            <td class="num">${renderTeacherDropCell(c)}</td>
            <td>${statusBadgeHtml(c.enrollment_status)}</td>
          </tr>`;
          })
          .join("")
      : `<tr><td colspan="11" class="meta-note">無符合條件的課程資料</td></tr>`;
    syncCompareDock();
  }

  async function loadTeachers() {
    const [sortBy, sortDir] = $("teacherSortSelect").value.split(":");
    const cf = state.classFilter;
    const params = new URLSearchParams({
      q: $("teacherSearchInput").value.trim(),
      schyy: state.currentSchyy,
      smt: state.currentSmt,
      division: cf.division,
      department: cf.department,
      grade: cf.grade,
      section: cf.section,
      include_common: cf.includeCommon ? "1" : "0",
      sort_by: sortBy,
      sort_dir: sortDir || "desc",
      only_with_drop_data: $("teacherOnlyValid").checked ? "1" : "0",
      page: String(state.teacherPage),
      page_size: "50",
    });
    const data = await apiFetch(`/api/analytics/teachers?${params.toString()}`);
    const scopeParts = [cf.division, cf.department, cf.grade, cf.section].filter(Boolean);
    const bannerEl = $("teacherObsBanner");
    if (scopeParts.length) {
      const effText = (data.effective_semesters || []).length
        ? `老師綜合退選率跨有效學期計算：${data.effective_semesters.join("、")}`
        : "目前尚無有效退選觀測學期";
      bannerEl.classList.remove("hidden", "obs-warn");
      bannerEl.innerHTML = `
        <span><strong>名單範圍：</strong>${escapeHtml(state.currentSchyy)}-${escapeHtml(state.currentSmt)} ・ ${escapeHtml(scopeParts.join(" › "))}${cf.includeCommon ? "（含通識／全校共選）" : ""}</span>
        <span class="meta-note">${escapeHtml(effText)}</span>
      `;
    } else {
      renderObsBanner("teacherObsBanner", null, data.effective_semesters || []);
    }
    $("teacherTotalBadge").textContent = `共 ${fmtNum(data.total)} 位教師`;
    $("teacherPageInfo").textContent = `第 ${data.page} / ${data.total_pages} 頁`;
    $("btnTeacherPrev").disabled = data.page <= 1;
    $("btnTeacherNext").disabled = data.page >= data.total_pages;

    const rankOffset = (data.page - 1) * data.page_size;
    const tbody = $("tbodyTeachers");
    tbody.innerHTML = data.items.length
      ? data.items
          .map(
            (t, idx) => `
          <tr data-teacher="${escapeHtml(t.teacher)}" class="${t.teacher === state.teacherProfileName ? "row-selected" : ""}">
            <td class="mono-num">${rankOffset + idx + 1}</td>
            <td><strong>${escapeHtml(t.teacher)}</strong></td>
            <td>${escapeHtml((t.departments || []).slice(0, 2).join("、") || "—")}</td>
            <td class="num">${fmtNum(t.effective_course_count)} / ${fmtNum(t.total_course_count)}</td>
            <td class="num">${fmtNum(t.effective_semester_count)}</td>
            <td class="num">${fmtNum(t.total_registered)}</td>
            <td class="num">${fmtPct(t.avg_fill_rate)}</td>
            <td class="num">${fmtPct(t.composite_drop_rate)}</td>
            <td>${benchmarkBadgeHtml(t.benchmark_level, t.benchmark_label, t.benchmark_scope, t.benchmark_mean, t.benchmark_diff)}</td>
          </tr>`
          )
          .join("")
      : `<tr><td colspan="9" class="meta-note">無符合條件的教師資料</td></tr>`;
  }

  async function openTeacherProfile(name) {
    state.teacherProfileName = name;
    const data = await apiFetch(`/api/analytics/teachers/${encodeURIComponent(name)}`);
    const card = $("teacherProfileCard");
    card.classList.remove("hidden");
    $("tpName").textContent = `${data.teacher} 教師檔案`;
    $("tpMeta").textContent = `${(data.departments || []).join("、") || "未分類科別"} ・ 涵蓋 ${data.total_semester_count} 學期（有效退選觀測 ${data.effective_semester_count} 學期）`;

    $("tpSummaryStats").innerHTML = `
      <div class="mini-stat"><div class="mini-stat-label">跨學期綜合退選率</div><div class="mini-stat-val">${fmtPct(data.composite_drop_rate)}</div><div class="metric-sub">${benchmarkBadgeHtml(data.benchmark_level, data.benchmark_label, data.benchmark_scope, data.benchmark_mean, data.benchmark_diff)}</div></div>
      <div class="mini-stat"><div class="mini-stat-label">有效 / 總開課門數</div><div class="mini-stat-val">${fmtNum(data.effective_course_count)} / ${fmtNum(data.total_course_count)}</div><div class="metric-sub">有效高點 ${fmtNum(data.effective_peak_registered)} 人次</div></div>
      <div class="mini-stat"><div class="mini-stat-label">自高點 / 累計 / 換手</div><div class="mini-stat-val">${fmtPct(data.drop_rate)}</div><div class="metric-sub">累計 ${fmtPct(data.cumulative_drop_rate)} ・ 換手 ${fmtPct(data.churn_rate)}</div></div>
      <div class="mini-stat"><div class="mini-stat-label">平均選取率</div><div class="mini-stat-val">${fmtPct(data.avg_fill_rate)}</div><div class="metric-sub">總修課 ${fmtNum(data.total_registered)} 人次</div></div>
      <div class="mini-stat"><div class="mini-stat-label">超收門數</div><div class="mini-stat-val">${fmtNum(data.over_enrolled_count)}</div><div class="metric-sub">最高快照 ${fmtNum(data.max_snapshot_count)} 次</div></div>
    `;

    $("tbodyTpByType").innerHTML = (data.by_course_type || []).length
      ? data.by_course_type
          .map(
            (r) => `
          <tr>
            <td>${escapeHtml(r.course_type)}</td>
            <td class="num">${fmtNum(r.course_count)} / ${fmtNum(r.effective_course_count)}</td>
            <td class="num">${fmtPct(r.avg_fill_rate)}</td>
            <td class="num">${fmtPct(r.composite_drop_rate)}</td>
            <td>${benchmarkBadgeHtml(r.benchmark_level, r.benchmark_label, r.benchmark_scope, r.benchmark_mean, r.benchmark_diff)}</td>
          </tr>`
          )
          .join("")
      : `<tr><td colspan="5" class="meta-note">尚無資料</td></tr>`;

    $("tbodyTpBySubject").innerHTML = (data.by_subject || []).length
      ? data.by_subject
          .map(
            (r) => `
          <tr>
            <td>${escapeHtml(r.subject)}</td>
            <td class="num">${fmtNum((r.semesters || []).length)}</td>
            <td class="num">${fmtPct(r.avg_fill_rate)}</td>
            <td class="num">${fmtPct(r.composite_drop_rate)}</td>
            <td>${benchmarkBadgeHtml(r.benchmark_level, r.benchmark_label)}</td>
          </tr>`
          )
          .join("")
      : `<tr><td colspan="5" class="meta-note">尚無資料</td></tr>`;

    $("tbodyTpCourses").innerHTML = (data.courses || []).length
      ? data.courses
          .map(
            (c) => `
          <tr data-course-key="${escapeHtml(c.schyy)}:${escapeHtml(c.smt)}:${escapeHtml(c.code)}">
            <td class="mono-num">${escapeHtml(c.label)}</td>
            <td class="mono-num">${escapeHtml(c.code)}</td>
            <td>${escapeHtml(c.title_zh)}</td>
            <td>${escapeHtml(c.course_type || "—")}</td>
            <td>${escapeHtml(c.class_name || "—")}</td>
            <td class="num">${fmtNum(c.registered)} / ${c.cap ?? "不限"}</td>
            <td class="num">${fmtPct(c.fill_rate)}</td>
            <td class="num">${c.has_drop_data ? fmtPct(c.composite_drop_rate) : "—"}</td>
            <td>${c.has_drop_data ? `<span class="bench-badge bench-low">有效觀測</span>` : `<span class="bench-badge bench-none">${c.snapshot_count <= 1 ? "單次快照" : "無變動"}</span>`}</td>
          </tr>`
          )
          .join("")
      : `<tr><td colspan="9" class="meta-note">尚無開課紀錄</td></tr>`;

    card.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  async function jumpToTeacherTab(name) {
    state.teacherProfileName = name;
    document.querySelector('.tab-btn[data-tab="teachers"]').click();
  }

  async function openCourseModal(code, schyyOverride = null, smtOverride = null) {
    const targetSchyy = schyyOverride || state.currentSchyy;
    const targetSmt = smtOverride || state.currentSmt;
    const data = await apiFetch(
      `/api/analytics/courses/${targetSchyy}/${targetSmt}/${encodeURIComponent(code)}/decision`
    );
    const c = data.course;
    state.currentModalCourse = c;
    $("modalCourseTitle").textContent = `${c.code} ${c.title_zh}`;
    $("modalCourseSub").textContent = `${c.schyy}-${c.smt} ・ ${c.course_type || ""} ・ ${c.teacher || "未標註教師"} ・ ${c.schedule_raw || "未排時段"} ・ ${c.class_name || ""}`;
    $("modalObsHint").textContent = data.semester_observation?.observation_label || "";

    const compareBtn = $("btnModalToggleCompare");
    compareBtn.textContent = isInCompareList(c.schyy, c.smt, c.code) ? "移出比較" : "加入比較";

    const outlineLink = $("modalOutlineLink");
    if (c.outline_url) {
      outlineLink.href = c.outline_url;
      outlineLink.classList.remove("hidden");
    } else {
      outlineLink.classList.add("hidden");
    }

    const courseDropVal = c.semester_has_drop_data === false ? null : c.composite_drop_rate;
    $("modalMetricsRow").innerHTML = `
      <div class="mini-stat"><div class="mini-stat-label">最新已選 / 上限</div><div class="mini-stat-val">${c.registered} / ${c.cap ?? "不限"}</div><div class="metric-sub">男女 ${c.male ?? "—"} / ${c.female ?? "—"}</div></div>
      <div class="mini-stat"><div class="mini-stat-label">選取率</div><div class="mini-stat-val">${fmtPct(c.fill_rate)}</div><div class="metric-sub">${statusBadgeHtml(c.enrollment_status)}</div></div>
      <div class="mini-stat" title="${escapeHtml(formatCompositeTooltip(c))}"><div class="mini-stat-label">本課綜合退選率</div><div class="mini-stat-val">${fmtPct(courseDropVal)}</div><div class="metric-sub">${benchmarkBadgeHtml(c.benchmark_level, c.benchmark_label, c.benchmark_scope, c.benchmark_mean, c.benchmark_diff)}</div></div>
      <div class="mini-stat"><div class="mini-stat-label">老師跨學期退選率</div><div class="mini-stat-val">${fmtPct(c.teacher_composite_drop_rate)}</div><div class="metric-sub">${benchmarkBadgeHtml(c.teacher_benchmark_level, c.teacher_benchmark_label)} ・ ${fmtNum(c.teacher_effective_course_count)} 門</div></div>
      <div class="mini-stat"><div class="mini-stat-label">自高點退選率</div><div class="mini-stat-val">${c.semester_has_drop_data === false ? "—" : fmtPct(c.drop_rate)}</div><div class="metric-sub">高點 ${fmtNum(c.peak_registered)} 人</div></div>
      <div class="mini-stat"><div class="mini-stat-label">累計 / 換手</div><div class="mini-stat-val">${c.semester_has_drop_data === false ? "—" : fmtPct(c.cumulative_drop_rate)}</div><div class="metric-sub">換手 ${c.semester_has_drop_data === false ? "—" : fmtPct(c.churn_rate)}</div></div>
    `;

    renderChart("chartCourseHistory", (palette) => ({
      type: "line",
      data: {
        labels: data.history.map((h) => h.captured_at.slice(5, 16).replace("T", " ")),
        datasets: [
          {
            label: "已選人數",
            data: data.history.map((h) => h.registered),
            borderColor: palette.accent,
            backgroundColor: `rgba(${palette.accentRgb}, 0.18)`,
            fill: true,
            tension: 0.2,
          },
          {
            label: "人數上限",
            data: data.history.map((h) => h.cap),
            borderColor: palette.danger,
            borderDash: [5, 5],
            pointRadius: 0,
          },
        ],
      },
      options: { responsive: true, maintainAspectRatio: false },
    }));

    $("tbodyModalHistory").innerHTML = data.history
      .slice()
      .reverse()
      .map(
        (h) => `
        <tr>
          <td class="mono-num">${escapeHtml(h.captured_at)}</td>
          <td class="num">${fmtNum(h.registered)}</td>
          <td class="num">${fmtNum(h.male)}</td>
          <td class="num">${fmtNum(h.female)}</td>
          <td class="num">${fmtNum(h.cap)}</td>
          <td class="num">${fmtPct(h.fill_rate)}</td>
        </tr>`
      )
      .join("");

    // 區 2：授課老師綜合退選率與依修別／課名拆解
    const teacherSec = $("modalTeacherSection");
    teacherSec.innerHTML = (data.teachers || []).length
      ? data.teachers
          .map(
            (t) => `
          <div class="teacher-detail-box">
            <div class="teacher-detail-head">
              <div class="teacher-detail-name">
                <span>${escapeHtml(t.teacher)}</span>
                ${benchmarkBadgeHtml(t.benchmark_level, t.benchmark_label, t.benchmark_scope, t.benchmark_mean, t.benchmark_diff)}
                <span class="meta-note">跨學期綜合退選率 ${fmtPct(t.composite_drop_rate)}（有效 ${fmtNum(t.effective_course_count)} 門 / ${fmtNum(t.effective_semester_count)} 學期）</span>
              </div>
              <button type="button" class="btn btn-secondary btn-sm" data-jump-teacher="${escapeHtml(t.teacher)}">查看完整老師檔案</button>
            </div>
            <div class="charts-grid">
              <div class="table-wrap">
                <table class="data-table">
                  <thead><tr><th>修別</th><th class="num">總/有效</th><th class="num">綜合退選率</th><th>基準</th></tr></thead>
                  <tbody>${(t.by_course_type || [])
                    .map(
                      (r) => `<tr><td>${escapeHtml(r.course_type)}</td><td class="num">${fmtNum(r.course_count)}/${fmtNum(r.effective_course_count)}</td><td class="num">${fmtPct(r.composite_drop_rate)}</td><td>${benchmarkBadgeHtml(r.benchmark_level, r.benchmark_label)}</td></tr>`
                    )
                    .join("")}</tbody>
                </table>
              </div>
              <div class="table-wrap table-scroll-sm">
                <table class="data-table">
                  <thead><tr><th>代表課名</th><th class="num">班數</th><th class="num">綜合退選率</th><th>基準</th></tr></thead>
                  <tbody>${(t.by_subject || [])
                    .slice(0, 8)
                    .map(
                      (r) => `<tr><td>${escapeHtml(r.subject)}</td><td class="num">${fmtNum(r.course_count)}</td><td class="num">${fmtPct(r.composite_drop_rate)}</td><td>${benchmarkBadgeHtml(r.benchmark_level, r.benchmark_label)}</td></tr>`
                    )
                    .join("")}</tbody>
                </table>
              </div>
            </div>
          </div>`
          )
          .join("")
      : `<p class="meta-note">此課程未標註授課教師或尚無老師統計資料。</p>`;

    // 區 3：歷年同課紀錄（全部老師 vs 本課老師）
    const allHist = data.historical_subject?.all_teachers_by_semester || [];
    const sameMap = new Map(
      (data.historical_subject?.same_teacher_by_semester || []).map((r) => [r.label, r])
    );
    $("tbodyModalHistoricalSubject").innerHTML = allHist.length
      ? allHist
          .map((r) => {
            const st = sameMap.get(r.label);
            return `
          <tr>
            <td class="mono-num">${escapeHtml(r.label)}</td>
            <td>${r.has_drop_data ? `<span class="bench-badge bench-low">有效觀測</span>` : `<span class="bench-badge bench-none">無退選快照</span>`}</td>
            <td class="num">${fmtNum(r.course_count)} 班 / ${fmtNum(r.total_registered)} 人</td>
            <td class="num">${fmtPct(r.avg_fill_rate)}</td>
            <td class="num">${r.has_drop_data ? fmtPct(r.composite_drop_rate) : "—"}</td>
            <td class="num">${st ? `${fmtNum(st.course_count)} 班 / ${fmtNum(st.total_registered)} 人` : "—"}</td>
            <td class="num">${st ? fmtPct(st.avg_fill_rate) : "—"}</td>
            <td class="num">${st && st.has_drop_data ? fmtPct(st.composite_drop_rate) : "—"}</td>
          </tr>`;
          })
          .join("")
      : `<tr><td colspan="8" class="meta-note">查無同名歷年課程紀錄。</td></tr>`;

    // 區 4：本學期同課名其他老師橫向比較
    const others = data.same_term_other_teachers || [];
    $("tbodyModalOtherTeachers").innerHTML = others.length
      ? others
          .map(
            (o) => `
          <tr data-switch-code="${escapeHtml(o.code)}" data-switch-schyy="${escapeHtml(o.schyy)}" data-switch-smt="${escapeHtml(o.smt)}">
            <td class="mono-num">${escapeHtml(o.code)}</td>
            <td>${escapeHtml(o.teacher || "—")}</td>
            <td>${escapeHtml(o.class_name || "—")} ・ ${escapeHtml(o.schedule_raw || "未排")}</td>
            <td class="num">${fmtNum(o.registered)} / ${o.cap ?? "不限"}</td>
            <td class="num">${fmtPct(o.fill_rate)}</td>
            <td class="num">${o.semester_has_drop_data === false ? "—" : fmtPct(o.composite_drop_rate)}</td>
            <td class="num">${fmtPct(o.teacher_composite_drop_rate)} ${benchmarkBadgeHtml(o.teacher_benchmark_level, o.teacher_benchmark_label)}</td>
          </tr>`
          )
          .join("")
      : `<tr><td colspan="7" class="meta-note">本學期沒有其他老師開授相同中文課名。</td></tr>`;

    $("courseModal").classList.remove("hidden");
  }

  function syncSubjectTeacherPair(subjEl, tchEl, options, selectedSubj, selectedTch) {
    const allSubjects = options.subjects || [];
    const allTeachers = options.teachers || [];

    const availSubjects = selectedTch
      ? options.teacher_subjects?.[selectedTch] || []
      : allSubjects;
    const availTeachers = selectedSubj
      ? options.subject_teachers?.[selectedSubj] || []
      : allTeachers;

    subjEl.innerHTML =
      `<option value="">全部科目（${allSubjects.length}）</option>` +
      availSubjects
        .map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`)
        .join("");
    const nextSubj = selectedSubj && availSubjects.includes(selectedSubj) ? selectedSubj : "";
    subjEl.value = nextSubj;

    tchEl.innerHTML =
      `<option value="">全部老師（${allTeachers.length}）</option>` +
      availTeachers
        .map((t) => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`)
        .join("");
    const nextTch = selectedTch && availTeachers.includes(selectedTch) ? selectedTch : "";
    tchEl.value = nextTch;

    return [nextSubj, nextTch];
  }

  function syncDropSelectors(options) {
    state.dropOptions = options;
    const [nextSubj, nextTch] = syncSubjectTeacherPair(
      $("dropSubjectSelect"),
      $("dropTeacherSelect"),
      options,
      state.dropSubject,
      state.dropTeacher
    );
    state.dropSubject = nextSubj;
    state.dropTeacher = nextTch;
  }

  async function loadDropAnalysis() {
    const cf = state.classFilter;
    const params = new URLSearchParams({
      schyy: state.currentSchyy,
      smt: state.currentSmt,
      subject: state.dropSubject,
      teacher: state.dropTeacher,
      division: cf.division,
      department: cf.department,
      grade: cf.grade,
      section: cf.section,
      include_common: cf.includeCommon ? "1" : "0",
    });
    const data = await apiFetch(`/api/analytics/drops?${params.toString()}`);
    const opts = data.options || {};
    state.dropOptions = opts;
    const synced = syncAllCascadeGroups(opts);

    syncDropSelectors(opts);

    const s = data.summary;
    const filterDesc = [
      synced.division || "全部學制",
      synced.department || null,
      synced.grade || null,
      synced.section || null,
      synced.includeCommon && synced.department && !COMMON_DEPARTMENTS.has(synced.department)
        ? "含通識／全校共選"
        : null,
      state.dropSubject ? `科目：${state.dropSubject}` : "全部科目",
      state.dropTeacher ? `老師：${state.dropTeacher}` : "全部老師",
    ]
      .filter(Boolean)
      .join(" ・ ");
    $("dropTrendHint").textContent = `${state.currentSchyy}-${state.currentSmt} 學期 ・ ${filterDesc}`;

    $("dropSummaryRow").innerHTML = `
      <div class="mini-stat"><div class="mini-stat-label">符合開課班數</div><div class="mini-stat-val">${fmtNum(s.course_count)}</div></div>
      <div class="mini-stat"><div class="mini-stat-label">高點 &rarr; 最新人數</div><div class="mini-stat-val">${fmtNum(s.total_peak_registered)} &rarr; ${fmtNum(s.total_registered)}</div></div>
      <div class="mini-stat" title="${escapeHtml(formatCompositeTooltip(s))}"><div class="mini-stat-label"><span class="metric-hint">綜合退選率</span></div><div class="mini-stat-val">${fmtPct(s.composite_drop_rate)}</div><div class="metric-sub">原始 ${fmtPct(s.raw_composite_drop_rate)} ・ 高點 ${fmtNum(s.total_peak_registered)} 人</div></div>
      <div class="mini-stat"><div class="mini-stat-label">自高點退選率</div><div class="mini-stat-val">${fmtPct(s.drop_rate)}</div></div>
      <div class="mini-stat"><div class="mini-stat-label">累計退選率</div><div class="mini-stat-val">${fmtPct(s.cumulative_drop_rate)}</div></div>
      <div class="mini-stat"><div class="mini-stat-label">累計加 / 退選人次</div><div class="mini-stat-val">+${fmtNum(s.cumulative_adds)} / -${fmtNum(s.cumulative_drops)}</div></div>
      <div class="mini-stat"><div class="mini-stat-label">平均選取率（觀測 ${s.snapshot_runs_count} 次）</div><div class="mini-stat-val">${fmtPct(s.avg_fill_rate)}</div></div>
    `;

    renderChart("chartDropTrend", (palette) => ({
      type: "line",
      data: {
        labels: (data.timeline || []).map((pt) =>
          pt.captured_at.slice(5, 16).replace("T", " ")
        ),
        datasets: [
          {
            label: "符合條件總修課人數",
            data: (data.timeline || []).map((pt) => pt.total_registered),
            borderColor: palette.accent,
            backgroundColor: `rgba(${palette.accentRgb}, 0.18)`,
            fill: true,
            tension: 0.2,
          },
        ],
      },
      options: { responsive: true, maintainAspectRatio: false },
    }));

    $("tbodyDropGroups").innerHTML = data.groups.length
      ? data.groups
          .map(
            (g) => `
          <tr data-subject="${escapeHtml(g.subject)}" data-teacher="${escapeHtml(g.teacher)}">
            <td>${escapeHtml(g.subject)}</td>
            <td>${escapeHtml(g.teacher)}</td>
            <td class="num">${fmtNum(g.course_count)}</td>
            <td class="num">${fmtNum(g.total_peak_registered)} &rarr; ${fmtNum(g.total_registered)}</td>
            <td class="num">${renderCompositeCell(g.composite_drop_rate, g.raw_composite_drop_rate, g.total_peak_registered, formatCompositeTooltip(g))}</td>
            <td class="num">${fmtPct(g.drop_rate)}</td>
            <td class="num">${fmtPct(g.cumulative_drop_rate)}</td>
          </tr>`
          )
          .join("")
      : `<tr><td colspan="7" class="meta-note">無符合條件的科目/老師資料</td></tr>`;

    $("tbodyDropCourses").innerHTML = data.courses.length
      ? data.courses
          .map(
            (c) => `
          <tr data-code="${escapeHtml(c.code)}">
            <td class="mono-num">${escapeHtml(c.code)}</td>
            <td><div class="course-title-main">${escapeHtml(c.title_zh)}</div><div class="course-title-sub">${escapeHtml(c.class_name || c.division_name || "")}</div></td>
            <td>${escapeHtml(c.teacher || "—")}</td>
            <td class="num">${fmtNum(c.registered)} / ${c.cap !== null ? fmtNum(c.cap) : "不限"}</td>
            <td class="num">${fmtNum(c.peak_registered)} &rarr; ${fmtNum(c.registered)}</td>
            <td class="num">${renderCompositeCell(c.composite_drop_rate, c.raw_composite_drop_rate, c.peak_registered, formatCompositeTooltip(c))}</td>
            <td class="num">${fmtPct(c.drop_rate)}</td>
            <td class="num">${fmtPct(c.cumulative_drop_rate)}</td>
            <td class="num">${fmtPct(c.churn_rate)}</td>
          </tr>`
          )
          .join("")
      : `<tr><td colspan="9" class="meta-note">無符合條件之開課明細</td></tr>`;
  }

  async function loadRankings() {
    const [, data] = await Promise.all([
      loadDropAnalysis(),
      apiFetch(
        `/api/analytics/rankings?schyy=${state.currentSchyy}&smt=${state.currentSmt}&limit=25`
      ),
    ]);

    const compDrops = data.highest_composite_drop_rate || [];
    $("tbodyRankCompositeDrop").innerHTML = compDrops.length
      ? compDrops
          .map(
            (c, i) => `
          <tr data-code="${escapeHtml(c.code)}">
            <td class="mono-num">${i + 1}</td>
            <td><div class="course-title-main">${escapeHtml(c.title_zh)}</div><div class="course-title-sub">${escapeHtml(c.code)} ・ ${escapeHtml(c.class_name || c.division_name || "")}</div></td>
            <td>${escapeHtml(c.teacher || "—")}</td>
            <td class="num">${fmtNum(c.peak_registered)} &rarr; ${fmtNum(c.registered)}</td>
            <td class="num">${fmtPct(c.drop_rate)}</td>
            <td class="num">${fmtPct(c.cumulative_drop_rate)}</td>
            <td class="num">${fmtPct(c.churn_rate)}</td>
            <td class="num">${fmtPct(c.raw_composite_drop_rate)}</td>
            <td class="num">${renderCompositeCell(c.composite_drop_rate, c.raw_composite_drop_rate, c.peak_registered, formatCompositeTooltip(c))}</td>
          </tr>`
          )
          .join("")
      : `<tr><td colspan="9" class="meta-note">需至少 2 次以上快照且人數異動才會產生綜合退選排行</td></tr>`;

    $("tbodyRankOver").innerHTML = data.most_over_enrolled.length
      ? data.most_over_enrolled
          .map(
            (c, i) => `
          <tr data-code="${escapeHtml(c.code)}">
            <td class="mono-num">${i + 1}</td>
            <td><div class="course-title-main">${escapeHtml(c.title_zh)}</div><div class="course-title-sub">${escapeHtml(c.code)} ・ ${escapeHtml(c.division_name)}</div></td>
            <td>${escapeHtml(c.teacher || "—")}</td>
            <td class="num">${c.registered} / ${c.cap}</td>
            <td class="num">+${c.over_enrolled_count}</td>
            <td class="num">${fmtPct(c.fill_rate)}</td>
          </tr>`
          )
          .join("")
      : `<tr><td colspan="6" class="meta-note">暫無滿班或超收課程</td></tr>`;

    $("tbodyRankDrop").innerHTML = data.highest_drop_rate.length
      ? data.highest_drop_rate
          .map(
            (c, i) => `
          <tr data-code="${escapeHtml(c.code)}">
            <td class="mono-num">${i + 1}</td>
            <td><div class="course-title-main">${escapeHtml(c.title_zh)}</div><div class="course-title-sub">${escapeHtml(c.code)}</div></td>
            <td>${escapeHtml(c.teacher || "—")}</td>
            <td class="num">${c.peak_registered} &rarr; ${c.registered}</td>
            <td class="num">-${c.drop_from_peak}</td>
            <td class="num">${fmtPct(c.drop_rate)}</td>
          </tr>`
          )
          .join("")
      : `<tr><td colspan="6" class="meta-note">需至少 2 次以上快照且人數變化才會產生退選排行</td></tr>`;

    $("tbodyRankChurn").innerHTML = data.highest_churn.length
      ? data.highest_churn
          .map(
            (c, i) => `
          <tr data-code="${escapeHtml(c.code)}">
            <td class="mono-num">${i + 1}</td>
            <td><div class="course-title-main">${escapeHtml(c.title_zh)}</div><div class="course-title-sub">${escapeHtml(c.code)}</div></td>
            <td class="num">+${c.cumulative_adds} / -${c.cumulative_drops}</td>
            <td class="num">${c.registered}</td>
            <td class="num">${fmtPct(c.churn_rate)}</td>
          </tr>`
          )
          .join("")
      : `<tr><td colspan="5" class="meta-note">需至少 2 次以上快照才會產生換手率排行</td></tr>`;

    $("tbodyRankRisk").innerHTML = data.under_minimum_risk.length
      ? data.under_minimum_risk
          .map(
            (c, i) => `
          <tr data-code="${escapeHtml(c.code)}">
            <td class="mono-num">${i + 1}</td>
            <td><div class="course-title-main">${escapeHtml(c.title_zh)}</div><div class="course-title-sub">${escapeHtml(c.code)}</div></td>
            <td>${escapeHtml(c.division_name)}</td>
            <td class="num">${c.registered} / ${c.lower_limit}</td>
            <td class="num">-${c.under_minimum_deficit}</td>
          </tr>`
          )
          .join("")
      : `<tr><td colspan="5" class="meta-note">目前無低於人數下限之課程</td></tr>`;

    $("tbodyRankTeachers").innerHTML = data.top_teachers.length
      ? data.top_teachers
          .map(
            (t, i) => `
          <tr data-teacher="${escapeHtml(t.teacher)}">
            <td class="mono-num">${i + 1}</td>
            <td>${escapeHtml(t.teacher)}</td>
            <td class="num">${fmtNum(t.course_count)}</td>
            <td class="num">${fmtNum(t.total_registered)}</td>
            <td class="num">${fmtPct(t.avg_fill_rate)}</td>
            <td class="num">${renderCompositeCell(t.composite_drop_rate, t.raw_composite_drop_rate, null, t.composite_drop_rate !== null && t.composite_drop_rate !== undefined ? `綜合退選率（貝氏平滑 m=15）：${fmtPct(t.composite_drop_rate)}\n原始人數加權：${fmtPct(t.raw_composite_drop_rate)}` : COMPOSITE_TOOLTIP)}</td>
            <td class="num">${fmtPct(t.avg_drop_rate)}</td>
            <td class="num">${fmtNum(t.over_enrolled_count)}</td>
          </tr>`
          )
          .join("")
      : `<tr><td colspan="8" class="meta-note">尚無教師資料</td></tr>`;
  }

  function renderHeatmapGrid(data) {
    const metric = $("heatmapMetricSelect").value;
    const palette = getThemePalette();
    const cellMap = new Map();
    let maxVal = 0;
    for (const cell of data.cells) {
      cellMap.set(`${cell.day}:${cell.period}`, cell);
      const val =
        metric === "avg_fill_rate"
          ? cell.avg_fill_rate || 0
          : Number(cell[metric] || 0);
      if (val > maxVal) maxVal = val;
    }

    let html = `<table class="heatmap-table"><thead><tr><th>節次</th>`;
    for (const day of data.days) html += `<th>週${escapeHtml(day)}</th>`;
    html += `</tr></thead><tbody>`;

    for (const p of data.periods) {
      html += `<tr><th>第 ${p} 節</th>`;
      for (const day of data.days) {
        const cell = cellMap.get(`${day}:${p}`);
        const rawVal =
          metric === "avg_fill_rate"
            ? cell?.avg_fill_rate || 0
            : Number(cell?.[metric] || 0);
        const ratio = maxVal > 0 ? Math.min(1, rawVal / maxVal) : 0;
        let bg;
        let fg;
        if (rawVal === 0) {
          bg = palette.heatmapEmptyBg;
          fg = palette.heatmapEmptyFg;
        } else if (palette.isDark) {
          bg = `rgba(${palette.accentRgb}, ${(0.16 + ratio * 0.68).toFixed(2)})`;
          fg = ratio > 0.62 ? "#0b1623" : "#ececef";
        } else {
          bg = `rgba(${palette.accentRgb}, ${(0.12 + ratio * 0.72).toFixed(2)})`;
          fg = ratio > 0.55 ? "#ffffff" : palette.textPrimary;
        }
        const display =
          metric === "avg_fill_rate"
            ? cell?.avg_fill_rate !== null && cell?.avg_fill_rate !== undefined
              ? `${(cell.avg_fill_rate * 100).toFixed(0)}%`
              : "—"
            : fmtNum(rawVal);

        html += `<td>
          <button type="button" class="heatmap-cell" data-day="${day}" data-period="${p}"
            style="background:${bg};color:${fg}"
            title="週${day} 第${p}節：${cell?.course_count || 0}門課 / ${cell?.total_registered || 0}人次">
            ${display}
          </button>
        </td>`;
      }
      html += `</tr>`;
    }
    html += `</tbody></table>`;
    $("heatmapGridContainer").innerHTML = html;

    $("heatmapGridContainer").onclick = (ev) => {
      const btn = ev.target.closest(".heatmap-cell");
      if (!btn) return;
      const cell = cellMap.get(`${btn.dataset.day}:${btn.dataset.period}`);
      $("heatmapDetailTitle").textContent = `週${btn.dataset.day} 第 ${btn.dataset.period} 節（${cell?.course_count || 0} 門 / ${cell?.total_registered || 0} 人次）`;
      if (!cell || cell.sample_courses.length === 0) {
        $("heatmapDetailBody").innerHTML = `<p class="meta-note">此時段無排課資料。</p>`;
        return;
      }
      $("heatmapDetailBody").innerHTML = `<ul class="heatmap-detail-list">` +
        cell.sample_courses
          .map(
            (s) => `
          <li class="heatmap-detail-item">
            <div class="course-title-main">${escapeHtml(s.code)} ${escapeHtml(s.title_zh)}</div>
            <div class="course-title-sub">已選 ${s.registered} / 上限 ${s.cap ?? "不限"}</div>
          </li>`
          )
          .join("") + `</ul>`;
    };
  }

  async function loadHeatmap() {
    const cf = state.classFilter;
    const params = new URLSearchParams({
      schyy: state.currentSchyy,
      smt: state.currentSmt,
      division: cf.division,
      department: cf.department,
      grade: cf.grade,
      section: cf.section,
      include_common: cf.includeCommon ? "1" : "0",
    });
    const data = await apiFetch(`/api/analytics/heatmap?${params.toString()}`);
    state.lastHeatmapData = data;
    renderHeatmapGrid(data);
  }

  function fmtSignedNum(val, digits = 0) {
    if (val === null || val === undefined) return "—";
    const num = Number(val);
    const formatted = digits > 0 ? num.toFixed(digits) : fmtNum(num);
    if (num > 0) return `<span class="delta-pos">+${formatted}</span>`;
    if (num < 0) return `<span class="delta-neg">${formatted}</span>`;
    return `<span class="delta-flat">0</span>`;
  }

  function fmtSignedPctPt(ratioDiff) {
    if (ratioDiff === null || ratioDiff === undefined) return "—";
    const pp = Number(ratioDiff) * 100;
    if (pp > 0.05) return `<span class="delta-pos">+${pp.toFixed(1)} pp</span>`;
    if (pp < -0.05) return `<span class="delta-neg">${pp.toFixed(1)} pp</span>`;
    return `<span class="delta-flat">0.0 pp</span>`;
  }

  async function loadSemesterComparison() {
    const baseKey = state.compareBase || `${state.currentSchyy}-${state.currentSmt}`;
    const [baseSchyy, baseSmt] = baseKey.split("-");
    const params = new URLSearchParams({
      base_schyy: baseSchyy,
      base_smt: baseSmt,
      subject: state.compareSubject,
      teacher: state.compareTeacher,
    });
    if (state.compareList !== null) {
      params.set("compare", state.compareList.join(","));
    }

    const data = await apiFetch(`/api/analytics/compare?${params.toString()}`);
    const sems = data.available_semesters || [];
    $("compareSingleSemNotice").classList.toggle("hidden", sems.length >= 2);

    const baseSel = $("compareBaseSelect");
    baseSel.innerHTML = sems.length
      ? sems
          .slice()
          .reverse()
          .map(
            (s) =>
              `<option value="${escapeHtml(s.label)}">${escapeHtml(s.schyy)} 學年度 ${escapeHtml(SMT_LABELS[s.smt] || s.smt)}（${s.course_count} 門）</option>`
          )
          .join("")
      : `<option value="${escapeHtml(baseKey)}">${escapeHtml(baseKey)}</option>`;
    baseSel.value = `${data.base_schyy}-${data.base_smt}`;
    state.compareBase = baseSel.value;

    const selectedSet = new Set(data.selected_compare_labels || []);
    $("compareSemestersList").innerHTML = sems.length
      ? sems
          .slice()
          .reverse()
          .map((s) => {
            const isBase = s.label === state.compareBase;
            if (isBase) {
              return `<span class="semester-chip is-base">${escapeHtml(s.label)}（基準單學期）</span>`;
            }
            const checked = selectedSet.has(s.label) ? "checked" : "";
            return `<label class="semester-chip"><input type="checkbox" data-compare-label="${escapeHtml(s.label)}" ${checked} /><span>${escapeHtml(s.label)}（${s.course_count} 門）</span></label>`;
          })
          .join("")
      : `<span class="meta-note">尚無學期資料</span>`;

    const [nextSubj, nextTch] = syncSubjectTeacherPair(
      $("compareSubjectSelect"),
      $("compareTeacherSelect"),
      data.options || {},
      state.compareSubject,
      state.compareTeacher
    );
    state.compareSubject = nextSubj;
    state.compareTeacher = nextTch;

    const b = data.base;
    const m = data.multi_avg;
    const d = data.deltas;

    $("compareKpiGrid").innerHTML = `
      <div class="kpi-card">
        <div class="kpi-label">總修課人次（單學期 vs 多學期平均）</div>
        <div class="kpi-value">${fmtNum(b.total_registered)}</div>
        <div class="kpi-sub">${m ? `多學期平均 ${fmtNum(m.avg_total_registered)} ・ 差異 ${fmtSignedNum(d.registered_diff, 1)} (${d.registered_pct_change !== null ? fmtSignedPctPt(d.registered_pct_change).replace(" pp", "%") : "—"})` : "尚未收錄其他對比學期"}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">平均選取率（滿班率）</div>
        <div class="kpi-value">${fmtPct(b.avg_fill_rate)}</div>
        <div class="kpi-sub">${m ? `多學期平均 ${fmtPct(m.avg_fill_rate)} ・ 差異 ${fmtSignedPctPt(d.fill_rate_diff)}` : "尚無對比學期"}</div>
      </div>
      <div class="kpi-card" title="${escapeHtml(formatCompositeTooltip(b))}">
        <div class="kpi-label"><span class="metric-hint">綜合退選率（單學期 vs 多學期均值）</span></div>
        <div class="kpi-value">${fmtPct(b.composite_drop_rate)}</div>
        <div class="kpi-sub">${m ? `多學期各期均值 ${fmtPct(m.avg_composite_drop_rate)} ・ 差異 ${fmtSignedPctPt(d.composite_drop_rate_diff)}` : "需 2 次以上週期觀測"}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">自高點退選率（單學期內獨立計算）</div>
        <div class="kpi-value">${fmtPct(b.drop_rate)}</div>
        <div class="kpi-sub">${m ? `多學期各期均值 ${fmtPct(m.avg_drop_rate)} ・ 差異 ${fmtSignedPctPt(d.drop_rate_diff)}` : "需 2 次以上週期觀測"}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">換手流動率 / 超收門數</div>
        <div class="kpi-value">${fmtPct(b.churn_rate)} / ${fmtNum(b.over_enrolled_count)}</div>
        <div class="kpi-sub">${m ? `多期均值 ${fmtPct(m.avg_churn_rate)} / ${m.avg_over_enrolled_count} 門` : "尚無對比學期"}</div>
      </div>
    `;

    const rows = data.per_semester || [];
    renderChart("chartCompareFill", (palette) => ({
      type: "bar",
      data: {
        labels: rows.map((r) => (r.is_base ? `${r.label} (基準)` : r.label)),
        datasets: [
          {
            label: "總修課人次",
            data: rows.map((r) => r.total_registered),
            backgroundColor: rows.map((r) => (r.is_base ? palette.accent : palette.chartBarMuted)),
            borderRadius: 4,
            yAxisID: "y",
          },
          {
            type: "line",
            label: "平均選取率 (%)",
            data: rows.map((r) =>
              r.avg_fill_rate !== null ? Number((r.avg_fill_rate * 100).toFixed(1)) : null
            ),
            borderColor: palette.success,
            tension: 0.2,
            yAxisID: "y1",
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        scales: {
          y: { position: "left", title: { display: true, text: "人次" } },
          y1: { position: "right", grid: { drawOnChartArea: false }, title: { display: true, text: "選取率 %" } },
        },
      },
    }));

    renderChart("chartCompareDrop", (palette) => ({
      type: "bar",
      data: {
        labels: rows.map((r) => (r.is_base ? `${r.label} (基準)` : r.label)),
        datasets: [
          {
            label: "綜合退選率 (%)",
            data: rows.map((r) =>
              r.composite_drop_rate !== null && r.composite_drop_rate !== undefined
                ? Number((r.composite_drop_rate * 100).toFixed(1))
                : null
            ),
            backgroundColor: palette.isDark ? "#a78bfa" : "#6d28d9",
            borderRadius: 4,
          },
          {
            label: "自高點退選率 (%)",
            data: rows.map((r) => (r.drop_rate !== null ? Number((r.drop_rate * 100).toFixed(1)) : null)),
            backgroundColor: palette.danger,
            borderRadius: 4,
          },
          {
            label: "累計退選率 (%)",
            data: rows.map((r) =>
              r.cumulative_drop_rate !== null ? Number((r.cumulative_drop_rate * 100).toFixed(1)) : null
            ),
            backgroundColor: palette.warning,
            borderRadius: 4,
          },
          {
            label: "換手流動率 (%)",
            data: rows.map((r) => (r.churn_rate !== null ? Number((r.churn_rate * 100).toFixed(1)) : null)),
            backgroundColor: palette.accent,
            borderRadius: 4,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        scales: {
          y: { title: { display: true, text: "百分比 %" } },
        },
      },
    }));

    let matrixHtml = `
      <tr class="compare-row-highlight">
        <td>${escapeHtml(b.label)} <span class="badge badge-info">基準單學期</span></td>
        <td class="num">${fmtNum(b.course_count)}</td>
        <td class="num">${fmtNum(b.total_registered)}</td>
        <td class="num">${fmtNum(b.total_cap)}</td>
        <td class="num">${fmtPct(b.avg_fill_rate)}</td>
        <td class="num">${renderCompositeCell(b.composite_drop_rate, b.raw_composite_drop_rate, b.total_peak_registered, formatCompositeTooltip(b))}</td>
        <td class="num">${fmtPct(b.drop_rate)}</td>
        <td class="num">${fmtPct(b.cumulative_drop_rate)}</td>
        <td class="num">${fmtPct(b.churn_rate)}</td>
        <td class="num">${fmtNum(b.over_enrolled_count)}</td>
        <td class="num">${fmtNum(b.under_minimum_count)}</td>
        <td class="num">${fmtNum(b.snapshot_runs_count)}</td>
      </tr>
    `;

    if (m && d) {
      matrixHtml += `
        <tr class="compare-row-avg">
          <td>多學期平均（${m.semester_count} 期：${escapeHtml(m.labels.join(", "))}）</td>
          <td class="num">${m.avg_course_count}</td>
          <td class="num">${fmtNum(m.avg_total_registered)}</td>
          <td class="num">${fmtNum(m.avg_total_cap)}</td>
          <td class="num">${fmtPct(m.avg_fill_rate)}</td>
          <td class="num">${fmtPct(m.avg_composite_drop_rate)}</td>
          <td class="num">${fmtPct(m.avg_drop_rate)}</td>
          <td class="num">${fmtPct(m.avg_cumulative_drop_rate)}</td>
          <td class="num">${fmtPct(m.avg_churn_rate)}</td>
          <td class="num">${m.avg_over_enrolled_count}</td>
          <td class="num">${m.avg_under_minimum_count}</td>
          <td class="num">—</td>
        </tr>
        <tr>
          <td>基準與多學期平均差異 (Δ)</td>
          <td class="num">${fmtSignedNum(d.course_count_diff, 1)}</td>
          <td class="num">${fmtSignedNum(d.registered_diff, 1)}</td>
          <td class="num">—</td>
          <td class="num">${fmtSignedPctPt(d.fill_rate_diff)}</td>
          <td class="num">${fmtSignedPctPt(d.composite_drop_rate_diff)}</td>
          <td class="num">${fmtSignedPctPt(d.drop_rate_diff)}</td>
          <td class="num">${fmtSignedPctPt(d.cumulative_drop_rate_diff)}</td>
          <td class="num">${fmtSignedPctPt(d.churn_rate_diff)}</td>
          <td class="num">${fmtSignedNum(d.over_enrolled_diff, 1)}</td>
          <td class="num">${fmtSignedNum(d.under_minimum_diff, 1)}</td>
          <td class="num">—</td>
        </tr>
      `;
    }

    for (const r of rows) {
      if (r.is_base) continue;
      matrixHtml += `
        <tr>
          <td class="mono-num">${escapeHtml(r.label)}</td>
          <td class="num">${fmtNum(r.course_count)}</td>
          <td class="num">${fmtNum(r.total_registered)}</td>
          <td class="num">${fmtNum(r.total_cap)}</td>
          <td class="num">${fmtPct(r.avg_fill_rate)}</td>
          <td class="num">${renderCompositeCell(r.composite_drop_rate, r.raw_composite_drop_rate, r.total_peak_registered, formatCompositeTooltip(r))}</td>
          <td class="num">${fmtPct(r.drop_rate)}</td>
          <td class="num">${fmtPct(r.cumulative_drop_rate)}</td>
          <td class="num">${fmtPct(r.churn_rate)}</td>
          <td class="num">${fmtNum(r.over_enrolled_count)}</td>
          <td class="num">${fmtNum(r.under_minimum_count)}</td>
          <td class="num">${fmtNum(r.snapshot_runs_count)}</td>
        </tr>
      `;
    }
    $("tbodyCompareMatrix").innerHTML = matrixHtml;
  }

  async function loadHistorical() {
    const kw = encodeURIComponent($("histKeywordInput").value.trim());
    const tch = encodeURIComponent($("histTeacherInput").value.trim());
    const [, data] = await Promise.all([
      loadSemesterComparison(),
      apiFetch(`/api/analytics/historical?keyword=${kw}&teacher=${tch}`),
    ]);

    $("tbodyHistoricalMatches").innerHTML = data.matched_records.length
      ? data.matched_records
          .map(
            (m) => `
          <tr>
            <td class="mono-num">${escapeHtml(m.schyy)}-${escapeHtml(m.smt)}</td>
            <td class="mono-num">${escapeHtml(m.code)}</td>
            <td>${escapeHtml(m.title_zh)}</td>
            <td>${escapeHtml(m.teacher || "—")}</td>
            <td>${escapeHtml(m.class_name || "—")}</td>
            <td class="num">${m.registered} / ${m.cap ?? "不限"}</td>
            <td class="num">${fmtPct(m.fill_rate)}</td>
            <td class="num">${renderCompositeCell(m.composite_drop_rate, m.raw_composite_drop_rate, m.peak_registered, formatCompositeTooltip(m))}</td>
            <td class="num">${fmtPct(m.drop_rate)}</td>
          </tr>`
          )
          .join("")
      : `<tr><td colspan="9" class="meta-note">請輸入課名關鍵字或教師姓名查詢跨學期趨勢</td></tr>`;
  }

  function bindEvents() {
    document.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
        document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
        btn.classList.add("active");
        state.activeTab = btn.dataset.tab;
        $(`tab-${state.activeTab}`).classList.add("active");
        refreshActiveTab().catch((e) => showToast(e.message, true));
      });
    });

    $("globalSemesterSelect").addEventListener("change", (e) => {
      const [y, s] = e.target.value.split(":");
      state.currentSchyy = y;
      state.currentSmt = s;
      state.coursePage = 1;
      state.filterOptions = null;
      const selectedSem = state.semesters.find((item) => `${item.schyy}:${item.smt}` === `${y}:${s}`);
      $("headerLastUpdated").textContent = selectedSem?.latest_captured_at
        ? `更新於 ${selectedSem.latest_captured_at.slice(0, 16).replace("T", " ")}`
        : "已收錄資料";
      refreshActiveTab().catch((err) => showToast(err.message, true));
    });

    $("btnQuickExportCsv").addEventListener("click", () => {
      if (IS_STATIC_MODE) {
        window.location.href = `./data/${state.currentSchyy}-${state.currentSmt}/courses.csv`;
      } else {
        window.location.href = `/api/export/csv?schyy=${state.currentSchyy}&smt=${state.currentSmt}`;
      }
    });
    $("btnQuickExportJson").addEventListener("click", () => {
      if (IS_STATIC_MODE) {
        window.location.href = `./data/${state.currentSchyy}-${state.currentSmt}/courses.json`;
      } else {
        window.location.href = `/api/export/json?schyy=${state.currentSchyy}&smt=${state.currentSmt}`;
      }
    });

    for (const key of ["divId", "deptId", "gradeId", "secId", "commonId"]) {
      $(CASCADE_GROUPS.ov[key]).addEventListener("change", () => {
        applyCascadeChange(CASCADE_GROUPS.ov, key);
        loadOverview().catch((e) => showToast(e.message, true));
      });
    }
    $("ovCourseTypeFilter").addEventListener("change", () =>
      loadOverview().catch((e) => showToast(e.message, true))
    );

    let searchTimer = null;
    $("courseSearchInput").addEventListener("input", () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        state.coursePage = 1;
        loadCourses().catch((e) => showToast(e.message, true));
      }, 220);
    });
    for (const key of ["divId", "deptId", "gradeId", "secId", "commonId"]) {
      $(CASCADE_GROUPS.course[key]).addEventListener("change", () => {
        applyCascadeChange(CASCADE_GROUPS.course, key);
        loadCourses().catch((e) => showToast(e.message, true));
      });
    }
    for (const id of ["courseTypeFilter", "courseStatusFilter", "courseSortSelect"]) {
      $(id).addEventListener("change", () => {
        state.coursePage = 1;
        loadCourses().catch((e) => showToast(e.message, true));
      });
    }
    $("btnCoursePrev").addEventListener("click", () => {
      if (state.coursePage > 1) {
        state.coursePage -= 1;
        loadCourses().catch((e) => showToast(e.message, true));
      }
    });
    $("btnCourseNext").addEventListener("click", () => {
      state.coursePage += 1;
      loadCourses().catch((e) => showToast(e.message, true));
    });

    $("tbodyCourses").addEventListener("click", (ev) => {
      const cb = ev.target.closest('input[type="checkbox"][data-compare-code]');
      if (cb) {
        ev.stopPropagation();
        const item = lastCourseItemsMap.get(cb.dataset.compareCode);
        if (item) {
          const ok = toggleCompareCourse(item);
          if (!ok) cb.checked = false;
          else cb.closest("tr")?.classList.toggle("row-selected", cb.checked);
        }
        return;
      }
      const tchBtn = ev.target.closest("[data-open-teacher]");
      if (tchBtn) {
        ev.stopPropagation();
        jumpToTeacherTab(tchBtn.dataset.openTeacher);
        return;
      }
      const row = ev.target.closest("tr[data-code]");
      if (row) openCourseModal(row.dataset.code).catch((e) => showToast(e.message, true));
    });

    // 老師檔案與排行分頁事件
    for (const key of ["divId", "deptId", "gradeId", "secId", "commonId"]) {
      $(CASCADE_GROUPS.teacher[key]).addEventListener("change", () => {
        applyCascadeChange(CASCADE_GROUPS.teacher, key);
        loadTeachers().catch((e) => showToast(e.message, true));
      });
    }
    let teacherTimer = null;
    $("teacherSearchInput").addEventListener("input", () => {
      clearTimeout(teacherTimer);
      teacherTimer = setTimeout(() => {
        state.teacherPage = 1;
        loadTeachers().catch((e) => showToast(e.message, true));
      }, 220);
    });
    for (const id of ["teacherOnlyValid", "teacherSortSelect"]) {
      $(id).addEventListener("change", () => {
        state.teacherPage = 1;
        loadTeachers().catch((e) => showToast(e.message, true));
      });
    }
    $("btnTeacherPrev").addEventListener("click", () => {
      if (state.teacherPage > 1) {
        state.teacherPage -= 1;
        loadTeachers().catch((e) => showToast(e.message, true));
      }
    });
    $("btnTeacherNext").addEventListener("click", () => {
      state.teacherPage += 1;
      loadTeachers().catch((e) => showToast(e.message, true));
    });
    $("tbodyTeachers").addEventListener("click", (ev) => {
      const row = ev.target.closest("tr[data-teacher]");
      if (row) openTeacherProfile(row.dataset.teacher).catch((e) => showToast(e.message, true));
    });
    $("btnCloseTeacherProfile").addEventListener("click", () => {
      state.teacherProfileName = "";
      $("teacherProfileCard").classList.add("hidden");
    });
    $("tbodyTpCourses").addEventListener("click", (ev) => {
      const row = ev.target.closest("tr[data-course-key]");
      if (!row) return;
      const [y, s, code] = row.dataset.courseKey.split(":");
      openCourseModal(code, y, s).catch((e) => showToast(e.message, true));
    });

    // 單課決策彈窗事件
    $("btnCloseModal").addEventListener("click", () => $("courseModal").classList.add("hidden"));
    $("courseModal").addEventListener("click", (ev) => {
      if (ev.target === $("courseModal")) $("courseModal").classList.add("hidden");
    });
    $("btnModalToggleCompare").addEventListener("click", () => {
      if (state.currentModalCourse) {
        toggleCompareCourse(state.currentModalCourse);
        loadCourses().catch(() => {});
      }
    });
    $("modalTeacherSection").addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-jump-teacher]");
      if (!btn) return;
      $("courseModal").classList.add("hidden");
      jumpToTeacherTab(btn.dataset.jumpTeacher);
    });
    $("tbodyModalOtherTeachers").addEventListener("click", (ev) => {
      const row = ev.target.closest("tr[data-switch-code]");
      if (!row) return;
      openCourseModal(row.dataset.switchCode, row.dataset.switchSchyy, row.dataset.switchSmt).catch((e) =>
        showToast(e.message, true)
      );
    });

    // 輕量比較清單與彈窗事件
    $("btnOpenCompareModal").addEventListener("click", openCompareModal);
    $("btnClearCompare").addEventListener("click", () => {
      state.compareItems = [];
      saveCompareList(state.compareItems);
      syncCompareDock();
      if (state.activeTab === "courses") loadCourses().catch(() => {});
    });
    $("btnCloseCompareModal").addEventListener("click", () => $("compareModal").classList.add("hidden"));
    $("compareModal").addEventListener("click", (ev) => {
      if (ev.target === $("compareModal")) $("compareModal").classList.add("hidden");
    });
    $("compareModalBody").addEventListener("click", (ev) => {
      const rmBtn = ev.target.closest("[data-remove-compare]");
      if (!rmBtn) return;
      state.compareItems = state.compareItems.filter((x) => x.key !== rmBtn.dataset.removeCompare);
      saveCompareList(state.compareItems);
      syncCompareDock();
      openCompareModal();
      if (state.activeTab === "courses") loadCourses().catch(() => {});
    });

    $("heatmapMetricSelect").addEventListener("change", () =>
      loadHeatmap().catch((e) => showToast(e.message, true))
    );
    for (const key of ["divId", "deptId", "gradeId", "secId", "commonId"]) {
      $(CASCADE_GROUPS.hm[key]).addEventListener("change", () => {
        applyCascadeChange(CASCADE_GROUPS.hm, key);
        loadHeatmap().catch((e) => showToast(e.message, true));
      });
    }

    $("compareBaseSelect").addEventListener("change", (e) => {
      state.compareBase = e.target.value;
      state.compareList = null;
      loadSemesterComparison().catch((err) => showToast(err.message, true));
    });
    $("compareSubjectSelect").addEventListener("change", (e) => {
      state.compareSubject = e.target.value;
      loadSemesterComparison().catch((err) => showToast(err.message, true));
    });
    $("compareTeacherSelect").addEventListener("change", (e) => {
      state.compareTeacher = e.target.value;
      loadSemesterComparison().catch((err) => showToast(err.message, true));
    });
    $("btnCompareReset").addEventListener("click", () => {
      state.compareSubject = "";
      state.compareTeacher = "";
      state.compareList = null;
      loadSemesterComparison().catch((err) => showToast(err.message, true));
    });
    $("compareSemestersList").addEventListener("change", (ev) => {
      const cb = ev.target.closest('input[type="checkbox"][data-compare-label]');
      if (!cb) return;
      const checkedLabels = Array.from(
        $("compareSemestersList").querySelectorAll('input[type="checkbox"][data-compare-label]:checked')
      ).map((el) => el.dataset.compareLabel);
      state.compareList = checkedLabels;
      loadSemesterComparison().catch((err) => showToast(err.message, true));
    });

    const themeSwitcher = $("themeSwitcher");
    if (themeSwitcher) {
      themeSwitcher.addEventListener("click", (ev) => {
        const btn = ev.target.closest(".theme-btn[data-theme-value]");
        if (!btn) return;
        applyTheme(btn.dataset.themeValue, { persist: true, rerender: true });
      });
    }

    if (window.matchMedia) {
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      const onSystemThemeChange = () => {
        if (state.themePref === "system") {
          applyTheme("system", { persist: false, rerender: true });
        }
      };
      if (typeof mq.addEventListener === "function") {
        mq.addEventListener("change", onSystemThemeChange);
      } else if (typeof mq.addListener === "function") {
        mq.addListener(onSystemThemeChange);
      }
    }

    window.addEventListener("storage", (ev) => {
      if (ev.key === THEME_STORAGE_KEY) {
        applyTheme(loadSavedThemePref(), { persist: false, rerender: true });
      }
    });
  }

  async function init() {
    applyTheme(state.themePref, { persist: false, rerender: false });
    bindEvents();
    await loadSemesters();
    await refreshActiveTab();
  }

  window.addEventListener("DOMContentLoaded", () => {
    init().catch((err) => showToast(`初始化失敗: ${err.message}`, true));
  });
})();
