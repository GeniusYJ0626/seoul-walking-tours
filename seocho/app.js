(() => {
  "use strict";

  const DATA_URL = "./data/seocho/places_raw.json";
  const STORIES_URL = "./data/seocho/stories.json";
  const COURSES_URL = "./data/seocho/courses.json";
  const I18N_URL = "./data/seocho/i18n.json";
  const LANG_STORAGE_KEY = "seocho-walking-lang-v1";
  const VISITED_STORAGE_KEY = "seocho-walking-visited-v1";
  const DEFAULT_CENTER = [37.4837, 127.0324];
  const DEFAULT_ZOOM = 13;

  const SUBAREA_ORDER = [
    "전체",
    "잠원 한강·나루",
    "반포·고속터미널",
    "예술의전당·악기거리",
    "서초 법조·강남역",
    "방배·서리풀",
    "양재천·매헌",
    "양재역·우면동",
    "청계산·원지동",
    "내곡·헌인릉",
  ];

  const THEME_OPTIONS = [
    { id: "전체", label: "전체" },
    { id: "history_story", label: "역사·기억" },
    { id: "culture_art", label: "문화·예술" },
    { id: "commerce_craft", label: "상권·공예" },
    { id: "forest_walk", label: "숲길·산책" },
    { id: "rainy_indoor", label: "실내·비오는날" },
    { id: "night_date", label: "야경·데이트" },
  ];

  const WEEKDAY_KO = ["일", "월", "화", "수", "목", "금", "토"];

  function getTodayDateString() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, "0");
    const d = String(now.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  function parseLocalDate(dateStr) {
    const m = String(dateStr || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return new Date();
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  }

  function evaluatePlaceOpenStatus(place, dateStr) {
    const date = parseLocalDate(dateStr);
    const dayIdx = date.getDay(); // 0=일, 1=월, ..., 6=토
    const nthWeek = Math.ceil(date.getDate() / 7);

    const closed = String(place.officialClosed || "").trim();
    const hours = String(place.officialHours || "").trim();
    const closedNoSpace = closed.replace(/\s+/g, "");

    // 1) 명시적 휴무 요일 대조 ("제외한" 구절 제거 후 파싱해 '일요일을 제외한 공휴일' 오탐 방지)
    const closedForWeekday = closed.replace(/[일월화수목금토]요일을\s*제외한/g, "");
    const closedDays = new Set();

    // 범위 패턴: 일요일~월요일, 토~일, 월~금 등
    const rangeRegex = /([일월화수목금토])(?:요일)?\s*[~\-～]\s*([일월화수목금토])(?:요일)?/g;
    let rm;
    while ((rm = rangeRegex.exec(closedForWeekday)) !== null) {
      const startIdx = WEEKDAY_KO.indexOf(rm[1]);
      const endIdx = WEEKDAY_KO.indexOf(rm[2]);
      if (startIdx >= 0 && endIdx >= 0) {
        let cur = startIdx;
        for (let step = 0; step < 7; step += 1) {
          closedDays.add(cur);
          if (cur === endIdx) break;
          cur = (cur + 1) % 7;
        }
      }
    }

    // "매월 둘째, 넷째 월요일" 패턴 처리
    if (/매월.*둘째.*넷째.*([일월화수목금토])요일/.test(closedForWeekday)) {
      const mNth = closedForWeekday.match(/매월.*둘째.*넷째.*([일월화수목금토])요일/);
      if (mNth) {
        const targetDay = WEEKDAY_KO.indexOf(mNth[1]);
        if (dayIdx === targetDay && (nthWeek === 2 || nthWeek === 4)) {
          return { code: "closed", label: t("statusClosedWarn"), cls: "schedule-badge--closed" };
        }
      }
    } else {
      // 개별 요일 명시: "월요일", "일요일", "매주 월", "토·일", "토, 일"
      const singleDayRegex = /([일월화수목금토])요일/g;
      let sm;
      while ((sm = singleDayRegex.exec(closedForWeekday)) !== null) {
        const idx = WEEKDAY_KO.indexOf(sm[1]);
        if (idx >= 0) closedDays.add(idx);
      }
      const pairRegex = /([일월화수목금토])\s*[·,/]\s*([일월화수목금토])(?![가-힣])/g;
      let pm;
      while ((pm = pairRegex.exec(closedForWeekday)) !== null) {
        const i1 = WEEKDAY_KO.indexOf(pm[1]);
        const i2 = WEEKDAY_KO.indexOf(pm[2]);
        if (i1 >= 0) closedDays.add(i1);
        if (i2 >= 0) closedDays.add(i2);
      }
    }

    if (closedDays.has(dayIdx)) {
      return { code: "closed", label: t("statusClosedWarn"), cls: "schedule-badge--closed" };
    }

    // 2) 상시 개방 / 연중무휴 판정 ('상이' 단서가 붙은 시설은 보수적으로 운영 확인 처리)
    if (
      hours.includes("상시 개방") ||
      (closedNoSpace.includes("연중무휴") && !closed.includes("상이"))
    ) {
      return { code: "open", label: t("statusAlwaysOpen"), cls: "schedule-badge--open" };
    }

    // 3) 그 외는 모두 보수적으로 '운영 확인' (공휴일·임시휴무 오판 방지)
    return { code: "check", label: t("statusCheckOpen"), cls: "schedule-badge--check" };
  }

  const state = {
    places: [],
    placeById: new Map(),
    placeBySlug: new Map(),
    placeByNormTitle: new Map(),
    stories: [],
    storyByStopId: new Map(),
    storyBySlug: new Map(),
    storyByNormTitle: new Map(),
    courses: [],
    i18n: null,
    lang: "ko",
    activeCourseId: null,
    activeDetailStopId: null,
    selectedIds: [], // 사용자가 선택한 순서대로 고정 stopId 보관
    pinnedStartId: null, // 사용자가 1번 출발지로 고정한 stopId (null이면 자동 최적 출발지)
    visitedIds: new Set(),
    activeZone: "전체",
    activeThemes: new Set(),
    activeDong: "전체",
    searchQuery: "",
    visitDate: getTodayDateString(),
    startTime: "10:00",
    nearbyAnchorId: null,
    nearbyDismissedQuery: null,
    expandedTrailRoutes: new Set(),
    meta: null,
  };

  let map = null;
  let markersLayer = null;
  let routePolyline = null;
  const markerById = new Map();
  let toastTimer = null;

  // DOM 요소 캐시
  const dom = {
    statusBanner: document.getElementById("status-banner"),
    workspace: document.querySelector(".workspace"),
    langButtons: Array.from(document.querySelectorAll(".lang-btn")),
    mobileSummaryLine: document.getElementById("mobile-summary-line"),
    btnMobileTabList: document.getElementById("btn-mobile-tab-list"),
    btnMobileTabMap: document.getElementById("btn-mobile-tab-map"),
    mobileTabCount: document.getElementById("mobile-tab-count"),
    mobileMapCount: document.getElementById("mobile-map-count"),
    btnTogglePlanner: document.getElementById("btn-toggle-planner"),
    plannerBody: document.getElementById("planner-body"),
    plannerCompactSummary: document.getElementById("planner-compact-summary"),
    plannerToggleLabel: document.getElementById("planner-toggle-label"),
    btnReverseRoute: document.getElementById("btn-reverse-route"),
    btnToggleAdvancedFilters: document.getElementById("btn-toggle-advanced-filters"),
    advancedFiltersBody: document.getElementById("advanced-filters-body"),
    advancedFilterBadge: document.getElementById("advanced-filter-badge"),
    btnResetFiltersInline: document.getElementById("btn-reset-filters-inline"),
    metricTotal: document.getElementById("metric-total"),
    metricSelected: document.getElementById("metric-selected"),
    metricDistance: document.getElementById("metric-distance"),
    searchInput: document.getElementById("search-input"),
    btnClearSearch: document.getElementById("btn-clear-search"),
    exploreVisitDateInput: document.getElementById("explore-visit-date"),
    exploreDateWeekday: document.getElementById("explore-date-weekday"),
    nearbySection: document.getElementById("nearby-section"),
    nearbyHeading: document.getElementById("nearby-heading"),
    nearbyList: document.getElementById("nearby-list"),
    btnCloseNearby: document.getElementById("btn-close-nearby"),
    coursePresets: document.getElementById("course-presets"),
    btnToggleExploreFilters: document.getElementById("btn-toggle-explore-filters"),
    exploreFiltersLabel: document.getElementById("explore-filters-label"),
    exploreFiltersBody: document.getElementById("explore-filters-body"),
    trailsPanel: document.getElementById("trails-panel"),
    btnToggleTrails: document.getElementById("btn-toggle-trails"),
    trailsBody: document.getElementById("trails-body"),
    btnToggleSubarea: document.getElementById("btn-toggle-subarea"),
    subareaToggleLabel: document.getElementById("subarea-toggle-label"),
    subareaDrawerBody: document.getElementById("subarea-drawer-body"),
    zoneTabs: document.getElementById("zone-tabs"),
    themeChips: document.getElementById("theme-chips"),
    dongChips: document.getElementById("dong-chips"),
    filterCount: document.getElementById("filter-count"),
    placesList: document.getElementById("places-list"),
    visitDateInput: document.getElementById("visit-date"),
    startTimeInput: document.getElementById("start-time"),
    scheduleSummary: document.getElementById("schedule-summary"),
    scheduleList: document.getElementById("schedule-list"),
    btnFitMap: document.getElementById("btn-fit-map"),
    btnFloatingMap: document.getElementById("btn-floating-map"),
    btnResetSelection: document.getElementById("btn-reset-selection"),
    btnCopyLink: document.getElementById("btn-copy-link"),
    floatingSelectedCount: document.getElementById("floating-selected-count"),
    floatingSubtext: document.getElementById("floating-subtext"),
    dataMeta: document.getElementById("data-meta"),
    detailModal: document.getElementById("detail-modal"),
    detailBackdrop: document.getElementById("detail-backdrop"),
    detailBadges: document.getElementById("detail-badges"),
    detailTitle: document.getElementById("detail-title"),
    detailAddress: document.getElementById("detail-address"),
    detailBody: document.getElementById("detail-body"),
    btnBackDetail: document.getElementById("btn-back-detail"),
    btnCloseDetail: document.getElementById("btn-close-detail"),
    btnDetailToggleSelect: document.getElementById("btn-detail-toggle-select"),
    btnDetailOfficial: document.getElementById("btn-detail-official"),
    btnDetailKakao: document.getElementById("btn-detail-kakao"),
    toast: document.getElementById("toast"),
  };

  /* ===== 다국어(i18n) 헬퍼 ===== */
  function loadSavedLang() {
    try {
      const saved = localStorage.getItem(LANG_STORAGE_KEY);
      if (saved && ["ko", "en", "ja", "zh"].includes(saved)) {
        state.lang = saved;
      }
    } catch {
      state.lang = "ko";
    }
  }

  function setLanguage(lang) {
    if (!["ko", "en", "ja", "zh"].includes(lang)) return;
    state.lang = lang;
    try {
      localStorage.setItem(LANG_STORAGE_KEY, lang);
    } catch {
      // ignore
    }
    applyStaticI18n();
    renderAll();
    if (state.activeDetailStopId && !dom.detailModal.hidden) {
      const place = state.placeById.get(state.activeDetailStopId);
      if (place) openDetailModal(place);
    }
  }

  function t(key, vars = {}) {
    const dict = (state.i18n && state.i18n.ui && state.i18n.ui[state.lang]) ||
      (state.i18n && state.i18n.ui && state.i18n.ui.ko) || {};
    let text = dict[key] ?? (state.i18n?.ui?.ko?.[key] ?? key);
    for (const [k, v] of Object.entries(vars)) {
      text = text.replace(`{${k}}`, String(v));
    }
    return text;
  }

  function tZone(zone) {
    if (state.lang === "ko" || !state.i18n?.zones?.[zone]) return zone;
    return state.i18n.zones[zone][state.lang] || zone;
  }

  function tDong(dong) {
    if (state.lang === "ko" || !state.i18n?.dongs?.[dong]) return dong;
    return state.i18n.dongs[dong][state.lang] || dong;
  }

  function tCategory(cat) {
    if (state.lang === "ko" || !state.i18n?.categories?.[cat]) return cat;
    return state.i18n.categories[cat][state.lang] || cat;
  }

  function tSource(src) {
    if (state.lang === "ko" || !state.i18n?.sources?.[src]) return src;
    return state.i18n.sources[src][state.lang] || src;
  }

  function tTheme(themeId, fallbackLabel) {
    if (state.lang === "ko" || !state.i18n?.themes?.[themeId]) return fallbackLabel;
    return state.i18n.themes[themeId][state.lang] || fallbackLabel;
  }

  function tCourse(course) {
    if (state.lang === "ko") return { code: course.code, title: course.title };
    const tr = state.i18n?.courses?.[course.courseId]?.[state.lang];
    return tr ? { code: tr.code || course.code, title: tr.title || course.title } : { code: course.code, title: course.title };
  }

  function tPlaceTitle(place) {
    if (!place || state.lang === "ko") return place?.title || "";
    const story = findStoryForPlace(place);
    const slug = story?.slug || place.slug;
    const tr = slug && state.i18n?.places?.[slug]?.[state.lang];
    return (tr && tr.title) || place.title;
  }

  function tPlaceSummary(place) {
    if (!place || state.lang === "ko") return place?.summary || "";
    const story = findStoryForPlace(place);
    const slug = story?.slug || place.slug;
    const tr = slug && state.i18n?.places?.[slug]?.[state.lang];
    return (tr && tr.summary) || place.summary;
  }

  function applyStaticI18n() {
    document.documentElement.lang = state.lang;
    if (state.i18n?.ui?.[state.lang]?.pageTitle) {
      document.title = state.i18n.ui[state.lang].pageTitle;
    }
    dom.langButtons.forEach((btn) => {
      const active = btn.dataset.lang === state.lang;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", String(active));
    });
    document.querySelectorAll("[data-i18n]").forEach((el) => {
      const key = el.getAttribute("data-i18n");
      if (key) {
        const val = t(key);
        if (val && val !== key) el.textContent = val;
      }
    });
    if (dom.searchInput) {
      const ph = t("searchPlaceholder");
      if (ph && ph !== "searchPlaceholder") dom.searchInput.placeholder = ph;
    }
    updatePlannerToggleLabel();
  }

  function updatePlannerToggleLabel() {
    if (!dom.btnTogglePlanner || !dom.plannerToggleLabel) return;
    const expanded = dom.btnTogglePlanner.getAttribute("aria-expanded") === "true";
    dom.plannerToggleLabel.textContent = expanded ? t("plannerCollapse") : t("plannerExpand");
  }

  /* ===== 유틸리티 ===== */
  function escapeHtml(text) {
    return String(text ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function normalizeImageUrl(rawUrl) {
    const trimmed = String(rawUrl ?? "").trim();
    if (!trimmed) return "";
    if (trimmed.startsWith("http://")) {
      return `https://${trimmed.slice("http://".length)}`;
    }
    if (trimmed.startsWith("https://") || trimmed.startsWith("data:image/")) {
      return trimmed;
    }
    if (/^\.\/images\/[A-Za-z0-9._-]+$/.test(trimmed)) {
      return trimmed;
    }
    return "";
  }

  function buildHanjiPlaceholder(place, subtitleText) {
    const box = document.createElement("div");
    box.className = "place-media-placeholder";

    const icon = document.createElement("span");
    icon.className = "place-media-placeholder-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.innerHTML =
      '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10.5" r="1.5"/><path d="M21 16l-5-5L5 19"/></svg>';

    const copy = document.createElement("div");
    copy.className = "place-media-placeholder-text";

    const title = document.createElement("span");
    title.className = "place-media-placeholder-title";
    title.textContent = `${tZone(place.zone || "서초구")} · ${tDong(place.dong || "기타")}`;

    const sub = document.createElement("span");
    sub.className = "place-media-placeholder-sub";
    sub.textContent = subtitleText;

    copy.append(title, sub);
    box.append(icon, copy);
    return box;
  }

  function createPlaceMediaElement(place, variant = "card") {
    const wrapper = document.createElement("div");
    wrapper.className =
      variant === "detail"
        ? "place-media place-media--detail"
        : "place-media";

    const safeUrl = normalizeImageUrl(place.imageUrl);
    if (!safeUrl) {
      wrapper.appendChild(
        buildHanjiPlaceholder(place, t("photoPlaceholder"))
      );
      return wrapper;
    }

    wrapper.classList.add("has-photo");

    const creditText = String(place.imageCredit ?? "").trim() || place.source || "";
    const isNoCropLicense = /[34]\s*유형/.test(creditText);
    if (isNoCropLicense) {
      wrapper.classList.add("place-media--no-crop");
    }

    const img = document.createElement("img");
    img.className = "place-media-img";
    img.src = safeUrl;
    img.alt = `${tPlaceTitle(place)}`;
    img.loading = "lazy";
    img.decoding = "async";

    let creditEl = null;
    if (creditText) {
      creditEl = document.createElement("div");
      creditEl.className = "place-media-credit";
      creditEl.textContent = `${t("photoCreditPrefix")}${creditText}`;
    }

    img.addEventListener("error", () => {
      wrapper.classList.remove("has-photo", "place-media--no-crop");
      wrapper.innerHTML = "";
      wrapper.appendChild(
        buildHanjiPlaceholder(place, t("photoError"))
      );
    });

    wrapper.appendChild(img);
    if (creditEl) {
      wrapper.appendChild(creditEl);
    }
    return wrapper;
  }

  function normalizeTitleKey(text) {
    return String(text ?? "")
      .replace(/[^0-9A-Za-z가-힣]/g, "")
      .toLowerCase();
  }

  function stripParentheses(text) {
    return String(text ?? "").replace(/\([^)]*\)/g, "").trim();
  }

  /* ===== 실데이터 전환 호환성: stopId → slug → 정규화 명칭/별칭 폴백 매칭 ===== */
  function buildStoryIndexes(stories) {
    state.stories = stories;
    state.storyByStopId.clear();
    state.storyBySlug.clear();
    state.storyByNormTitle.clear();

    for (const story of stories) {
      if (story.stopId) state.storyByStopId.set(story.stopId, story);
      if (story.slug) state.storyBySlug.set(story.slug, story);

      const candidates = [
        story.title,
        stripParentheses(story.title),
        ...(Array.isArray(story.aliases) ? story.aliases : []),
      ];
      for (const name of candidates) {
        const key = normalizeTitleKey(name);
        if (key && !state.storyByNormTitle.has(key)) {
          state.storyByNormTitle.set(key, story);
        }
      }
    }
  }

  function buildPlaceIndexes(places) {
    state.places = places;
    state.placeById.clear();
    state.placeBySlug.clear();
    state.placeByNormTitle.clear();

    for (const place of places) {
      if (place.stopId) state.placeById.set(place.stopId, place);
      if (place.slug) state.placeBySlug.set(place.slug, place);

      const candidates = [place.title, stripParentheses(place.title)];
      for (const name of candidates) {
        const key = normalizeTitleKey(name);
        if (key && !state.placeByNormTitle.has(key)) {
          state.placeByNormTitle.set(key, place);
        }
      }
    }
  }

  function findStoryForPlace(place) {
    if (!place) return null;
    if (place.stopId && state.storyByStopId.has(place.stopId)) {
      return state.storyByStopId.get(place.stopId);
    }
    if (place.slug && state.storyBySlug.has(place.slug)) {
      return state.storyBySlug.get(place.slug);
    }

    const keys = [
      normalizeTitleKey(place.title),
      normalizeTitleKey(stripParentheses(place.title)),
    ].filter(Boolean);

    for (const key of keys) {
      if (state.storyByNormTitle.has(key)) {
        return state.storyByNormTitle.get(key);
      }
    }

    return null;
  }

  function resolveCourseStopToPlace(stopRef) {
    if (!stopRef) return null;
    if (stopRef.stopId && state.placeById.has(stopRef.stopId)) {
      return state.placeById.get(stopRef.stopId);
    }
    if (stopRef.slug && state.placeBySlug.has(stopRef.slug)) {
      return state.placeBySlug.get(stopRef.slug);
    }

    const story =
      (stopRef.slug && state.storyBySlug.get(stopRef.slug)) ||
      (stopRef.stopId && state.storyByStopId.get(stopRef.stopId)) ||
      null;

    const candidateNames = [
      stopRef.title,
      stripParentheses(stopRef.title),
      ...(story && Array.isArray(story.aliases) ? story.aliases : []),
    ];

    for (const name of candidateNames) {
      const key = normalizeTitleKey(name);
      if (key && state.placeByNormTitle.has(key)) {
        return state.placeByNormTitle.get(key);
      }
    }

    return null;
  }

  function hasValidCoords(place) {
    return (
      typeof place.lat === "number" &&
      typeof place.lng === "number" &&
      Number.isFinite(place.lat) &&
      Number.isFinite(place.lng)
    );
  }

  function haversineMeters(a, b) {
    const R = 6371000;
    const toRad = (deg) => (deg * Math.PI) / 180;
    const dLat = toRad(b.lat - a.lat);
    const dLng = toRad(b.lng - a.lng);
    const sinLat = Math.sin(dLat / 2);
    const sinLng = Math.sin(dLng / 2);
    const h =
      sinLat * sinLat +
      Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * sinLng * sinLng;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  function estimateWalkLeg(prevPlace, nextPlace) {
    if (!hasValidCoords(prevPlace) || !hasValidCoords(nextPlace)) {
      return { meters: 0, walkMinutes: 15 };
    }
    const straightMeters = haversineMeters(prevPlace, nextPlace);
    const walkingMeters = straightMeters * 1.3;
    const walkMinutes = Math.max(3, Math.round(walkingMeters / 70));
    return { meters: walkingMeters, walkMinutes };
  }

  /* ===== 최적 동선 자동 정렬 (최근접 이웃 + 2-opt 교차 해제) ===== */
  function pathDistanceMeters(places) {
    let total = 0;
    for (let i = 0; i < places.length - 1; i += 1) {
      total += haversineMeters(places[i], places[i + 1]);
    }
    return total;
  }

  function twoOptOpenPath(places) {
    const route = places.slice();
    const n = route.length;
    if (n < 4) return route;

    let improved = true;
    while (improved) {
      improved = false;
      for (let i = 0; i < n - 2; i += 1) {
        for (let k = i + 2; k < n; k += 1) {
          const currentDist =
            haversineMeters(route[i], route[i + 1]) +
            (k + 1 < n ? haversineMeters(route[k], route[k + 1]) : 0);
          const swappedDist =
            haversineMeters(route[i], route[k]) +
            (k + 1 < n ? haversineMeters(route[i + 1], route[k + 1]) : 0);

          if (swappedDist + 1e-6 < currentDist) {
            const reversed = route.slice(i + 1, k + 1).reverse();
            route.splice(i + 1, k - i, ...reversed);
            improved = true;
          }
        }
      }
    }
    return route;
  }

  function optimizeRouteIds(stopIds, pinnedStartId = state.pinnedStartId) {
    if (!Array.isArray(stopIds) || stopIds.length <= 1) {
      return Array.isArray(stopIds) ? stopIds.slice() : [];
    }

    const validPinnedId =
      pinnedStartId && stopIds.includes(pinnedStartId) ? pinnedStartId : null;

    if (stopIds.length === 2) {
      if (validPinnedId && stopIds[0] !== validPinnedId) {
        return [validPinnedId, stopIds[0]];
      }
      return stopIds.slice();
    }

    const withCoords = [];
    const withoutCoords = [];
    for (const id of stopIds) {
      const place = state.placeById.get(id);
      if (!place) continue;
      if (hasValidCoords(place)) {
        withCoords.push(place);
      } else {
        withoutCoords.push(id);
      }
    }

    const pinnedPlace = validPinnedId
      ? withCoords.find((p) => p.stopId === validPinnedId) || null
      : null;

    if (withCoords.length <= 2) {
      let orderedCoords = withCoords.map((p) => p.stopId);
      if (pinnedPlace && orderedCoords[0] !== pinnedPlace.stopId) {
        orderedCoords = [
          pinnedPlace.stopId,
          ...orderedCoords.filter((id) => id !== pinnedPlace.stopId),
        ];
      }
      if (validPinnedId && !pinnedPlace) {
        return [
          validPinnedId,
          ...orderedCoords,
          ...withoutCoords.filter((id) => id !== validPinnedId),
        ];
      }
      return [...orderedCoords, ...withoutCoords];
    }

    const firstPickedId = withCoords[0].stopId;
    const candidateStarts = pinnedPlace
      ? [pinnedPlace]
      : withCoords.length <= 25
      ? withCoords
      : [withCoords[0]];

    let bestRoute = null;
    let bestDist = Infinity;

    for (const startPlace of candidateStarts) {
      const remaining = new Set(withCoords);
      remaining.delete(startPlace);
      const greedy = [startPlace];

      while (remaining.size > 0) {
        const last = greedy[greedy.length - 1];
        let nearest = null;
        let nearestDist = Infinity;
        for (const candidate of remaining) {
          const d = haversineMeters(last, candidate);
          if (d < nearestDist) {
            nearestDist = d;
            nearest = candidate;
          }
        }
        greedy.push(nearest);
        remaining.delete(nearest);
      }

      const refined = twoOptOpenPath(greedy);
      const dist = pathDistanceMeters(refined);
      if (dist < bestDist) {
        bestDist = dist;
        bestRoute = refined;
      }
    }

    // 출발지 고정이 없을 때만: 처음 고른 출발점이 뒤쪽 끝과 더 가까우면 방향을 반전해 자연스럽게 시작
    if (!pinnedPlace && bestRoute && bestRoute.length >= 2) {
      const idx = bestRoute.findIndex((p) => p.stopId === firstPickedId);
      if (idx > bestRoute.length / 2) {
        bestRoute = bestRoute.slice().reverse();
      }
    }

    const orderedWithCoords = (bestRoute || withCoords).map((p) => p.stopId);
    if (validPinnedId && !pinnedPlace) {
      return [
        validPinnedId,
        ...orderedWithCoords,
        ...withoutCoords.filter((id) => id !== validPinnedId),
      ];
    }
    return [...orderedWithCoords, ...withoutCoords];
  }

  function baseStayMinutes(place) {
    const category = place.category || "";
    if (category.includes("문화시설")) return 50;
    if (category.includes("사적") || category.includes("유산")) return 40;
    if (category.includes("관광지")) return 35;
    return 30;
  }

  function parseTimeToMinutes(hhmm) {
    const [hStr, mStr] = String(hhmm || "10:00").split(":");
    const h = Number(hStr);
    const m = Number(mStr);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return 600;
    return h * 60 + m;
  }

  function formatMinutesToHHMM(totalMinutes) {
    const normalized = ((totalMinutes % 1440) + 1440) % 1440;
    const h = Math.floor(normalized / 60);
    const m = normalized % 60;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  }

  function formatDuration(minutes) {
    if (minutes < 60) return t("durMin", { m: minutes });
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return m === 0 ? t("durHour", { h }) : t("durHourMin", { h, m });
  }

  function showToast(message) {
    if (!dom.toast) return;
    dom.toast.textContent = message;
    dom.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      dom.toast.hidden = true;
    }, 2400);
  }

  async function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand("copy");
    document.body.removeChild(textarea);
  }

  function showBanner(message) {
    dom.statusBanner.textContent = message;
    dom.statusBanner.hidden = false;
  }

  function hideBanner() {
    dom.statusBanner.hidden = true;
    dom.statusBanner.textContent = "";
  }

  /* ===== localStorage 방문 완료 ===== */
  function loadVisitedIds() {
    try {
      const raw = localStorage.getItem(VISITED_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        state.visitedIds = new Set(parsed.filter((id) => typeof id === "string"));
      }
    } catch {
      state.visitedIds = new Set();
    }
  }

  function saveVisitedIds() {
    try {
      localStorage.setItem(
        VISITED_STORAGE_KEY,
        JSON.stringify(Array.from(state.visitedIds))
      );
    } catch {
      // 사생활 보호 모드 등 저장 불가 환경 무시
    }
  }

  /* ===== URL 해시 (#s=stopId1,stopId2&d=YYYY-MM-DD&t=HH:MM&start=stopId1) 동기화 ===== */
  function isValidDateString(str) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(str || ""))) return false;
    const [y, m, d] = str.split("-").map(Number);
    const dt = new Date(y, m - 1, d);
    return (
      !Number.isNaN(dt.getTime()) &&
      dt.getFullYear() === y &&
      dt.getMonth() === m - 1 &&
      dt.getDate() === d
    );
  }

  function isValidTimeString(str) {
    return /^([01]\d|2[0-3]):[0-5]\d$/.test(String(str || ""));
  }

  function decodeHashToken(token) {
    try {
      return decodeURIComponent(String(token || "").trim());
    } catch {
      return String(token || "").trim();
    }
  }

  function readStateFromHash() {
    const rawHash = (window.location.hash || "").replace(/^#/, "");
    const params = new Map();
    if (rawHash) {
      for (const part of rawHash.split("&")) {
        const eqIdx = part.indexOf("=");
        if (eqIdx <= 0) continue;
        const key = part.slice(0, eqIdx).trim();
        const val = part.slice(eqIdx + 1);
        if (key) params.set(key, val);
      }
    }

    const validUnique = [];
    const seen = new Set();
    const sRaw = params.get("s") || "";
    if (sRaw) {
      for (const token of sRaw.split(",")) {
        const id = decodeHashToken(token);
        if (id && state.placeById.has(id) && !seen.has(id)) {
          seen.add(id);
          validUnique.push(id);
        }
      }
    }

    const dRaw = decodeHashToken(params.get("d") || "");
    const tRaw = decodeHashToken(params.get("t") || "");
    const startRaw = decodeHashToken(params.get("start") || "");

    const visitDate = isValidDateString(dRaw) ? dRaw : getTodayDateString();
    const startTime = isValidTimeString(tRaw) ? tRaw : "10:00";
    const pinnedStartId =
      startRaw && validUnique.length >= 2 && validUnique.includes(startRaw)
        ? startRaw
        : null;

    return {
      selectedIds: validUnique,
      visitDate,
      startTime,
      pinnedStartId,
    };
  }

  function applyStateFromHash() {
    const parsed = readStateFromHash();
    state.selectedIds = parsed.selectedIds;
    state.visitDate = parsed.visitDate;
    state.startTime = parsed.startTime;
    state.pinnedStartId = parsed.pinnedStartId;

    if (dom.visitDateInput) dom.visitDateInput.value = state.visitDate;
    if (dom.exploreVisitDateInput) dom.exploreVisitDateInput.value = state.visitDate;
    if (dom.startTimeInput) dom.startTimeInput.value = state.startTime;
  }

  function writeSelectedIdsToHash() {
    const baseUrl = `${window.location.pathname}${window.location.search}`;
    const currentState = history.state || null;
    if (state.selectedIds.length === 0) {
      history.replaceState(currentState, "", baseUrl);
      return;
    }
    const encoded = state.selectedIds.map((id) => encodeURIComponent(id)).join(",");
    const parts = [`s=${encoded}`];
    if (isValidDateString(state.visitDate)) {
      parts.push(`d=${encodeURIComponent(state.visitDate)}`);
    }
    if (isValidTimeString(state.startTime)) {
      parts.push(`t=${encodeURIComponent(state.startTime)}`);
    }
    if (
      state.pinnedStartId &&
      state.selectedIds.length >= 2 &&
      state.selectedIds.includes(state.pinnedStartId)
    ) {
      parts.push(`start=${encodeURIComponent(state.pinnedStartId)}`);
    }
    history.replaceState(currentState, "", `${baseUrl}#${parts.join("&")}`);
  }

  /* ===== 필터링 ===== */
  function getPlaceThemes(place) {
    const story = findStoryForPlace(place);
    if (story && Array.isArray(story.themes)) {
      return story.themes;
    }
    return [];
  }

  function getFilteredPlaces() {
    const query = state.searchQuery.trim().toLowerCase();

    // 추천 테마 코스 프리셋이 활성화된 경우 해당 코스 장소들을 걷는 순서대로 표시
    if (state.activeCourseId) {
      const course = state.courses.find((c) => c.courseId === state.activeCourseId);
      if (course) {
        const orderedPlaces = [];
        const seen = new Set();
        for (const stopRef of course.stops || []) {
          const matched = resolveCourseStopToPlace(stopRef);
          if (matched && !seen.has(matched.stopId)) {
            seen.add(matched.stopId);
            orderedPlaces.push(matched);
          }
        }
        return orderedPlaces;
      }
    }

    return state.places
      .filter((place) => {
        if (
          state.activeZone !== "전체" &&
          (place.subArea || place.zone) !== state.activeZone
        ) {
          return false;
        }
        if (state.activeDong !== "전체" && place.dong !== state.activeDong) {
          return false;
        }
        if (state.activeThemes.size > 0) {
          const themes = getPlaceThemes(place);
          if (!themes.some((th) => state.activeThemes.has(th))) {
            return false;
          }
        }
        if (!query) return true;
        const story = findStoryForPlace(place);
        const aliases = story && Array.isArray(story.aliases) ? story.aliases : [];
        const haystack = [
          place.title,
          ...aliases,
          place.address,
          place.dong,
          place.category,
          place.summary,
        ]
          .join(" ")
          .toLowerCase();
        return haystack.includes(query);
      })
      .sort((a, b) => {
        if (query) {
          const rank = (p) => {
            const titleL = String(p.title || "").toLowerCase();
            if (titleL === query) return 0;
            if (titleL.includes(query)) return 1;
            const st = findStoryForPlace(p);
            const als = st && Array.isArray(st.aliases) ? st.aliases : [];
            if (als.some((al) => String(al || "").toLowerCase().includes(query))) return 2;
            return 3;
          };
          const ra = rank(a);
          const rb = rank(b);
          if (ra !== rb) return ra - rb;
        }
        // 1순위: 상세 해설이 연결된 서초 대표 명소·유적 우선, 2순위: 가나다순
        const aHasStory = findStoryForPlace(a) ? 0 : 1;
        const bHasStory = findStoryForPlace(b) ? 0 : 1;
        if (aHasStory !== bHasStory) return aHasStory - bHasStory;
        return String(a.title || "").localeCompare(String(b.title || ""), "ko");
      });
  }

  function getAvailableZones() {
    const counts = new Map();
    counts.set("전체", state.places.length);
    for (const place of state.places) {
      const sa = place.subArea || place.zone || "서초 기타";
      counts.set(sa, (counts.get(sa) || 0) + 1);
    }

    return SUBAREA_ORDER.filter((area) => area === "전체" || (counts.get(area) || 0) > 0).map(
      (zone) => ({ zone, count: counts.get(zone) || 0 })
    );
  }

  function getAvailableDongsForZone(zone) {
    const sourcePlaces =
      zone === "전체"
        ? state.places
        : state.places.filter((place) => place.zone === zone);

    const counts = new Map();
    for (const place of sourcePlaces) {
      const d = place.dong || "기타";
      counts.set(d, (counts.get(d) || 0) + 1);
    }

    const sortedDongs = Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "ko"))
      .map(([dong, count]) => ({ dong, count }));

    return [{ dong: "전체", count: sourcePlaces.length }, ...sortedDongs];
  }

  /* ===== 맞춤 시간표 계산 ===== */
  function buildScheduleEntries() {
    let cursor = parseTimeToMinutes(state.startTime);
    let totalWalkMinutes = 0;
    let totalStayMinutes = 0;
    let totalMeters = 0;

    const entries = [];
    let prevPlace = null;

    state.selectedIds.forEach((id, index) => {
      const place = state.placeById.get(id);
      if (!place) return;

      let legWalkMinutes = 0;
      let legMeters = 0;
      if (prevPlace) {
        const leg = estimateWalkLeg(prevPlace, place);
        legWalkMinutes = leg.walkMinutes;
        legMeters = leg.meters;
        cursor += legWalkMinutes;
        totalWalkMinutes += legWalkMinutes;
        totalMeters += legMeters;
      }

      const rawStay = baseStayMinutes(place);
      const stayMinutes = Math.max(15, Math.round(rawStay / 5) * 5);
      const arriveTime = formatMinutesToHHMM(cursor);
      const departTime = formatMinutesToHHMM(cursor + stayMinutes);
      cursor += stayMinutes;
      totalStayMinutes += stayMinutes;

      entries.push({
        order: index + 1,
        place,
        status: evaluatePlaceOpenStatus(place, state.visitDate),
        arriveTime,
        departTime,
        stayMinutes,
        legWalkMinutes,
        legMeters,
      });

      prevPlace = place;
    });

    return {
      entries,
      totalWalkMinutes,
      totalStayMinutes,
      totalMinutes: totalWalkMinutes + totalStayMinutes,
      totalKm: (totalMeters / 1000).toFixed(1),
      endTime: entries.length > 0 ? entries[entries.length - 1].departTime : state.startTime,
    };
  }

  function buildSchedulePlainText(schedule) {
    const visitDateObj = parseLocalDate(state.visitDate);
    const weekdayLabel = WEEKDAY_KO[visitDateObj.getDay()];
    const lines = [
      `[서초구 도보 답사 맞춤 시간표]`,
      `- 방문 날짜: ${state.visitDate}(${weekdayLabel}) / 출발 시각: ${state.startTime}`,
      `- 총 ${schedule.entries.length}곳 · 예상 소요 ${formatDuration(schedule.totalMinutes)} (도보 약 ${schedule.totalKm}km)`,
      `- ${t("scheduleDateNotice")}`,
      "",
    ];

    for (const item of schedule.entries) {
      const moveNote =
        item.order === 1
          ? "출발 지점"
          : `이전 장소에서 도보 약 ${item.legWalkMinutes}분 (${(item.legMeters / 1000).toFixed(1)}km)`;
      lines.push(
        `${item.order}. ${item.place.title} [${item.status.label}] (${item.place.zone} · ${item.place.dong})`
      );
      lines.push(
        `   시간: ${item.arriveTime} ~ ${item.departTime} (체류 ${item.stayMinutes}분 / ${moveNote})`
      );
      if (item.place.address) {
        lines.push(`   주소: ${item.place.address}`);
      }
    }

    lines.push("");
    lines.push(`내 코스 링크: ${window.location.href}`);
    return lines.join("\n");
  }

  /* ===== 지도 (Leaflet) ===== */
  function initMap() {
    if (typeof window.L === "undefined") {
      showBanner(
        "지도 라이브러리(Leaflet)를 불러오지 못했습니다. 인터넷 연결을 확인한 뒤 새로고침해 주세요."
      );
      return;
    }

    map = window.L.map("map", {
      center: DEFAULT_CENTER,
      zoom: DEFAULT_ZOOM,
      dragging: false,
      boxZoom: false,
      keyboard: false,
      scrollWheelZoom: "center",
      doubleClickZoom: "center",
      touchZoom: "center",
      zoomControl: true,
    });

    window.L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: "&copy; OpenStreetMap contributors",
    }).addTo(map);

    markersLayer = window.L.layerGroup().addTo(map);
  }

  function renderMap() {
    if (!map || !markersLayer) return;

    markersLayer.clearLayers();
    markerById.clear();
    if (routePolyline) {
      routePolyline.remove();
      routePolyline = null;
    }

    const filteredIds = new Set(getFilteredPlaces().map((p) => p.stopId));
    const selectedOrderMap = new Map(
      state.selectedIds.map((id, idx) => [id, idx + 1])
    );

    const routeCoords = [];

    for (const place of state.places) {
      if (!hasValidCoords(place)) continue;
      const order = selectedOrderMap.get(place.stopId);
      const isSelected = typeof order === "number";
      const isFiltered = filteredIds.has(place.stopId);

      const icon = isSelected
        ? window.L.divIcon({
            className: "seocho-pin",
            html: `<div class="seocho-pin-selected">${order}</div>`,
            iconSize: [28, 28],
            iconAnchor: [14, 14],
          })
        : window.L.divIcon({
            className: "seocho-pin",
            html: `<div class="seocho-pin-unselected${isFiltered ? "" : " is-dimmed"}"></div>`,
            iconSize: [14, 14],
            iconAnchor: [7, 7],
          });

      const kakaoUrl = `https://map.kakao.com/link/to/${encodeURIComponent(
        place.title
      )},${place.lat},${place.lng}`;

      const popupEl = document.createElement("div");
      popupEl.style.fontFamily = "'Noto Sans KR', sans-serif";
      popupEl.style.minWidth = "190px";
      popupEl.innerHTML = `
        <strong style="font-size: 14px; color: #1f1e1c;">
          ${isSelected ? `#${order} ` : ""}${escapeHtml(tPlaceTitle(place))}
        </strong>
        <div style="font-size: 12px; color: #5a564f; margin-top: 4px;">
          ${escapeHtml(tZone(place.zone))} · ${escapeHtml(tDong(place.dong))}
        </div>
        <div style="font-size: 12px; color: #5a564f; margin-top: 2px;">
          ${escapeHtml(place.address)}
        </div>
      `;

      const popupActions = document.createElement("div");
      popupActions.style.display = "flex";
      popupActions.style.flexWrap = "wrap";
      popupActions.style.alignItems = "center";
      popupActions.style.gap = "8px";
      popupActions.style.marginTop = "10px";

      const toggleBtn = document.createElement("button");
      toggleBtn.type = "button";
      toggleBtn.textContent = isSelected ? t("removeFromRoute") : t("addToRoute");
      toggleBtn.style.padding = "5px 11px";
      toggleBtn.style.borderRadius = "999px";
      toggleBtn.style.fontSize = "12px";
      toggleBtn.style.fontWeight = "600";
      toggleBtn.style.cursor = "pointer";
      toggleBtn.style.border = isSelected
        ? "1px solid #c94d6b"
        : "1px solid #1f6bb3";
      toggleBtn.style.background = isSelected ? "#faeef1" : "#1f6bb3";
      toggleBtn.style.color = isSelected ? "#c94d6b" : "#ffffff";
      toggleBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        toggleSelectPlace(place.stopId);
        showToast(
          isSelected
            ? t("toastRemovedFromRoute", { title: tPlaceTitle(place) })
            : t("toastAddedToRoute", { title: tPlaceTitle(place) })
        );
      });

      const kakaoAnchor = document.createElement("a");
      kakaoAnchor.href = kakaoUrl;
      kakaoAnchor.target = "_blank";
      kakaoAnchor.rel = "noopener noreferrer";
      kakaoAnchor.textContent = t("kakaoMap");
      kakaoAnchor.style.color = "#1f6bb3";
      kakaoAnchor.style.fontWeight = "600";
      kakaoAnchor.style.fontSize = "12px";

      popupActions.append(toggleBtn, kakaoAnchor);
      popupEl.appendChild(popupActions);

      const marker = window.L.marker([place.lat, place.lng], {
        icon,
        zIndexOffset: isSelected ? 500 + order : 0,
      }).bindPopup(popupEl, { autoPan: false });

      marker.addTo(markersLayer);
      markerById.set(place.stopId, marker);
    }

    for (const id of state.selectedIds) {
      const place = state.placeById.get(id);
      if (place && hasValidCoords(place)) {
        routeCoords.push([place.lat, place.lng]);
      }
    }

    if (routeCoords.length >= 2) {
      routePolyline = window.L.polyline(routeCoords, {
        color: "#1f6bb3",
        weight: 4,
        opacity: 0.88,
        dashArray: "6, 6",
      }).addTo(map);
    }
  }

  function fitMapToCurrentTargets() {
    if (!map) return;

    const targetPlaces =
      state.selectedIds.length > 0
        ? state.selectedIds
            .map((id) => state.placeById.get(id))
            .filter((p) => p && hasValidCoords(p))
        : getFilteredPlaces().filter(hasValidCoords);

    if (targetPlaces.length === 0) {
      map.setMinZoom(11);
      map.setView(DEFAULT_CENTER, DEFAULT_ZOOM, { animate: false });
      return;
    }

    if (targetPlaces.length === 1) {
      map.setMinZoom(12);
      map.setView([targetPlaces[0].lat, targetPlaces[0].lng], 15, {
        animate: false,
      });
      return;
    }

    const bounds = window.L.latLngBounds(
      targetPlaces.map((p) => [p.lat, p.lng])
    );
    map.setMinZoom(10);
    map.fitBounds(bounds, { padding: [48, 48], maxZoom: 15, animate: false });
    map.setMinZoom(map.getZoom());
  }

  function setMobileView(view) {
    if (!dom.workspace) return;
    const nextView = view === "map" ? "map" : "list";
    dom.workspace.dataset.mobileView = nextView;
    if (dom.btnMobileTabList && dom.btnMobileTabMap) {
      const isList = nextView === "list";
      dom.btnMobileTabList.classList.toggle("is-active", isList);
      dom.btnMobileTabList.setAttribute("aria-pressed", String(isList));
      dom.btnMobileTabMap.classList.toggle("is-active", !isList);
      dom.btnMobileTabMap.setAttribute("aria-pressed", String(!isList));
    }
    if (nextView === "map" && map) {
      setTimeout(() => {
        map.invalidateSize();
        fitMapToCurrentTargets();
      }, 60);
    }
  }

  function focusPlaceOnMap(place) {
    if (!map || !hasValidCoords(place)) return;
    if (window.innerWidth < 960) {
      setMobileView("map");
      setTimeout(() => {
        const marker = markerById.get(place.stopId);
        if (marker) marker.openPopup();
      }, 120);
      return;
    }
    const marker = markerById.get(place.stopId);
    if (marker) {
      marker.openPopup();
    }
  }

  /* ===== UI 렌더링 ===== */
  function renderMetrics() {
    const total = state.places.length;
    const selected = state.selectedIds.length;
    const schedule = buildScheduleEntries();

    dom.metricTotal.textContent = `${total}${t("unitPlaces")}`;
    dom.metricSelected.textContent = `${selected}${t("unitPlaces")}`;
    if (dom.metricDistance) {
      dom.metricDistance.textContent = `${schedule.totalKm} km`;
    }
    if (dom.mobileSummaryLine) {
      dom.mobileSummaryLine.textContent =
        selected > 0
          ? `${t("metricTotal")} ${total}${t("unitPlaces")} · ${t("metricSelected")} ${selected}${t("unitPlaces")} · ${schedule.totalKm}km`
          : `${t("metricTotal")} ${total}${t("unitPlaces")} · ${tZone("전체")}`;
    }
    if (dom.plannerCompactSummary) {
      dom.plannerCompactSummary.textContent =
        selected > 0
          ? `${selected}${t("unitPlaces")} · ${state.startTime}→${schedule.endTime} · ${schedule.totalKm}km`
          : t("plannerCompactEmpty");
    }

    // 세부 필터(코스·테마·법정동) 적용 배지 갱신
    let activeAdvancedCount = 0;
    if (state.activeCourseId) activeAdvancedCount += 1;
    if (state.activeThemes.size > 0) activeAdvancedCount += state.activeThemes.size;
    if (state.activeDong !== "전체") activeAdvancedCount += 1;

    if (dom.advancedFilterBadge) {
      dom.advancedFilterBadge.hidden = activeAdvancedCount === 0;
      dom.advancedFilterBadge.textContent = t("filterActiveBadge", { n: activeAdvancedCount });
    }
    if (dom.btnResetFiltersInline) {
      const anyFilter =
        activeAdvancedCount > 0 ||
        state.activeZone !== "전체" ||
        state.searchQuery.trim().length > 0;
      dom.btnResetFiltersInline.hidden = !anyFilter;
    }

    // 02 · EXPLORE 통합 필터 토글 상태 요약 (접혀 있어도 적용 상태 표시)
    let exploreFilterCount = 0;
    if (state.activeZone !== "전체") exploreFilterCount += 1;
    exploreFilterCount += state.activeThemes.size;
    if (state.visitDate && state.visitDate !== getTodayDateString()) {
      exploreFilterCount += 1;
    }
    if (dom.exploreFiltersLabel) {
      dom.exploreFiltersLabel.textContent =
        exploreFilterCount > 0
          ? t("exploreFiltersActive", { n: exploreFilterCount })
          : t("exploreFiltersToggle");
    }
    if (dom.btnToggleExploreFilters) {
      dom.btnToggleExploreFilters.classList.toggle("is-filtered", exploreFilterCount > 0);
    }

    // 검색 중에는 03 · TRAILS 자동 숨김 (본체 카드가 검색창 바로 아래에 1순위로 노출되도록)
    if (dom.trailsPanel) {
      dom.trailsPanel.hidden = state.searchQuery.trim().length > 0;
    }

    if (dom.mobileMapCount) {
      dom.mobileMapCount.hidden = selected === 0;
      dom.mobileMapCount.textContent = String(selected);
    }
    if (dom.btnReverseRoute) {
      dom.btnReverseRoute.hidden = selected < 2;
    }
    if (dom.exploreVisitDateInput && dom.exploreVisitDateInput.value !== state.visitDate) {
      dom.exploreVisitDateInput.value = state.visitDate;
    }
    if (dom.visitDateInput && dom.visitDateInput.value !== state.visitDate) {
      dom.visitDateInput.value = state.visitDate;
    }
    if (dom.exploreDateWeekday) {
      const dayKo = WEEKDAY_KO[parseLocalDate(state.visitDate).getDay()];
      dom.exploreDateWeekday.textContent = t("exploreDateHint", { day: dayKo });
    }

    dom.floatingSelectedCount.textContent = t("floatingSelected", { n: selected });
    dom.floatingSubtext.textContent =
      selected > 0
        ? t("floatingSubActive", { km: schedule.totalKm })
        : t("floatingSubEmpty");
  }

  function renderCoursePresets() {
    if (!dom.coursePresets) return;
    dom.coursePresets.innerHTML = "";

    if (state.courses.length === 0) {
      return;
    }

    const featuredCourses = state.courses.filter((c) => c.featured === true);
    const targetCourses =
      featuredCourses.length > 0 ? featuredCourses : state.courses.slice(0, 2);

    for (const course of targetCourses) {
      const isActive = state.activeCourseId === course.courseId;
      const courseText = tCourse(course);
      const stopCount = (course.stops || []).length;

      const card = document.createElement("div");
      card.className = `trail-card${isActive ? " is-active" : ""}`;
      card.dataset.courseId = course.courseId;

      const header = document.createElement("div");
      header.className = "trail-card-header";

      const titleGroup = document.createElement("div");
      titleGroup.className = "trail-card-title-group";

      const nameEl = document.createElement("strong");
      nameEl.className = "trail-card-name";
      nameEl.textContent = courseText.code;

      const countEl = document.createElement("span");
      countEl.className = "trail-card-count";
      countEl.textContent = `(${stopCount}${t("unitPlaces") || "곳"})`;

      titleGroup.append(nameEl, countEl);

      const actionBtn = document.createElement("button");
      actionBtn.type = "button";
      actionBtn.className = "trail-card-btn";
      actionBtn.setAttribute("aria-pressed", String(isActive));
      actionBtn.textContent = isActive ? t("trailAddedActive") : t("addTrailNow");
      actionBtn.addEventListener("click", () => {
        if (state.activeCourseId === course.courseId) {
          state.activeCourseId = null;
          renderAll();
          showToast(t("toastCourseCleared"));
          return;
        }
        const resolvedIds = [];
        for (const stopRef of course.stops || []) {
          const matched = resolveCourseStopToPlace(stopRef);
          if (matched && !resolvedIds.includes(matched.stopId)) {
            resolvedIds.push(matched.stopId);
          }
        }
        if (resolvedIds.length === 0) {
          showToast(`${courseText.code}: 0`);
          return;
        }
        state.activeCourseId = course.courseId;
        state.pinnedStartId = null;
        state.selectedIds = optimizeRouteIds(resolvedIds, null);
        state.activeZone = "전체";
        state.activeThemes.clear();
        state.activeDong = "전체";
        state.searchQuery = "";
        dom.searchInput.value = "";
        dom.btnClearSearch.hidden = true;
        writeSelectedIdsToHash();
        renderAll();
        showToast(t("toastCourseAdded", { code: courseText.code, n: resolvedIds.length }));
      });

      header.append(titleGroup, actionBtn);
      card.appendChild(header);

      if (course.badge) {
        const badgeEl = document.createElement("span");
        badgeEl.className = "trail-card-badge";
        badgeEl.textContent = course.badge;
        card.appendChild(badgeEl);
      }

      if (course.description) {
        const descEl = document.createElement("p");
        descEl.className = "trail-card-desc";
        descEl.textContent = course.description;
        card.appendChild(descEl);
      }

      const isRouteOpen = state.expandedTrailRoutes.has(course.courseId);
      const routeToggleBtn = document.createElement("button");
      routeToggleBtn.type = "button";
      routeToggleBtn.className = "trail-route-toggle";
      routeToggleBtn.setAttribute("aria-expanded", String(isRouteOpen));
      routeToggleBtn.textContent = isRouteOpen ? t("hideTrailStops") : t("showTrailStops");

      const routeEl = document.createElement("p");
      routeEl.className = "trail-card-route";
      routeEl.hidden = !isRouteOpen;
      routeEl.textContent = courseText.title;

      routeToggleBtn.addEventListener("click", () => {
        const nextOpen = !state.expandedTrailRoutes.has(course.courseId);
        if (nextOpen) {
          state.expandedTrailRoutes.add(course.courseId);
        } else {
          state.expandedTrailRoutes.delete(course.courseId);
        }
        routeEl.hidden = !nextOpen;
        routeToggleBtn.setAttribute("aria-expanded", String(nextOpen));
        routeToggleBtn.textContent = nextOpen ? t("hideTrailStops") : t("showTrailStops");
      });

      card.append(routeToggleBtn, routeEl);

      dom.coursePresets.appendChild(card);
    }
  }

  function openDetailModal(place) {
    if (!place || !dom.detailModal) return;
    state.activeDetailStopId = place.stopId;
    const story = findStoryForPlace(place);

    dom.detailBadges.innerHTML = "";
    const badgeSpecs = [
      { cls: "badge--source", text: tSource(place.source || "공공데이터") },
      { cls: "badge--zone", text: tZone(place.zone || "서초 기타") },
      { cls: "badge--dong", text: tDong(place.dong || "기타") },
      { cls: "badge--category", text: tCategory(place.category || "기타") },
    ];
    for (const spec of badgeSpecs) {
      const span = document.createElement("span");
      span.className = `badge ${spec.cls}`;
      span.textContent = spec.text;
      dom.detailBadges.appendChild(span);
    }

    dom.detailTitle.textContent = tPlaceTitle(place);
    dom.detailAddress.textContent = place.address || "";
    dom.detailBody.innerHTML = "";

    // 0. 공공누리·현장 사진 또는 한지 톤 플레이스홀더
    dom.detailBody.appendChild(createPlaceMediaElement(place, "detail"));

    // 0-2. 보조 현장 사진 (extraImages가 있는 경우 상세 창에만 표시)
    if (Array.isArray(place.extraImages) && place.extraImages.length > 0) {
      const extraWrap = document.createElement("div");
      extraWrap.className = "detail-extra-media";
      for (const item of place.extraImages) {
        const rawUrl = typeof item === "string" ? item : item && item.url;
        const safeExtraUrl = normalizeImageUrl(rawUrl);
        if (!safeExtraUrl) continue;
        const fig = document.createElement("figure");
        fig.className = "detail-extra-figure";
        const img = document.createElement("img");
        img.className = "detail-extra-img";
        img.src = safeExtraUrl;
        img.alt = (typeof item === "object" && item && item.caption) || tPlaceTitle(place);
        img.loading = "lazy";
        img.decoding = "async";
        img.addEventListener("error", () => fig.remove());
        fig.appendChild(img);
        if (typeof item === "object" && item && item.caption) {
          const cap = document.createElement("figcaption");
          cap.className = "detail-extra-caption";
          cap.textContent = item.caption;
          fig.appendChild(cap);
        }
        extraWrap.appendChild(fig);
      }
      if (extraWrap.childElementCount > 0) {
        dom.detailBody.appendChild(extraWrap);
      }
    }

    // 방문 전 공식 안내 확인 문구 (데이터 verified 플래그는 내부 유지, 화면에는 간결한 안내만 표시)
    const notice = document.createElement("div");
    notice.className = "detail-draft-notice";
    notice.textContent = t("detailNotice");
    dom.detailBody.appendChild(notice);

    // 1. 자세한 이야기 (문헌·기본 안내)
    const storySection = document.createElement("section");
    storySection.className = "detail-section";
    const storyHeading = document.createElement("h3");
    storyHeading.textContent = t("detailStory");
    storySection.appendChild(storyHeading);

    const paragraphs =
      story && Array.isArray(story.story) && story.story.length > 0
        ? story.story
        : [tPlaceSummary(place) || place.summary || ""];
    for (const text of paragraphs) {
      const p = document.createElement("p");
      p.textContent = text;
      storySection.appendChild(p);
    }
    dom.detailBody.appendChild(storySection);

    // 1-2. 전해지는 이야기 (구전·설화) — 값이 있을 때만 분리 표시
    if (
      story &&
      Array.isArray(story.oralTradition) &&
      story.oralTradition.length > 0
    ) {
      const oralSection = document.createElement("section");
      oralSection.className = "detail-section detail-oral-box";
      const oralHeading = document.createElement("h3");
      oralHeading.textContent = t("detailOral");
      oralSection.appendChild(oralHeading);
      for (const oralText of story.oralTradition) {
        const p = document.createElement("p");
        p.textContent = oralText;
        oralSection.appendChild(p);
      }
      dom.detailBody.appendChild(oralSection);
    }

    // 2. 꼭 볼 것
    if (story && Array.isArray(story.highlights) && story.highlights.length > 0) {
      const sec = document.createElement("section");
      sec.className = "detail-section";
      const h3 = document.createElement("h3");
      h3.textContent = t("detailHighlights");
      const ul = document.createElement("ul");
      ul.className = "detail-list";
      for (const item of story.highlights) {
        const li = document.createElement("li");
        li.textContent = item;
        ul.appendChild(li);
      }
      sec.append(h3, ul);
      dom.detailBody.appendChild(sec);
    }

    // 3. 사진 포인트
    if (story && Array.isArray(story.photoTips) && story.photoTips.length > 0) {
      const sec = document.createElement("section");
      sec.className = "detail-section";
      const h3 = document.createElement("h3");
      h3.textContent = t("detailPhotoTips");
      const ul = document.createElement("ul");
      ul.className = "detail-list";
      for (const tip of story.photoTips) {
        const li = document.createElement("li");
        li.textContent = tip;
        ul.appendChild(li);
      }
      sec.append(h3, ul);
      dom.detailBody.appendChild(sec);
    }

    // 4. 관람 정보 (places_raw.json 공식값 / stories.json 검증값 우선, 없으면 '방문 전 공식 안내 확인')
    const defaultVisitMsg = t("visitCheckOfficial");
    const isSpecificVisitValue = (val) => {
      const s = String(val ?? "").trim();
      return Boolean(s && s !== "방문 전 공식 안내 확인");
    };
    const pickVisitField = (officialVal, storyVal) => {
      if (isSpecificVisitValue(officialVal)) return { text: String(officialVal).trim(), fromPublic: true };
      if (isSpecificVisitValue(storyVal)) return { text: String(storyVal).trim(), fromPublic: false };
      return { text: defaultVisitMsg, fromPublic: false };
    };

    const storyVisit = (story && story.visitInfo) || {};
    const hoursPick = pickVisitField(place.officialHours, storyVisit.hours);
    const closedPick = pickVisitField(place.officialClosed, storyVisit.closed);
    const feePick = pickVisitField(place.officialFee, storyVisit.fee);
    const hasPublicVisitData = hoursPick.fromPublic || closedPick.fromPublic || feePick.fromPublic;

    const visitSec = document.createElement("section");
    visitSec.className = "detail-section";
    const visitH3 = document.createElement("h3");
    visitH3.textContent = t("detailVisitInfo");
    const grid = document.createElement("div");
    grid.className = "detail-visit-grid";

    const visitRows = [
      [t("visitHours"), hoursPick.text],
      [t("visitClosed"), closedPick.text],
      [t("visitFee"), feePick.text],
    ];
    for (const [label, value] of visitRows) {
      const dt = document.createElement("span");
      dt.className = "detail-visit-label";
      dt.textContent = label;
      const dd = document.createElement("span");
      dd.className = "detail-visit-value";
      dd.textContent = value;
      grid.append(dt, dd);
    }
    visitSec.append(visitH3, grid);

    if (hasPublicVisitData) {
      const dataNote = document.createElement("p");
      dataNote.className = "detail-visit-note";
      dataNote.textContent = `${t("visitDataNote")} · ${t("detailNaverHint")}`;
      visitSec.appendChild(dataNote);
    } else {
      const naverNote = document.createElement("p");
      naverNote.className = "detail-visit-note";
      naverNote.textContent = t("detailNaverHint");
      visitSec.appendChild(naverNote);
    }

    // 관람정보 박스 하단 원클릭 액션 버튼 (공식 홈페이지 · 전화 문의 · 네이버 지도 실시간 영업정보)
    const visitActions = document.createElement("div");
    visitActions.className = "detail-visit-actions";

    const rawOfficialUrl = String((story && story.officialUrl) || place.officialUrl || "").trim();
    const safeOfficialUrl = /^https?:\/\//i.test(rawOfficialUrl)
      ? rawOfficialUrl.replace(/^http:\/\//i, "https://")
      : "";
    if (safeOfficialUrl) {
      const siteBtn = document.createElement("a");
      siteBtn.className = "detail-visit-btn detail-visit-btn--primary";
      siteBtn.href = safeOfficialUrl;
      siteBtn.target = "_blank";
      siteBtn.rel = "noopener noreferrer";
      siteBtn.textContent = t("officialSite");
      visitActions.appendChild(siteBtn);
    }

    const telText = String(place.tel || "").trim();
    const dialableTel = telText.replace(/[^0-9+*-]/g, "");
    if (telText && dialableTel) {
      const telBtn = document.createElement("a");
      telBtn.className = "detail-visit-btn";
      telBtn.href = `tel:${dialableTel}`;
      telBtn.textContent = `📞 ${t("callInquiry")} (${telText})`;
      visitActions.appendChild(telBtn);
    }

    const naverBtn = document.createElement("a");
    naverBtn.className = "detail-visit-btn detail-visit-btn--naver";
    naverBtn.href = `https://map.naver.com/p/search/${encodeURIComponent(`서초구 ${place.title}`)}`;
    naverBtn.target = "_blank";
    naverBtn.rel = "noopener noreferrer";
    naverBtn.textContent = t("naverLiveInfo");
    visitActions.appendChild(naverBtn);

    visitSec.appendChild(visitActions);
    dom.detailBody.appendChild(visitSec);

    // 5. 현장 주의사항
    if (story && Array.isArray(story.cautions) && story.cautions.length > 0) {
      const sec = document.createElement("section");
      sec.className = "detail-section detail-caution-box";
      const h3 = document.createElement("h3");
      h3.textContent = t("detailCautions");
      const ul = document.createElement("ul");
      ul.className = "detail-list";
      for (const caution of story.cautions) {
        const li = document.createElement("li");
        li.textContent = caution;
        ul.appendChild(li);
      }
      sec.append(h3, ul);
      dom.detailBody.appendChild(sec);
    }

    // 6. 참고 자료
    if (story && Array.isArray(story.references) && story.references.length > 0) {
      const cleanRefs = [];
      const seenRefs = new Set();
      for (const rawRef of story.references) {
        let label = String(rawRef || "").trim();
        if (!label) continue;
        // 《서울 洞의 역사》 권·쪽수·괄호 표기 제거 (데이터 원문은 stories.json에 보존)
        if (/^《서울\s*洞의\s*역사/.test(label)) {
          label = "《서울 洞의 역사》";
        } else {
          // 괄호 안 URL 또는 도메인 표기 정리
          label = label
            .replace(/,\s*https?:\/\/[^\s)]+/g, "")
            .replace(/\s*\(https?:\/\/[^)]+\)/g, "")
            .replace(/\s*\((?:[a-z0-9-]+\.)+[a-z]{2,}\)/gi, "")
            .replace(/https?:\/\/\S+/g, "")
            .replace(/\(\s*,\s*/g, "(")
            .replace(/\s*,\s*\)/g, ")")
            .replace(/\(\s*\)/g, "")
            .trim();
        }
        if (label && !seenRefs.has(label)) {
          seenRefs.add(label);
          cleanRefs.push(label);
        }
      }
      if (cleanRefs.length > 0) {
        const refs = document.createElement("p");
        refs.className = "detail-refs";
        refs.textContent = `${t("detailRefs")}${cleanRefs.join(" · ")}`;
        dom.detailBody.appendChild(refs);
      }
    }

    const wasClosed = dom.detailModal.hidden;
    updateDetailFooterState(place, story);
    dom.detailModal.hidden = false;
    dom.detailBody.scrollTop = 0;
    document.body.style.overflow = "hidden";
    if (wasClosed && !(history.state && history.state.seochoDetailOpen)) {
      history.pushState({ seochoDetailOpen: true }, "", window.location.href);
    }
    (dom.btnBackDetail || dom.btnCloseDetail).focus();
  }

  function updateDetailFooterState(place, story = null) {
    if (!place) return;
    const resolvedStory = story || findStoryForPlace(place);
    const isSelected = state.selectedIds.includes(place.stopId);
    dom.btnDetailToggleSelect.textContent = isSelected
      ? t("removeFromRoute")
      : t("addToRoute");

    if (dom.btnDetailOfficial) {
      const directUrl =
        (resolvedStory && resolvedStory.officialUrl) || place.officialUrl || "";
      if (directUrl && directUrl.startsWith("https://")) {
        dom.btnDetailOfficial.href = directUrl;
        dom.btnDetailOfficial.textContent = t("officialSite");
        dom.btnDetailOfficial.hidden = false;
      } else {
        dom.btnDetailOfficial.hidden = true;
      }
    }

    if (hasValidCoords(place)) {
      dom.btnDetailKakao.href = `https://map.kakao.com/link/to/${encodeURIComponent(
        place.title
      )},${place.lat},${place.lng}`;
      dom.btnDetailKakao.textContent = t("kakaoMap");
      dom.btnDetailKakao.hidden = false;
    } else {
      dom.btnDetailKakao.hidden = true;
    }
  }

  function closeDetailModal({ fromPopstate = false } = {}) {
    if (!dom.detailModal || dom.detailModal.hidden) return;
    dom.detailModal.hidden = true;
    document.body.style.overflow = "";
    state.activeDetailStopId = null;
    if (!fromPopstate && history.state && history.state.seochoDetailOpen) {
      history.back();
    }
  }

  function renderZoneTabs() {
    if (!dom.zoneTabs) return;
    dom.zoneTabs.innerHTML = "";
    const zones = getAvailableZones();

    let activeCount = state.places.length;
    for (const { zone, count } of zones) {
      if (state.activeZone === zone) activeCount = count;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.role = "tab";
      btn.className = `zone-tab${state.activeZone === zone ? " is-active" : ""}`;
      btn.setAttribute("aria-selected", String(state.activeZone === zone));

      const labelSpan = document.createElement("span");
      labelSpan.textContent = zone === "전체" ? tZone("전체") : zone;
      const countSpan = document.createElement("span");
      countSpan.className = "tab-count";
      countSpan.textContent = `(${count})`;

      btn.append(labelSpan, countSpan);
      btn.addEventListener("click", () => {
        state.activeCourseId = null;
        state.activeZone = zone;
        state.activeDong = "전체";
        renderAll();
      });
      dom.zoneTabs.appendChild(btn);
    }

    if (dom.subareaToggleLabel) {
      dom.subareaToggleLabel.textContent =
        state.activeZone === "전체"
          ? t("subAreaToggleDefault", { n: state.places.length })
          : t("subAreaToggleActive", { area: state.activeZone, n: activeCount });
    }
    if (dom.btnToggleSubarea) {
      dom.btnToggleSubarea.classList.toggle("is-filtered", state.activeZone !== "전체");
    }
  }

  function renderThemeChips() {
    if (!dom.themeChips) return;
    dom.themeChips.innerHTML = "";

    const basePlaces = state.places.filter((place) => {
      if (
        state.activeZone !== "전체" &&
        (place.subArea || place.zone) !== state.activeZone
      ) {
        return false;
      }
      if (state.activeDong !== "전체" && place.dong !== state.activeDong) {
        return false;
      }
      return true;
    });

    for (const opt of THEME_OPTIONS) {
      const count =
        opt.id === "전체"
          ? basePlaces.length
          : basePlaces.filter((p) => getPlaceThemes(p).includes(opt.id)).length;
      const isActive =
        opt.id === "전체"
          ? state.activeThemes.size === 0
          : state.activeThemes.has(opt.id);

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `theme-chip${isActive ? " is-active" : ""}`;
      btn.dataset.theme = opt.id;
      btn.setAttribute("aria-pressed", String(isActive));
      btn.textContent = `${tTheme(opt.id, opt.label)} (${count})`;

      btn.addEventListener("click", () => {
        state.activeCourseId = null;
        if (opt.id === "전체") {
          state.activeThemes.clear();
        } else if (state.activeThemes.has(opt.id)) {
          state.activeThemes.delete(opt.id);
        } else {
          state.activeThemes.add(opt.id);
        }
        renderAll();
      });

      dom.themeChips.appendChild(btn);
    }
  }

  function resetAllFilters() {
    state.activeCourseId = null;
    state.activeZone = "전체";
    state.activeThemes.clear();
    state.activeDong = "전체";
    state.searchQuery = "";
    dom.searchInput.value = "";
    dom.btnClearSearch.hidden = true;
    renderAll();
    showToast(t("toastResetFilters"));
  }

  function renderDongChips() {
    if (!dom.dongChips) return;
    dom.dongChips.innerHTML = "";
    const dongs = getAvailableDongsForZone(state.activeZone);

    for (const { dong, count } of dongs) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `dong-chip${state.activeDong === dong ? " is-active" : ""}`;
      btn.setAttribute("aria-pressed", String(state.activeDong === dong));
      btn.textContent = dong === "전체" ? `${t("allDongs")} (${count})` : `${tDong(dong)} (${count})`;

      btn.addEventListener("click", () => {
        state.activeCourseId = null;
        state.activeDong = dong;
        renderAll();
      });
      dom.dongChips.appendChild(btn);
    }
  }

  function renderSchedule() {
    const schedule = buildScheduleEntries();
    dom.scheduleList.innerHTML = "";

    if (schedule.entries.length === 0) {
      dom.scheduleSummary.hidden = true;
      const hint = document.createElement("p");
      hint.className = "empty-hint";
      hint.textContent = t("scheduleEmpty");
      dom.scheduleList.appendChild(hint);
      return;
    }

    dom.scheduleSummary.hidden = false;
    const visitDateObj = parseLocalDate(state.visitDate);
    const weekdayStr = WEEKDAY_KO[visitDateObj.getDay()];
    dom.scheduleSummary.textContent = `${state.visitDate}(${weekdayStr}) · ${t("scheduleSummaryLine", {
      n: schedule.entries.length,
      start: state.startTime,
      end: schedule.endTime,
      dur: formatDuration(schedule.totalMinutes),
      km: schedule.totalKm,
    })}`;

    for (const item of schedule.entries) {
      const row = document.createElement("div");
      row.className = "schedule-item";

      const orderBadge = document.createElement("span");
      orderBadge.className = "schedule-order";
      orderBadge.textContent = String(item.order);

      const body = document.createElement("div");
      body.className = "schedule-body";

      const top = document.createElement("div");
      top.className = "schedule-top";

      const titleGroup = document.createElement("div");
      titleGroup.className = "schedule-title-group";

      const title = document.createElement("span");
      title.className = "schedule-title";
      title.textContent = tPlaceTitle(item.place);

      const statusBadge = document.createElement("span");
      statusBadge.className = `schedule-badge ${item.status.cls}`;
      statusBadge.textContent = item.status.label;

      titleGroup.append(title, statusBadge);

      const time = document.createElement("span");
      time.className = "schedule-time";
      time.textContent = `${item.arriveTime} – ${item.departTime}`;

      top.append(titleGroup, time);

      const metaRow = document.createElement("div");
      metaRow.className = "schedule-meta-row";

      const meta = document.createElement("div");
      meta.className = "schedule-meta";
      const moveText =
        item.order === 1
          ? t("scheduleStartPoint")
          : t("scheduleWalkFromPrev", {
              min: item.legWalkMinutes,
              km: (item.legMeters / 1000).toFixed(1),
            });
      meta.textContent = `${t("scheduleStay", { min: item.stayMinutes })} · ${moveText} · ${tDong(item.place.dong)}`;
      metaRow.appendChild(meta);

      if (schedule.entries.length >= 2) {
        const isPinned = state.pinnedStartId === item.place.stopId;
        const pinBtn = document.createElement("button");
        pinBtn.type = "button";
        pinBtn.className = isPinned ? "schedule-pin-btn is-pinned" : "schedule-pin-btn";
        pinBtn.textContent = isPinned ? t("pinnedStart") : t("pinAsStart");
        pinBtn.setAttribute("aria-pressed", String(isPinned));
        pinBtn.addEventListener("click", () => {
          if (state.pinnedStartId === item.place.stopId) {
            state.pinnedStartId = null;
            state.selectedIds = optimizeRouteIds(state.selectedIds, null);
            writeSelectedIdsToHash();
            renderAll();
            showToast(t("toastStartUnpinned"));
          } else {
            state.pinnedStartId = item.place.stopId;
            state.selectedIds = optimizeRouteIds(state.selectedIds, state.pinnedStartId);
            writeSelectedIdsToHash();
            renderAll();
            showToast(t("toastStartPinned", { title: tPlaceTitle(item.place) }));
          }
        });
        metaRow.appendChild(pinBtn);
      }

      body.append(top, metaRow);
      row.append(orderBadge, body);
      dom.scheduleList.appendChild(row);
    }
  }

  function formatNearbyDistance(meters) {
    if (meters < 1000) {
      return t("nearbyDistM", { m: Math.max(10, Math.round(meters / 10) * 10) });
    }
    return t("nearbyDistKm", { km: (meters / 1000).toFixed(1) });
  }

  function getNearbyPlaces(anchorPlace, limit = 6) {
    if (!anchorPlace || !hasValidCoords(anchorPlace)) return [];
    return state.places
      .filter((p) => p.stopId !== anchorPlace.stopId && hasValidCoords(p))
      .map((p) => ({ place: p, meters: haversineMeters(anchorPlace, p) }))
      .sort((a, b) => a.meters - b.meters)
      .slice(0, limit);
  }

  function renderNearbySection(filteredPlaces) {
    if (!dom.nearbySection || !dom.nearbyList || !dom.nearbyHeading) return;
    let anchor = null;
    if (state.nearbyAnchorId) {
      anchor = state.places.find((p) => p.stopId === state.nearbyAnchorId) || null;
    } else {
      const q = state.searchQuery.trim();
      if (
        q.length > 0 &&
        state.nearbyDismissedQuery !== q &&
        Array.isArray(filteredPlaces) &&
        filteredPlaces.length > 0
      ) {
        const qLower = q.toLowerCase();
        const validFiltered = filteredPlaces.filter((p) => hasValidCoords(p));
        anchor =
          validFiltered.find((p) => (p.title || "").toLowerCase() === qLower) ||
          validFiltered.find((p) => (p.title || "").toLowerCase().includes(qLower)) ||
          validFiltered[0] ||
          null;
      }
    }

    if (!anchor || !hasValidCoords(anchor)) {
      dom.nearbySection.hidden = true;
      dom.nearbyList.innerHTML = "";
      return;
    }

    const nearbyItems = getNearbyPlaces(anchor, 6);
    if (nearbyItems.length === 0) {
      dom.nearbySection.hidden = true;
      dom.nearbyList.innerHTML = "";
      return;
    }

    dom.nearbyHeading.textContent = t("nearbyHeading", { title: tPlaceTitle(anchor) });
    dom.nearbyList.innerHTML = "";

    const selectedOrderMap = new Map(
      state.selectedIds.map((id, idx) => [id, idx + 1])
    );

    for (const { place, meters } of nearbyItems) {
      const order = selectedOrderMap.get(place.stopId);
      const isSelected = typeof order === "number";

      const item = document.createElement("div");
      item.className = `nearby-item${isSelected ? " is-selected" : ""}`;

      const top = document.createElement("div");
      top.className = "nearby-item-top";

      const title = document.createElement("span");
      title.className = "nearby-item-title";
      title.textContent = tPlaceTitle(place);

      const distBadge = document.createElement("span");
      distBadge.className = "nearby-dist-badge";
      distBadge.textContent = formatNearbyDistance(meters);

      top.append(title, distBadge);

      const meta = document.createElement("div");
      meta.className = "nearby-item-meta";
      meta.textContent = `${tZone(place.zone || "")} · ${tDong(place.dong || "")}`;

      const actions = document.createElement("div");
      actions.className = "nearby-item-actions";

      const pickLabel = document.createElement("label");
      pickLabel.className = "visited-toggle";

      const pickInput = document.createElement("input");
      pickInput.type = "checkbox";
      pickInput.checked = isSelected;
      pickInput.setAttribute("aria-label", `${place.title} 내 동선에 담기`);
      pickInput.addEventListener("change", () => {
        toggleSelectPlace(place.stopId);
      });

      const pickText = document.createElement("span");
      pickText.textContent = isSelected
        ? t("inRoute", { n: order })
        : t("addToRoute");
      pickLabel.append(pickInput, pickText);

      const detailBtn = document.createElement("button");
      detailBtn.type = "button";
      detailBtn.className = "link-btn";
      detailBtn.textContent = t("viewDetail");
      detailBtn.addEventListener("click", () => openDetailModal(place));

      actions.append(pickLabel, detailBtn);
      item.append(top, meta, actions);
      dom.nearbyList.appendChild(item);
    }

    dom.nearbySection.hidden = false;
  }

  function renderPlacesList() {
    const filtered = getFilteredPlaces();
    renderNearbySection(filtered);
    if (dom.mobileTabCount) {
      dom.mobileTabCount.textContent = `(${filtered.length})`;
    }
    if (state.activeCourseId) {
      const course = state.courses.find((c) => c.courseId === state.activeCourseId);
      const courseText = course ? tCourse(course) : null;
      dom.filterCount.textContent = courseText
        ? `${courseText.code} · ${t("showingCount", { n: filtered.length })}`
        : t("showingCount", { n: filtered.length });
    } else {
      dom.filterCount.textContent = t("showingCount", { n: filtered.length });
    }
    dom.placesList.innerHTML = "";

    if (filtered.length === 0) {
      const emptyBox = document.createElement("div");
      emptyBox.className = "empty-state";

      const msg = document.createElement("p");
      msg.textContent = t("emptyStateMsg");

      const resetBtn = document.createElement("button");
      resetBtn.type = "button";
      resetBtn.className = "btn-outline btn-sm";
      resetBtn.id = "btn-reset-filters-empty";
      resetBtn.textContent = t("resetFilters");
      resetBtn.addEventListener("click", resetAllFilters);

      emptyBox.append(msg, resetBtn);
      dom.placesList.appendChild(emptyBox);
      return;
    }

    const selectedOrderMap = new Map(
      state.selectedIds.map((id, idx) => [id, idx + 1])
    );

    for (const place of filtered) {
      const order = selectedOrderMap.get(place.stopId);
      const isSelected = typeof order === "number";

      const card = document.createElement("article");
      card.className = `place-card${isSelected ? " is-selected" : ""}`;
      card.dataset.stopId = place.stopId;

      card.addEventListener("click", (event) => {
        if (event.target.closest("input, label, a, button")) return;
        focusPlaceOnMap(place);
      });

      // 상단: 순서 번호 배지 + 제목
      const top = document.createElement("div");
      top.className = "place-card-top";

      const titleWrap = document.createElement("div");
      titleWrap.className = "place-title-wrap";

      const titleRow = document.createElement("div");
      titleRow.className = "place-title-row";

      if (isSelected) {
        const orderEl = document.createElement("span");
        orderEl.className = "place-order-badge";
        orderEl.textContent = String(order);
        titleRow.appendChild(orderEl);
      }

      const titleEl = document.createElement("h3");
      titleEl.className = "place-title";
      titleEl.textContent = tPlaceTitle(place);
      titleRow.appendChild(titleEl);

      titleWrap.appendChild(titleRow);
      top.appendChild(titleWrap);

      // 태그 줄: 공공 DB 출처 뱃지, 권역, 법정동, 분류
      const tags = document.createElement("div");
      tags.className = "place-tags";

      const sourceBadge = document.createElement("span");
      sourceBadge.className = "badge badge--source";
      sourceBadge.textContent = tSource(place.source || "공공데이터");

      const zoneBadge = document.createElement("span");
      zoneBadge.className = "badge badge--zone";
      zoneBadge.textContent = tZone(place.zone || "서초 기타");

      const dongBadge = document.createElement("span");
      dongBadge.className = "badge badge--dong";
      dongBadge.textContent = tDong(place.dong || "기타");

      const catBadge = document.createElement("span");
      catBadge.className = "badge badge--category";
      catBadge.textContent = tCategory(place.category || "기타");

      tags.append(sourceBadge, zoneBadge, dongBadge, catBadge);

      // 공식 휴무일 필드가 확인된 장소에 한해 선택 요일 휴무 주의 배지 표시 (추정 금지)
      if (String(place.officialClosed || "").trim()) {
        const openStatus = evaluatePlaceOpenStatus(place, state.visitDate);
        if (openStatus.code === "closed") {
          const dayKo = WEEKDAY_KO[parseLocalDate(state.visitDate).getDay()];
          const closedBadge = document.createElement("span");
          closedBadge.className = "badge badge--closed-warn";
          closedBadge.textContent = t("cardClosedWarn", { day: dayKo });
          tags.appendChild(closedBadge);
        }
      }

      // 공공누리 사진 또는 한지 톤 플레이스홀더
      const mediaEl = createPlaceMediaElement(place, "card");

      // 요약 & 주소
      const summary = document.createElement("p");
      summary.className = "place-summary";
      summary.textContent = tPlaceSummary(place) || "상세 해설 준비 중입니다.";

      const address = document.createElement("p");
      address.className = "place-address";
      address.textContent = place.address || "주소 정보 없음";

      // 하단 액션: 가고 싶은 곳 선택 상태 + 상세 해설 + 지도 핀 + 카카오맵 길찾기
      const footer = document.createElement("div");
      footer.className = "place-card-footer";

      const pickLabel = document.createElement("label");
      pickLabel.className = "visited-toggle";

      const pickInput = document.createElement("input");
      pickInput.type = "checkbox";
      pickInput.checked = isSelected;
      pickInput.setAttribute("aria-label", `${place.title} 내 동선에 담기`);
      pickInput.addEventListener("change", () => {
        toggleSelectPlace(place.stopId);
      });

      const pickText = document.createElement("span");
      pickText.textContent = isSelected
        ? t("inRoute", { n: order })
        : t("addToRoute");
      pickLabel.append(pickInput, pickText);

      const actions = document.createElement("div");
      actions.className = "place-actions";

      const detailBtn = document.createElement("button");
      detailBtn.type = "button";
      detailBtn.className = "link-btn";
      detailBtn.textContent = t("viewDetail");
      detailBtn.addEventListener("click", () => openDetailModal(place));
      actions.appendChild(detailBtn);

      if (hasValidCoords(place)) {
        const nearbyBtn = document.createElement("button");
        nearbyBtn.type = "button";
        nearbyBtn.className = "link-btn";
        nearbyBtn.textContent = t("nearbyBtn");
        nearbyBtn.addEventListener("click", () => {
          state.nearbyAnchorId = place.stopId;
          state.nearbyDismissedQuery = null;
          renderNearbySection(getFilteredPlaces());
          if (dom.nearbySection && !dom.nearbySection.hidden) {
            dom.nearbySection.scrollIntoView({ behavior: "smooth", block: "nearest" });
          }
        });
        actions.appendChild(nearbyBtn);

        const focusBtn = document.createElement("button");
        focusBtn.type = "button";
        focusBtn.className = "link-btn";
        focusBtn.textContent = t("viewPin");
        focusBtn.addEventListener("click", () => focusPlaceOnMap(place));
        actions.appendChild(focusBtn);

        const kakaoLink = document.createElement("a");
        kakaoLink.className = "link-btn";
        kakaoLink.href = `https://map.kakao.com/link/to/${encodeURIComponent(
          place.title
        )},${place.lat},${place.lng}`;
        kakaoLink.target = "_blank";
        kakaoLink.rel = "noopener noreferrer";
        kakaoLink.textContent = t("kakaoMap");
        actions.appendChild(kakaoLink);
      }

      footer.append(pickLabel, actions);
      card.append(top, tags, mediaEl, summary, address, footer);
      dom.placesList.appendChild(card);
    }
  }

  function renderAll() {
    renderMetrics();
    renderCoursePresets();
    renderZoneTabs();
    renderThemeChips();
    renderDongChips();
    renderSchedule();
    renderPlacesList();
    renderMap();
    fitMapToCurrentTargets();
  }

  /* ===== 상태 변경 액션 ===== */
  function toggleSelectPlace(stopId) {
    const idx = state.selectedIds.indexOf(stopId);
    let wasAdded = false;
    if (idx >= 0) {
      state.selectedIds.splice(idx, 1);
      if (state.pinnedStartId === stopId) {
        state.pinnedStartId = null;
      }
    } else {
      state.selectedIds.push(stopId);
      wasAdded = true;
    }
    if (state.selectedIds.length < 2) {
      state.pinnedStartId = null;
    }
    state.selectedIds = optimizeRouteIds(state.selectedIds, state.pinnedStartId);
    writeSelectedIdsToHash();
    renderAll();

    const place = state.placeById.get(stopId);
    if (place) {
      if (wasAdded) {
        const pos = state.selectedIds.indexOf(stopId) + 1;
        showToast(t("toastAddedOptimal", { title: tPlaceTitle(place), n: pos }));
      } else {
        showToast(t("toastRemovedFromRoute", { title: tPlaceTitle(place) }));
      }
    }
  }

  function toggleVisitedPlace(stopId) {
    if (state.visitedIds.has(stopId)) {
      state.visitedIds.delete(stopId);
    } else {
      state.visitedIds.add(stopId);
    }
    saveVisitedIds();
    renderMetrics();
    renderPlacesList();
  }

  /* ===== 이벤트 바인딩 ===== */
  function bindEvents() {
    dom.langButtons.forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextLang = btn.dataset.lang;
        if (nextLang) setLanguage(nextLang);
      });
    });

    if (dom.btnMobileTabList) {
      dom.btnMobileTabList.addEventListener("click", () => setMobileView("list"));
    }
    if (dom.btnMobileTabMap) {
      dom.btnMobileTabMap.addEventListener("click", () => setMobileView("map"));
    }
    if (dom.btnTogglePlanner && dom.plannerBody) {
      dom.btnTogglePlanner.addEventListener("click", () => {
        const expanded = dom.btnTogglePlanner.getAttribute("aria-expanded") === "true";
        dom.btnTogglePlanner.setAttribute("aria-expanded", String(!expanded));
        dom.plannerBody.hidden = expanded;
        updatePlannerToggleLabel();
      });
    }
    if (dom.btnToggleExploreFilters && dom.exploreFiltersBody) {
      dom.btnToggleExploreFilters.addEventListener("click", () => {
        const expanded =
          dom.btnToggleExploreFilters.getAttribute("aria-expanded") === "true";
        dom.btnToggleExploreFilters.setAttribute("aria-expanded", String(!expanded));
        dom.exploreFiltersBody.hidden = expanded;
      });
    }
    if (dom.btnToggleTrails && dom.trailsBody) {
      dom.btnToggleTrails.addEventListener("click", () => {
        const expanded =
          dom.btnToggleTrails.getAttribute("aria-expanded") === "true";
        dom.btnToggleTrails.setAttribute("aria-expanded", String(!expanded));
        dom.trailsBody.hidden = expanded;
      });
    }
    if (dom.btnToggleSubarea && dom.subareaDrawerBody) {
      dom.btnToggleSubarea.addEventListener("click", () => {
        const expanded =
          dom.btnToggleSubarea.getAttribute("aria-expanded") === "true";
        dom.btnToggleSubarea.setAttribute("aria-expanded", String(!expanded));
        dom.subareaDrawerBody.hidden = expanded;
      });
    }
    if (dom.btnToggleAdvancedFilters && dom.advancedFiltersBody) {
      dom.btnToggleAdvancedFilters.addEventListener("click", () => {
        const expanded =
          dom.btnToggleAdvancedFilters.getAttribute("aria-expanded") === "true";
        dom.btnToggleAdvancedFilters.setAttribute("aria-expanded", String(!expanded));
        dom.advancedFiltersBody.hidden = expanded;
      });
    }
    if (dom.btnResetFiltersInline) {
      dom.btnResetFiltersInline.addEventListener("click", resetAllFilters);
    }

    if (dom.btnCloseNearby) {
      dom.btnCloseNearby.addEventListener("click", () => {
        state.nearbyAnchorId = null;
        state.nearbyDismissedQuery = state.searchQuery.trim() || null;
        if (dom.nearbySection) dom.nearbySection.hidden = true;
      });
    }

    dom.searchInput.addEventListener("input", () => {
      state.activeCourseId = null;
      state.nearbyAnchorId = null;
      state.nearbyDismissedQuery = null;
      state.searchQuery = dom.searchInput.value;
      dom.btnClearSearch.hidden = state.searchQuery.length === 0;
      renderMetrics();
      renderCoursePresets();
      renderPlacesList();
      renderMap();
      fitMapToCurrentTargets();
    });

    dom.btnClearSearch.addEventListener("click", () => {
      state.searchQuery = "";
      state.nearbyAnchorId = null;
      state.nearbyDismissedQuery = null;
      dom.searchInput.value = "";
      dom.btnClearSearch.hidden = true;
      renderMetrics();
      renderPlacesList();
      renderMap();
      fitMapToCurrentTargets();
      dom.searchInput.focus();
    });

    const syncVisitDate = (nextDate) => {
      state.visitDate = nextDate || getTodayDateString();
      if (dom.visitDateInput) dom.visitDateInput.value = state.visitDate;
      if (dom.exploreVisitDateInput) dom.exploreVisitDateInput.value = state.visitDate;
      if (state.selectedIds.length > 0) writeSelectedIdsToHash();
      renderSchedule();
      renderMetrics();
      renderPlacesList();
    };

    if (dom.visitDateInput) {
      dom.visitDateInput.value = state.visitDate;
      dom.visitDateInput.addEventListener("change", () => {
        syncVisitDate(dom.visitDateInput.value);
      });
    }

    if (dom.exploreVisitDateInput) {
      dom.exploreVisitDateInput.value = state.visitDate;
      dom.exploreVisitDateInput.addEventListener("change", () => {
        syncVisitDate(dom.exploreVisitDateInput.value);
      });
    }

    if (dom.btnReverseRoute) {
      dom.btnReverseRoute.addEventListener("click", () => {
        if (state.selectedIds.length < 2) return;
        state.pinnedStartId = null;
        state.selectedIds.reverse();
        writeSelectedIdsToHash();
        renderAll();
        showToast(t("toastRouteReversed"));
      });
    }

    if (dom.btnFloatingMap) {
      dom.btnFloatingMap.addEventListener("click", () => {
        if (window.innerWidth < 1024) {
          setMobileView("map");
        } else {
          const mapEl = document.getElementById("map");
          if (mapEl) mapEl.scrollIntoView({ behavior: "smooth", block: "center" });
        }
        fitMapToCurrentTargets();
      });
    }

    dom.startTimeInput.addEventListener("change", () => {
      state.startTime = dom.startTimeInput.value || "10:00";
      if (state.selectedIds.length > 0) writeSelectedIdsToHash();
      renderSchedule();
      renderMetrics();
    });

    dom.btnFitMap.addEventListener("click", () => {
      fitMapToCurrentTargets();
    });

    dom.btnResetSelection.addEventListener("click", () => {
      if (state.selectedIds.length === 0 && !state.activeCourseId) {
        showToast(t("toastNothingToReset"));
        return;
      }
      state.activeCourseId = null;
      state.pinnedStartId = null;
      state.selectedIds = [];
      writeSelectedIdsToHash();
      renderAll();
      showToast(t("toastResetSelection"));
    });

    dom.btnCopyLink.addEventListener("click", async () => {
      if (state.selectedIds.length === 0) {
        showToast(t("toastSelectFirst"));
        return;
      }
      writeSelectedIdsToHash();
      try {
        await copyText(window.location.href);
        showToast(t("toastLinkCopied", { n: state.selectedIds.length }));
      } catch {
        showToast(t("toastCopyFailed"));
      }
    });

    window.addEventListener("hashchange", () => {
      applyStateFromHash();
      renderAll();
    });

    window.addEventListener("popstate", () => {
      if (dom.detailModal && !dom.detailModal.hidden) {
        closeDetailModal({ fromPopstate: true });
        writeSelectedIdsToHash();
      }
    });

    if (dom.btnBackDetail) {
      dom.btnBackDetail.addEventListener("click", () => closeDetailModal());
    }
    dom.btnCloseDetail.addEventListener("click", () => closeDetailModal());
    dom.detailBackdrop.addEventListener("click", () => closeDetailModal());
    dom.btnDetailToggleSelect.addEventListener("click", () => {
      if (!state.activeDetailStopId) return;
      toggleSelectPlace(state.activeDetailStopId);
      const place = state.placeById.get(state.activeDetailStopId);
      updateDetailFooterState(place);
    });

    window.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        closeDetailModal();
      }
    });
  }

  /* ===== 초기화 ===== */
  async function loadPlacesData() {
    try {
      const [placesRes, storiesRes, coursesRes, i18nRes] = await Promise.allSettled([
        fetch(DATA_URL, { cache: "no-store" }),
        fetch(STORIES_URL, { cache: "no-store" }),
        fetch(COURSES_URL, { cache: "no-store" }),
        fetch(I18N_URL, { cache: "no-store" }),
      ]);

      if (placesRes.status !== "fulfilled" || !placesRes.value.ok) {
        const statusText =
          placesRes.status === "fulfilled"
            ? `HTTP ${placesRes.value.status}`
            : placesRes.reason?.message || "네트워크 오류";
        throw new Error(statusText);
      }

      const payload = await placesRes.value.json();
      if (!payload || !Array.isArray(payload.places)) {
        throw new Error("places 배열을 찾을 수 없습니다.");
      }

      if (storiesRes.status === "fulfilled" && storiesRes.value.ok) {
        const storiesPayload = await storiesRes.value.json();
        if (storiesPayload && Array.isArray(storiesPayload.stories)) {
          buildStoryIndexes(storiesPayload.stories);
        }
      }

      if (coursesRes.status === "fulfilled" && coursesRes.value.ok) {
        const coursesPayload = await coursesRes.value.json();
        if (coursesPayload && Array.isArray(coursesPayload.courses)) {
          state.courses = coursesPayload.courses;
        }
      }

      if (i18nRes.status === "fulfilled" && i18nRes.value.ok) {
        state.i18n = await i18nRes.value.json();
      }

      buildPlaceIndexes(payload.places);
      state.meta = payload;

      hideBanner();
      applyStaticI18n();

      const totalCount = state.places.length;
      const photoCount = state.places.filter((p) => Boolean(normalizeImageUrl(p.imageUrl))).length;
      const updated = payload.generatedAt || "";
      dom.dataMeta.textContent = `데이터 기준: 공공데이터 정제본 · 총 ${totalCount}곳 (실사진 ${photoCount}곳) · 갱신 ${updated}`;

      renderCoursePresets();
      applyStateFromHash();
      renderAll();
    } catch (error) {
      showBanner(
        `장소 데이터(${DATA_URL})를 불러오지 못했습니다 (${error.message}). ` +
          "파일을 직접 더블클릭하지 말고 프로젝트 폴더에서 `python -m http.server 8000` 실행 후 " +
          "http://localhost:8000 으로 접속해 주세요."
      );
      dom.dataMeta.textContent = "데이터 로드 실패";
    }
  }

  async function bootstrap() {
    loadSavedLang();
    loadVisitedIds();
    initMap();
    bindEvents();
    await loadPlacesData();
  }

  bootstrap();
})();
