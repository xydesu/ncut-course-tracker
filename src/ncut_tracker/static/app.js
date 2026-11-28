(() => {
  const CLASS_FILTER_STORAGE_KEY = "ncut_class_filter_v1";
  const THEME_STORAGE_KEY = "ncut_theme_v1";
  const VALID_THEMES = new Set(["light", "dark", "system"]);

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
    activeTab: "overview",
    coursePage: 1,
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

    if (p.endsWith("/api/analytics/courses")) {
      const bundle = await getStaticBundle(sp.get("schyy"), sp.get("smt"));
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
      });
      const sortBy = sp.get("sort_by") || "fill_rate";
      const reverse = (sp.get("sort_dir") || "desc") !== "asc";
      const nonNull = filtered.filter((x) => x[sortBy] !== null && x[sortBy] !== undefined);
      const nulls = filtered.filter((x) => x[sortBy] === null || x[sortBy] === undefined);
      nonNull.sort((a, b) => {
        const av = a[sortBy];
        const bv = b[sortBy];
        if (typeof av === "string") return reverse ? bv.localeCompare(av) : av.localeCompare(bv);
        return reverse ? bv - av : av - bv;
      });
      const ordered = nonNull.concat(nulls);
      const pageSize = Math.max(1, Number(sp.get("page_size") || 50));
      const totalPages = Math.max(1, Math.ceil(ordered.length / pageSize));
      const page = Math.max(1, Math.min(totalPages, Number(sp.get("page") || 1)));
      return {
        items: ordered.slice((page - 1) * pageSize, page * pageSize),
        total: ordered.length,
        page,
        page_size: pageSize,
        total_pages: totalPages,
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
    const semData = await apiFetch("/api/semesters");
    state.semesters = semData.semesters || [];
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
      opt.textContent = `${s.schyy} 學年度 ${SMT_LABELS[s.smt] || s.smt}（${s.course_count} 門 / ${s.run_count} 次觀測）`;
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
    drop: { divId: "dropDivisionFilter", deptId: "dropDeptFilter", gradeId: "dropGradeFilter", secId: "dropSectionFilter", commonId: "dropIncludeCommon" },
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
    if (state.activeTab === "overview") await loadOverview();
    else if (state.activeTab === "courses") {
      await ensureFilterOptionsLoaded();
      await loadCourses();
    } else if (state.activeTab === "rankings") await loadRankings();
    else if (state.activeTab === "heatmap") {
      await ensureFilterOptionsLoaded();
      await loadHeatmap();
    } else if (state.activeTab === "historical") await loadHistorical();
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
    $("courseTotalBadge").textContent = `共 ${fmtNum(data.total)} 門課程`;
    $("coursePageInfo").textContent = `第 ${data.page} / ${data.total_pages} 頁`;
    $("btnCoursePrev").disabled = data.page <= 1;
    $("btnCourseNext").disabled = data.page >= data.total_pages;

    const tbody = $("tbodyCourses");
    tbody.innerHTML = data.items.length
      ? data.items
          .map(
            (c) => `
          <tr data-code="${escapeHtml(c.code)}">
            <td class="mono-num">${escapeHtml(c.code)}</td>
            <td class="course-title-cell">
              <div class="course-title-main">${escapeHtml(c.title_zh)}</div>
              <div class="course-title-sub">${escapeHtml(c.division_name || c.dpt_name || "")}</div>
            </td>
            <td>${escapeHtml(c.course_type)}</td>
            <td>${escapeHtml(c.teacher || "—")}</td>
            <td>${escapeHtml(c.class_name || "—")}</td>
            <td class="num">${fmtNum(c.registered)} / ${c.cap !== null ? fmtNum(c.cap) : "不限"}</td>
            <td class="num">${fmtPct(c.fill_rate)}</td>
            <td class="num">${renderCompositeCell(c.composite_drop_rate, c.raw_composite_drop_rate, c.peak_registered, formatCompositeTooltip(c))}</td>
            <td class="num">${fmtPct(c.drop_rate)}</td>
            <td class="num">${fmtPct(c.churn_rate)}</td>
            <td class="num">${fmtDelta(c.last_delta)}</td>
            <td>${statusBadgeHtml(c.enrollment_status)}</td>
          </tr>`
          )
          .join("")
      : `<tr><td colspan="12" class="meta-note">無符合條件的課程資料</td></tr>`;
  }

  async function openCourseModal(code) {
    const data = await apiFetch(
      `/api/analytics/courses/${state.currentSchyy}/${state.currentSmt}/${encodeURIComponent(code)}/history`
    );
    const c = data.course;
    $("modalCourseTitle").textContent = `${c.code} ${c.title_zh}`;
    $("modalCourseSub").textContent = `${c.title_en ? c.title_en + " ・ " : ""}${c.teacher || "未標註教師"} ・ ${c.schedule_raw || "未排時段"}`;
    const outlineLink = $("modalOutlineLink");
    if (c.outline_url) {
      outlineLink.href = c.outline_url;
      outlineLink.classList.remove("hidden");
    } else {
      outlineLink.classList.add("hidden");
    }

    $("modalMetricsRow").innerHTML = `
      <div class="mini-stat"><div class="mini-stat-label">最新已選 / 上限</div><div class="mini-stat-val">${c.registered} / ${c.cap ?? "不限"}</div></div>
      <div class="mini-stat"><div class="mini-stat-label">選取率</div><div class="mini-stat-val">${fmtPct(c.fill_rate)}</div></div>
      <div class="mini-stat" title="${escapeHtml(formatCompositeTooltip(c))}"><div class="mini-stat-label"><span class="metric-hint">綜合退選率</span></div><div class="mini-stat-val">${fmtPct(c.composite_drop_rate)}</div><div class="metric-sub">原始 ${fmtPct(c.raw_composite_drop_rate)} ・ 高點 ${fmtNum(c.peak_registered)} 人</div></div>
      <div class="mini-stat"><div class="mini-stat-label">自高點退選率</div><div class="mini-stat-val">${fmtPct(c.drop_rate)}</div></div>
      <div class="mini-stat"><div class="mini-stat-label">累計退選率</div><div class="mini-stat-val">${fmtPct(c.cumulative_drop_rate)}</div></div>
      <div class="mini-stat"><div class="mini-stat-label">換手流動率</div><div class="mini-stat-val">${fmtPct(c.churn_rate)}</div></div>
      <div class="mini-stat"><div class="mini-stat-label">男女比</div><div class="mini-stat-val">${c.male ?? "—"} / ${c.female ?? "—"}</div></div>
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

    const mc = data.matched_courses || [];
    $("compareCoursesCount").textContent = `顯示 ${mc.length} 筆開課紀錄`;
    $("tbodyCompareCourses").innerHTML = mc.length
      ? mc
          .map(
            (c) => `
          <tr>
            <td class="mono-num">${escapeHtml(c.schyy)}-${escapeHtml(c.smt)}</td>
            <td class="mono-num">${escapeHtml(c.code)}</td>
            <td>${escapeHtml(c.title_zh)}</td>
            <td>${escapeHtml(c.teacher || "—")}</td>
            <td>${escapeHtml(c.class_name || "—")}</td>
            <td class="num">${c.registered} / ${c.cap ?? "不限"}</td>
            <td class="num">${fmtPct(c.fill_rate)}</td>
            <td class="num">${renderCompositeCell(c.composite_drop_rate, c.raw_composite_drop_rate, c.peak_registered, formatCompositeTooltip(c))}</td>
            <td class="num">${fmtPct(c.drop_rate)}</td>
          </tr>`
          )
          .join("")
      : `<tr><td colspan="9" class="meta-note">無符合條件之課程明細</td></tr>`;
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
      state.dropSubject = "";
      state.dropTeacher = "";
      state.filterOptions = null;
      state.dropOptions = null;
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

    for (const tbodyId of ["tbodyCourses", "tbodyDropCourses", "tbodyRankCompositeDrop", "tbodyRankOver", "tbodyRankDrop", "tbodyRankChurn", "tbodyRankRisk"]) {
      $(tbodyId).addEventListener("click", (ev) => {
        const row = ev.target.closest("tr[data-code]");
        if (row) openCourseModal(row.dataset.code).catch((e) => showToast(e.message, true));
      });
    }

    for (const key of ["divId", "deptId", "gradeId", "secId", "commonId"]) {
      $(CASCADE_GROUPS.drop[key]).addEventListener("change", () => {
        applyCascadeChange(CASCADE_GROUPS.drop, key);
        loadDropAnalysis().catch((err) => showToast(err.message, true));
      });
    }

    $("dropSubjectSelect").addEventListener("change", (e) => {
      state.dropSubject = e.target.value;
      loadDropAnalysis().catch((err) => showToast(err.message, true));
    });
    $("dropTeacherSelect").addEventListener("change", (e) => {
      state.dropTeacher = e.target.value;
      loadDropAnalysis().catch((err) => showToast(err.message, true));
    });
    $("btnDropReset").addEventListener("click", () => {
      state.dropSubject = "";
      state.dropTeacher = "";
      state.classFilter = { division: "", department: "", grade: "", section: "", includeCommon: false };
      saveClassFilter(state.classFilter);
      const opts = state.filterOptions || state.dropOptions;
      if (opts) syncAllCascadeGroups(opts);
      loadDropAnalysis().catch((err) => showToast(err.message, true));
    });
    $("btnDropToCompare").addEventListener("click", () => {
      state.compareBase = `${state.currentSchyy}-${state.currentSmt}`;
      state.compareSubject = state.dropSubject;
      state.compareTeacher = state.dropTeacher;
      state.compareList = null;
      document.querySelector('.tab-btn[data-tab="historical"]').click();
    });
    $("tbodyDropGroups").addEventListener("click", (ev) => {
      const row = ev.target.closest("tr[data-subject]");
      if (!row) return;
      state.dropSubject = row.dataset.subject || "";
      state.dropTeacher = row.dataset.teacher === "未標註教師" ? "" : (row.dataset.teacher || "");
      loadDropAnalysis().catch((err) => showToast(err.message, true));
    });
    $("tbodyRankTeachers").addEventListener("click", (ev) => {
      const row = ev.target.closest("tr[data-teacher]");
      if (!row) return;
      state.dropSubject = "";
      state.dropTeacher = row.dataset.teacher || "";
      loadDropAnalysis()
        .then(() => window.scrollTo({ top: 0, behavior: "smooth" }))
        .catch((err) => showToast(err.message, true));
    });

    $("btnCloseModal").addEventListener("click", () => $("courseModal").classList.add("hidden"));
    $("courseModal").addEventListener("click", (ev) => {
      if (ev.target === $("courseModal")) $("courseModal").classList.add("hidden");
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

    $("btnHistSearch").addEventListener("click", () => loadHistorical().catch((e) => showToast(e.message, true)));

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
