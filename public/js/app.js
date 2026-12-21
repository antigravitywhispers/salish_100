/**
 * Salish 100 Voyage Playback orchestrator.
 * Connects catalog/day lazy loader, timeline engine, shared-canvas map renderer, and UI controls.
 */

import { createDataLoader } from "./data-loader.js";
import { createMapRenderer } from "./map-renderer.js";
import {
  SPEED_SLIDER_MAX,
  buildAllDaysChapters,
  computeDayTimelineBounds,
  computeDefaultPlaybackSpeed,
  computeLegProgress,
  findChapterAtTime,
  findTrackState,
  formatDuration,
  formatPacificClock,
  formatSignedDuration,
  formatSpeedLabel,
  sliderValueToSpeed,
  speedToSliderValue,
  timelineToTrackEpoch,
} from "./timeline-engine.js";
import {
  bindMobileViewportLock,
  createTimelineScrubber,
  populateDaySelect,
  renderRiderCards,
  renderVoyageHud,
} from "./ui-controls.js";
import { buildShareUrl, parseUrlState } from "./url-state.js";

const MAX_FRAME_DELTA_SECONDS = 0.1;
const THEME_STORAGE_KEY = "salish-playback-theme";

const dom = {
  metaThemeColor: document.querySelector("#meta-theme-color"),
  tripSubtitle: document.querySelector("#trip-subtitle"),
  daySelect: document.querySelector("#day-select"),
  btnFollow: document.querySelector("#btn-follow"),
  btnFit: document.querySelector("#btn-fit"),
  btnShare: document.querySelector("#btn-share"),
  btnTheme: document.querySelector("#btn-theme"),
  legBanner: document.querySelector("#leg-banner"),
  legBannerDay: document.querySelector("#leg-banner-day"),
  legBannerRoute: document.querySelector("#leg-banner-route"),
  voyageHud: document.querySelector("#voyage-hud"),
  hudToggle: document.querySelector("#hud-toggle"),
  hudBody: document.querySelector("#hud-body"),
  hudList: document.querySelector("#hud-list"),
  hudEmpty: document.querySelector("#hud-empty"),
  statusToast: document.querySelector("#status-toast"),
  btnPlay: document.querySelector("#btn-play"),
  btnReset: document.querySelector("#btn-reset"),
  btnSpeed: document.querySelector("#btn-speed"),
  speedPopover: document.querySelector("#speed-popover"),
  transportSpeedSlider: document.querySelector("#transport-speed-slider"),
  transportSpeedReadout: document.querySelector("#transport-speed-readout"),
  clockMain: document.querySelector("#clock-main"),
  clockSub: document.querySelector("#clock-sub"),
  scrubberTrack: document.querySelector("#scrubber-track"),
  scrubberFill: document.querySelector("#scrubber-fill"),
  scrubberThumb: document.querySelector("#scrubber-thumb"),
  scrubberChapters: document.querySelector("#scrubber-chapters"),
  sidePanel: document.querySelector("#side-panel"),
  btnDrawerToggle: document.querySelector("#btn-drawer-toggle"),
  drawerChevron: document.querySelector("#drawer-chevron"),
  riderCount: document.querySelector("#rider-count"),
  riderList: document.querySelector("#rider-list"),
  estimatedFootnote: document.querySelector("#estimated-footnote"),
  timeModeRow: document.querySelector("#time-mode-row"),
  timeModeSelect: document.querySelector("#time-mode-select"),
  basemapSelect: document.querySelector("#basemap-select"),
  optFullRoute: document.querySelector("#opt-full-route"),
  optPinNames: document.querySelector("#opt-pin-names"),
  speedSlider: document.querySelector("#speed-slider"),
  speedReadout: document.querySelector("#speed-readout"),
};

const loader = createDataLoader({ baseUrl: "./data/" });

const state = {
  catalog: null,
  stopsById: new Map(),
  ridersById: new Map(),
  chapters: [],
  overview: null,
  activeDay: "all",
  mode: "absolute",
  visibleRiders: new Set(),
  basemap: "satellite-labels",
  follow: true,
  speed: 360,
  playing: false,
  wasPlayingBeforeScrub: false,
  rangeStart: 0,
  rangeEnd: 1,
  currentTime: 0,
  currentAllDaysChapterId: null,
  activeDayBundle: null,
  prefetchAbort: null,
  frameId: 0,
  lastFrameAt: null,
  lastHudUpdateAt: 0,
};

let renderer = null;
let scrubber = null;
let statusTimer = 0;

function setStatus(message, { autoClearMs = 0 } = {}) {
  if (statusTimer) {
    clearTimeout(statusTimer);
    statusTimer = 0;
  }
  dom.statusToast.textContent = message || "";
  if (message && autoClearMs > 0) {
    statusTimer = setTimeout(() => {
      statusTimer = 0;
      dom.statusToast.textContent = "";
    }, autoClearMs);
  }
}

function applyTheme(theme) {
  const next = theme === "light" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  dom.btnTheme.textContent = next === "dark" ? "☀" : "☾";
  dom.btnTheme.title = next === "dark" ? "Switch to Daylight theme" : "Switch to Dusk theme";
  dom.metaThemeColor?.setAttribute("content", next === "dark" ? "#0c151b" : "#ffffff");
  try {
    localStorage.setItem(THEME_STORAGE_KEY, next);
  } catch {
    // Ignore storage quota / private mode restrictions
  }
}

async function shareCurrentMoment() {
  if (!state.catalog) return;
  const offset = Math.round(state.currentTime - state.rangeStart);
  const url = buildShareUrl(
    window.location.href,
    { ...state, day: state.activeDay, timeOffset: offset },
    state.catalog,
    { includeTime: true },
  );
  const label = dom.clockMain.textContent || "Salish 100";

  if (typeof navigator.share === "function") {
    try {
      await navigator.share({
        title: "Salish 100 Voyage Playback",
        text: `Check out our Salish 100 windsurf tracks (${label})`,
        url,
      });
      return;
    } catch {
      // User dismissed or share unavailable; fall through to clipboard
    }
  }

  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(url);
      setStatus(`Link copied (${label})`, { autoClearMs: 2600 });
      return;
    } catch {
      // Fall through
    }
  }

  window.history.replaceState(window.history.state, "", url);
  setStatus(`URL updated for sharing (${label})`, { autoClearMs: 2600 });
}

function syncUrl(pushHistory = false) {
  if (!state.catalog) return;
  const href = buildShareUrl(
    window.location.href,
    { ...state, day: state.activeDay },
    state.catalog,
    { includeTime: false },
  );
  if (href === window.location.href) return;
  if (pushHistory) window.history.pushState({ day: state.activeDay }, "", href);
  else window.history.replaceState(window.history.state, "", href);
}

function getCurrentDayBounds() {
  if (!state.catalog) return null;
  if (state.activeDay === "all") return state.catalog.bounds;
  const meta = state.catalog.days.find((d) => d.id === state.activeDay);
  return meta?.bounds ?? state.catalog.bounds;
}

function setFollow(enabled, { syncCamera = false } = {}) {
  state.follow = Boolean(enabled);
  dom.btnFollow.setAttribute("aria-pressed", String(state.follow));
  dom.btnFollow.title = state.follow
    ? "Following active sailors (drag map to stop)"
    : "Follow active sailors on map";
  if (syncCamera && state.follow) {
    renderFrame(performance.now(), { forceHud: false, forceFollow: true });
  }
}

function setSpeed(newSpeed, { sliderPos = null } = {}) {
  state.speed = Math.max(1, Number(newSpeed) || 1);
  const compactLabel = formatSpeedLabel(state.speed);
  const verboseLabel = formatSpeedLabel(state.speed, { verbose: true });
  const pos = sliderPos !== null ? String(Math.round(sliderPos)) : String(speedToSliderValue(state.speed));

  dom.btnSpeed.textContent = compactLabel;
  dom.speedReadout.textContent = verboseLabel;
  dom.transportSpeedReadout.textContent = verboseLabel;
  dom.speedSlider.value = pos;
  dom.speedSlider.setAttribute("aria-valuetext", verboseLabel);
  dom.transportSpeedSlider.value = pos;
  dom.transportSpeedSlider.setAttribute("aria-valuetext", verboseLabel);
}

function setSpeedPopoverOpen(open) {
  dom.speedPopover.hidden = !open;
  dom.btnSpeed.setAttribute("aria-expanded", String(open));
}

function pause() {
  state.playing = false;
  if (state.frameId) cancelAnimationFrame(state.frameId);
  state.frameId = 0;
  state.lastFrameAt = null;
  dom.btnPlay.textContent = "Play";
}

function play() {
  if (state.playing) return;
  const span = Math.max(1, state.rangeEnd - state.rangeStart);
  const nearEnd = state.currentTime >= state.rangeEnd - Math.max(1, span * 0.005);
  if (nearEnd) {
    state.currentTime = state.rangeStart;
    renderFrame(performance.now(), { forceHud: true, forceFollow: state.follow });
  }
  state.playing = true;
  state.lastFrameAt = null;
  dom.btnPlay.textContent = "Pause";
  state.frameId = requestAnimationFrame(onAnimationFrame);
}

function togglePlay() {
  if (state.playing) pause();
  else play();
}

function onAnimationFrame(now) {
  if (!state.playing) return;
  const rawDt = state.lastFrameAt === null ? 0 : (now - state.lastFrameAt) / 1000;
  state.lastFrameAt = now;
  const dt = Math.min(MAX_FRAME_DELTA_SECONDS, Math.max(0, rawDt));

  state.currentTime = Math.min(state.rangeEnd, state.currentTime + dt * state.speed);
  renderFrame(now, { dtSeconds: dt });

  if (state.currentTime >= state.rangeEnd) {
    pause();
    return;
  }
  state.frameId = requestAnimationFrame(onAnimationFrame);
}

function getRiderSummaryForDay(dayId, riderId) {
  const dayMeta = state.catalog?.days.find((d) => d.id === dayId);
  return dayMeta?.riders.find((r) => r.riderId === riderId) ?? null;
}

function updateAllDaysBackgroundRoutes(activeChapterIndex) {
  if (!state.overview) return;
  for (let i = 0; i < state.chapters.length; i += 1) {
    const ch = state.chapters[i];
    const isPast = i < activeChapterIndex;
    const isCurrent = i === activeChapterIndex;
    const detail = loader.getCachedDay(ch.id);
    const ovDay = state.overview.daysById.get(ch.id);
    const sourceMap = detail?.tracksByRider ?? ovDay?.tracksByRider;
    if (!sourceMap) continue;

    for (const rider of state.catalog.riders) {
      const decoded = sourceMap.get(rider.id);
      if (!decoded) continue;
      // Current day is drawn by activeTracks, not pastDaysGroup
      renderer.setDayBackgroundRoute(ch.id, rider, decoded.coords, {
        completed: isPast,
        visible: !isCurrent && state.visibleRiders.has(rider.id),
      });
    }
  }
}

function renderFrame(
  now = performance.now(),
  { forceHud = false, forceFollow = false, dtSeconds = 0.016 } = {},
) {
  if (!renderer || !state.catalog) return;

  const span = Math.max(1, state.rangeEnd - state.rangeStart);
  const fraction = Math.max(0, Math.min(1, (state.currentTime - state.rangeStart) / span));
  const hudEntries = [];
  const activePositions = [];
  const leadPositions = [];
  const fallbackPositions = [];
  const lookaheadSec = state.playing ? Math.min(900, state.speed * 0.35) : 0;

  if (state.activeDay === "all") {
    const loc = findChapterAtTime(state.chapters, state.currentTime);
    if (!loc) return;
    const { chapter, index: chapterIndex, epochSeconds } = loc;

    // Trigger priority fetch if user scrubbed into a day that isn't detailed yet
    const cachedDay = loader.getCachedDay(chapter.id);
    if (!cachedDay) {
      loader.loadDay(state.catalog, chapter.id).then(() => {
        if (state.activeDay === "all") renderFrame(performance.now(), { forceHud: true });
      }).catch(() => {});
    }

    let chapterChanged = false;
    if (state.currentAllDaysChapterId !== chapter.id) {
      chapterChanged = state.currentAllDaysChapterId !== null;
      state.currentAllDaysChapterId = chapter.id;
      renderer.clearActiveDayTracks();
      updateAllDaysBackgroundRoutes(chapterIndex);
      // Prewarm z=12 tiles for this day + upcoming day so panning ahead stays flash-free
      const nextStops = [];
      for (let i = chapterIndex; i <= Math.min(state.chapters.length - 1, chapterIndex + 1); i += 1) {
        const ch = state.chapters[i];
        const from = state.stopsById.get(ch.fromStop);
        const to = state.stopsById.get(ch.toStop);
        if (from) nextStops.push([from.lat, from.lon]);
        if (to) nextStops.push([to.lat, to.lon]);
      }
      renderer.prewarmRouteTiles(nextStops, [12], 1);
    }
    if (chapterChanged && scrubber?.isDragging()) {
      forceFollow = true;
    }

    const sourceTracks =
      cachedDay?.tracksByRider ?? state.overview?.daysById.get(chapter.id)?.tracksByRider;
    const fromStop = state.stopsById.get(chapter.fromStop);
    const toStop = state.stopsById.get(chapter.toStop);

    if (sourceTracks) {
      for (const rider of state.catalog.riders) {
        const decoded = sourceTracks.get(rider.id);
        const isVisible = state.visibleRiders.has(rider.id);
        if (!decoded || !isVisible) {
          renderer.hideRider(rider.id);
          continue;
        }
        const trackState = findTrackState(decoded, epochSeconds);
        renderer.updateActiveRiderFrame(rider, decoded, trackState, { visible: true });
        if (trackState) {
          fallbackPositions.push([trackState.lat, trackState.lon]);
          if (trackState.active) {
            activePositions.push([trackState.lat, trackState.lon]);
            if (lookaheadSec > 0) {
              const future = findTrackState(decoded, epochSeconds + lookaheadSec);
              if (future) leadPositions.push([future.lat, future.lon]);
            }
          }
          hudEntries.push({
            rider,
            state: trackState,
            distanceNm: trackState.distanceNm,
            progress: computeLegProgress(trackState.lat, trackState.lon, fromStop, toStop),
          });
        }
      }
    }

    const clockText = formatPacificClock(epochSeconds, true);
    dom.clockMain.textContent = `Day ${chapter.dayNumber} · ${clockText}`;
    dom.clockSub.textContent = `${fromStop?.shortName ?? ""} → ${toStop?.shortName ?? ""}`;
    dom.legBanner.hidden = false;
    dom.legBannerDay.textContent = `Day ${chapter.dayNumber}`;
    dom.legBannerRoute.textContent = `${fromStop?.shortName ?? ""} → ${toStop?.shortName ?? ""}`;
    scrubber.setPosition(fraction, {
      valueNow: state.currentTime - state.rangeStart,
      valueMax: span,
      valueText: `Day ${chapter.dayNumber}, ${clockText}`,
    });
  } else {
    const dayMeta = state.catalog.days.find((d) => d.id === state.activeDay);
    const fromStop = state.stopsById.get(dayMeta?.fromStop);
    const toStop = state.stopsById.get(dayMeta?.toStop);
    const bundle = state.activeDayBundle;

    if (bundle) {
      for (const rider of state.catalog.riders) {
        const decoded = bundle.tracksByRider.get(rider.id);
        const isVisible = state.visibleRiders.has(rider.id);
        if (!decoded || !isVisible) {
          renderer.hideRider(rider.id);
          continue;
        }
        const summary = getRiderSummaryForDay(state.activeDay, rider.id);
        const targetEpoch = timelineToTrackEpoch(
          state.currentTime,
          { decoded, launchEpoch: summary?.launchEpoch },
          state.mode,
        );
        const trackState = findTrackState(decoded, targetEpoch);
        renderer.updateActiveRiderFrame(rider, decoded, trackState, { visible: true });
        if (trackState) {
          fallbackPositions.push([trackState.lat, trackState.lon]);
          if (trackState.active) {
            activePositions.push([trackState.lat, trackState.lon]);
            if (lookaheadSec > 0) {
              const future = findTrackState(decoded, targetEpoch + lookaheadSec);
              if (future) leadPositions.push([future.lat, future.lon]);
            }
          }
          hudEntries.push({
            rider,
            state: trackState,
            distanceNm: trackState.distanceNm,
            progress: computeLegProgress(trackState.lat, trackState.lon, fromStop, toStop),
          });
        }
      }
    }

    const clockText =
      state.mode === "aligned"
        ? formatSignedDuration(state.currentTime)
        : formatPacificClock(state.currentTime);
    dom.clockMain.textContent = clockText;
    dom.clockSub.textContent =
      state.mode === "aligned" ? "Since launch departure" : (dayMeta?.shortLabel ?? "");
    dom.legBanner.hidden = false;
    dom.legBannerDay.textContent = `Day ${dayMeta?.dayNumber ?? ""}`;
    dom.legBannerRoute.textContent = `${fromStop?.shortName ?? ""} → ${toStop?.shortName ?? ""}`;
    scrubber.setPosition(fraction, {
      valueNow: state.currentTime - state.rangeStart,
      valueMax: span,
      valueText: clockText,
    });
  }

  // Keep rider name pills cleanly separated when riders are close together
  renderer.deoverlapRiderLabels();

  // Opt-in Follow camera tracks active sailors at 60fps with velocity lookahead & hard containment
  if (state.follow && (state.playing || forceFollow || scrubber?.isDragging())) {
    const targets = activePositions.length > 0 ? activePositions : fallbackPositions;
    renderer.followPositions(targets, {
      leadPositions: activePositions.length > 0 ? leadPositions : [],
      dtSeconds,
      force: forceFollow,
      immediate: Boolean(scrubber?.isDragging()),
    });
  }

  // Throttle DOM updates for the collapsible HUD when playing at 60fps
  if (!dom.hudBody.hidden && (forceHud || now - state.lastHudUpdateAt >= 200)) {
    state.lastHudUpdateAt = now;
    renderVoyageHud(dom.hudList, dom.hudEmpty, hudEntries);
  }
}

function refreshTimelineBounds({
  preserveProgress = false,
  preserveTime = false,
  initialOffset = null,
} = {}) {
  const prevSpan = Math.max(1, state.rangeEnd - state.rangeStart);
  const prevFraction = (state.currentTime - state.rangeStart) / prevSpan;
  const prevTime = state.currentTime;

  if (state.activeDay === "all") {
    state.rangeStart = 0;
    state.rangeEnd = Math.max(1, state.catalog.totalTimelineSeconds);
    scrubber.setChapters(state.chapters, state.rangeEnd);
  } else {
    scrubber.setChapters([], 0);
    const items = [];
    if (state.activeDayBundle) {
      for (const rider of state.catalog.riders) {
        const decoded = state.activeDayBundle.tracksByRider.get(rider.id);
        if (!decoded || !state.visibleRiders.has(rider.id)) continue;
        const summary = getRiderSummaryForDay(state.activeDay, rider.id);
        items.push({ decoded, launchEpoch: summary?.launchEpoch, visible: true });
      }
    }
    const bounds = computeDayTimelineBounds(items, state.mode);
    if (!bounds) {
      pause();
      dom.btnPlay.disabled = true;
      dom.btnReset.disabled = true;
      dom.btnSpeed.disabled = true;
      setStatus("Select at least one sailor to play tracks.");
      renderFrame(performance.now(), { forceHud: true });
      return;
    }
    state.rangeStart = bounds.start;
    state.rangeEnd = Math.max(bounds.start + 1, bounds.end);
  }

  dom.btnPlay.disabled = false;
  dom.btnReset.disabled = false;
  dom.btnSpeed.disabled = false;

  if (initialOffset !== null && Number.isFinite(initialOffset)) {
    state.currentTime = Math.max(
      state.rangeStart,
      Math.min(state.rangeEnd, state.rangeStart + initialOffset),
    );
  } else if (preserveTime) {
    state.currentTime = Math.max(state.rangeStart, Math.min(state.rangeEnd, prevTime));
  } else if (preserveProgress) {
    state.currentTime = state.rangeStart + prevFraction * (state.rangeEnd - state.rangeStart);
  } else if (state.activeDay !== "all" && state.mode === "aligned") {
    state.currentTime = Math.max(state.rangeStart, Math.min(state.rangeEnd, 0));
  } else {
    state.currentTime = state.rangeStart;
  }

  renderFrame(performance.now(), { forceHud: true });
}

function scheduleRouteTilePrewarm(dayId) {
  if (!renderer || !state.catalog) return;
  const run = () => {
    if (!renderer || !state.catalog) return;
    if (dayId === "all") {
      const stopCoords = state.catalog.stops.map((s) => [s.lat, s.lon]);
      // Prewarm z=10 & z=11 along the whole Olympia -> Port Townsend corridor (compact ~45 tiles)
      renderer.prewarmRouteTiles(stopCoords, [10, 11], 1);
      // Prewarm z=12 around the active chapter + next chapter so close-up Follow panning is instant
      const loc = findChapterAtTime(state.chapters, state.currentTime);
      if (loc) {
        const nearbyStops = [];
        for (let i = loc.index; i <= Math.min(state.chapters.length - 1, loc.index + 1); i += 1) {
          const ch = state.chapters[i];
          const from = state.stopsById.get(ch.fromStop);
          const to = state.stopsById.get(ch.toStop);
          if (from) nearbyStops.push([from.lat, from.lon]);
          if (to) nearbyStops.push([to.lat, to.lon]);
        }
        renderer.prewarmRouteTiles(nearbyStops, [12], 1);
      }
    } else {
      const meta = state.catalog.days.find((d) => d.id === dayId);
      const from = state.stopsById.get(meta?.fromStop);
      const to = state.stopsById.get(meta?.toStop);
      const pts = [];
      if (from) pts.push([from.lat, from.lon]);
      if (to) pts.push([to.lat, to.lon]);
      if (pts.length > 0) renderer.prewarmRouteTiles(pts, [11, 12], 1);
    }
  };
  if (typeof requestIdleCallback === "function") {
    requestIdleCallback(run, { timeout: 600 });
  } else {
    setTimeout(run, 350);
  }
}

async function activateView(dayId, { pushHistory = false, initialOffset = null } = {}) {
  pause();
  if (state.prefetchAbort) {
    state.prefetchAbort.abort();
    state.prefetchAbort = null;
  }

  state.activeDay = dayId;
  state.currentAllDaysChapterId = null;
  if (dayId === "all") state.mode = "absolute";
  if (pushHistory) setFollow(dayId === "all");

  dom.daySelect.value = dayId;
  dom.timeModeRow.hidden = dayId === "all";
  dom.timeModeSelect.value = state.mode;
  dom.riderCount.textContent = String(state.catalog.riders.length);

  const { anyApproximate } = renderRiderCards(dom.riderList, state.catalog, {
    activeDay: dayId,
    visibleRiders: state.visibleRiders,
    onToggleRider: (riderId, checked) => {
      if (checked) state.visibleRiders.add(riderId);
      else state.visibleRiders.delete(riderId);
      if (state.activeDay === "all") {
        const loc = findChapterAtTime(state.chapters, state.currentTime);
        if (loc) updateAllDaysBackgroundRoutes(loc.index);
      }
      refreshTimelineBounds({ preserveTime: true });
      syncUrl(false);
    },
  });
  dom.estimatedFootnote.hidden = !anyApproximate;

  renderer.clearActiveDayTracks();
  renderer.clearPastDays();
  for (const rider of state.catalog.riders) renderer.hideRider(rider.id);

  // Fit bounds immediately from catalog metadata so map tiles load concurrently with track data
  renderer.fitBounds(getCurrentDayBounds(), { animate: false, maxZoom: dayId === "all" ? 11 : 13 });
  syncUrl(pushHistory);

  if (dayId === "all") {
    setStatus("Loading 7-day voyage overview…");
    state.activeDayBundle = null;
    state.overview = await loader.loadOverview(state.catalog);
    setSpeed(computeDefaultPlaybackSpeed(state.catalog.totalTimelineSeconds, true));
    refreshTimelineBounds({ initialOffset });
    setStatus("");

    // Load active chapter in full detail immediately, then prefetch remaining days quietly
    const startChapter = findChapterAtTime(state.chapters, state.currentTime)?.chapter ?? state.chapters[0];
    const abortController = new AbortController();
    state.prefetchAbort = abortController;
    loader.prefetchAllDays(state.catalog, startChapter.id, {
      signal: abortController.signal,
      onDayLoaded: (loadedDayId) => {
        if (state.activeDay !== "all") return;
        const loc = findChapterAtTime(state.chapters, state.currentTime);
        if (loc && loc.chapter.id === loadedDayId) {
          state.currentAllDaysChapterId = null;
        }
        renderFrame(performance.now(), { forceHud: true });
      },
    });
  } else {
    const dayMeta = state.catalog.days.find((d) => d.id === dayId);
    setStatus(`Loading ${dayMeta?.shortLabel ?? dayId}…`);
    state.activeDayBundle = await loader.loadDay(state.catalog, dayId);
    const legDuration = Math.max(1, dayMeta.endEpoch - dayMeta.startEpoch);
    setSpeed(computeDefaultPlaybackSpeed(legDuration, false));
    refreshTimelineBounds({ initialOffset });
    setStatus("");
  }

  dom.voyageHud.hidden = false;
  scheduleRouteTilePrewarm(dayId);
}

function bindEvents() {
  dom.daySelect.addEventListener("change", () => {
    const nextDay = dom.daySelect.value;
    if (nextDay && nextDay !== state.activeDay) {
      activateView(nextDay, { pushHistory: true }).catch((err) => setStatus(err.message));
    }
  });

  window.addEventListener("popstate", () => {
    if (!state.catalog) return;
    const parsed = parseUrlState(window.location.search, state.catalog);
    state.mode = parsed.mode;
    state.visibleRiders = parsed.visibleRiders;
    activateView(parsed.day, { pushHistory: false, initialOffset: parsed.timeOffset }).catch((err) =>
      setStatus(err.message),
    );
  });

  dom.btnPlay.addEventListener("click", togglePlay);

  dom.btnReset.addEventListener("click", () => {
    pause();
    state.currentTime =
      state.activeDay !== "all" && state.mode === "aligned"
        ? Math.max(state.rangeStart, Math.min(state.rangeEnd, 0))
        : state.rangeStart;
    renderFrame(performance.now(), { forceHud: true });
  });

  dom.btnSpeed.addEventListener("click", (e) => {
    e.stopPropagation();
    setSpeedPopoverOpen(dom.speedPopover.hidden);
  });

  const handleSpeedSliderInput = (e) => {
    const pos = Number(e.target.value);
    setSpeed(sliderValueToSpeed(pos), { sliderPos: pos });
  };
  dom.speedSlider.addEventListener("input", handleSpeedSliderInput);
  dom.transportSpeedSlider.addEventListener("input", handleSpeedSliderInput);

  document.addEventListener("click", (e) => {
    if (!dom.speedPopover.hidden && !e.target.closest?.(".speed-control-wrap")) {
      setSpeedPopoverOpen(false);
    }
  });

  dom.btnFollow.addEventListener("click", () => {
    setFollow(!state.follow, { syncCamera: true });
  });

  dom.btnFit.addEventListener("click", () => {
    setFollow(false);
    renderer?.fitBounds(getCurrentDayBounds(), { animate: true, maxZoom: 13 });
  });

  dom.btnShare.addEventListener("click", () => {
    shareCurrentMoment();
  });

  dom.btnTheme.addEventListener("click", () => {
    const current = document.documentElement.dataset.theme === "light" ? "light" : "dark";
    applyTheme(current === "dark" ? "light" : "dark");
  });

  document.addEventListener("keydown", (e) => {
    const tag = e.target?.tagName;
    if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || tag === "BUTTON") return;
    if (e.key === " ") {
      e.preventDefault();
      if (!dom.btnPlay.disabled) togglePlay();
    } else if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      pause();
      const step = state.activeDay === "all" ? 1800 : 300;
      const dir = e.key === "ArrowRight" ? 1 : -1;
      state.currentTime = Math.max(
        state.rangeStart,
        Math.min(state.rangeEnd, state.currentTime + dir * step),
      );
      renderFrame(performance.now(), { forceHud: true });
    } else if (e.key === "]" || e.key === "[") {
      const curPos = speedToSliderValue(state.speed);
      const nextPos = Math.max(0, Math.min(SPEED_SLIDER_MAX, curPos + (e.key === "]" ? 60 : -60)));
      setSpeed(sliderValueToSpeed(nextPos), { sliderPos: nextPos });
    } else if (e.key === "Escape" && !dom.speedPopover.hidden) {
      setSpeedPopoverOpen(false);
    } else if (e.key === "f" || e.key === "F") {
      setFollow(!state.follow, { syncCamera: true });
    } else if (e.key === "0") {
      setFollow(false);
      renderer?.fitBounds(getCurrentDayBounds(), { animate: true, maxZoom: 13 });
    }
  });

  dom.timeModeSelect.addEventListener("change", () => {
    if (state.activeDay === "all") return;
    state.mode = dom.timeModeSelect.value === "aligned" ? "aligned" : "absolute";
    refreshTimelineBounds({ preserveProgress: true });
    syncUrl(false);
  });

  dom.basemapSelect.addEventListener("change", () => {
    state.basemap = dom.basemapSelect.value;
    renderer?.setBasemap(state.basemap);
    syncUrl(false);
  });

  dom.optFullRoute.addEventListener("change", () => {
    renderer?.setShowFullRoutes(dom.optFullRoute.checked);
    if (state.activeDay === "all") {
      const loc = findChapterAtTime(state.chapters, state.currentTime);
      if (loc) updateAllDaysBackgroundRoutes(loc.index);
    }
  });

  dom.optPinNames.addEventListener("change", () => {
    renderer?.setPinNames(dom.optPinNames.checked);
  });

  dom.hudToggle.addEventListener("click", () => {
    const open = dom.hudBody.hidden;
    dom.hudBody.hidden = !open;
    dom.hudToggle.setAttribute("aria-expanded", String(open));
    dom.hudToggle.textContent = open ? "−" : "+";
    if (open) renderFrame(performance.now(), { forceHud: true });
  });

  dom.btnDrawerToggle.addEventListener("click", () => {
    const open = dom.sidePanel.classList.toggle("is-open");
    dom.btnDrawerToggle.setAttribute("aria-expanded", String(open));
    dom.drawerChevron.textContent = open ? "▼" : "▲";
    requestAnimationFrame(() => renderer?.invalidateSize());
  });

  document.addEventListener("visibilitychange", () => {
    if (document.hidden && state.playing) pause();
  });
}

async function init() {
  try {
    const savedTheme = localStorage.getItem(THEME_STORAGE_KEY);
    if (savedTheme === "light" || savedTheme === "dark") applyTheme(savedTheme);
  } catch {
    // Default dark theme
  }

  scrubber = createTimelineScrubber(
    dom.scrubberTrack,
    dom.scrubberFill,
    dom.scrubberThumb,
    dom.scrubberChapters,
    {
      onScrubStart: () => {
        state.wasPlayingBeforeScrub = state.playing;
        if (state.playing) pause();
      },
      onScrubFraction: (fraction) => {
        const span = Math.max(1, state.rangeEnd - state.rangeStart);
        state.currentTime = state.rangeStart + fraction * span;
        renderFrame(performance.now(), { forceHud: true });
      },
      onScrubEnd: () => {
        if (state.follow) {
          renderFrame(performance.now(), { forceHud: true, forceFollow: true });
        }
        if (state.wasPlayingBeforeScrub && state.currentTime < state.rangeEnd) {
          play();
        }
        state.wasPlayingBeforeScrub = false;
      },
      onStepFraction: (fraction) => {
        pause();
        const span = Math.max(1, state.rangeEnd - state.rangeStart);
        state.currentTime = state.rangeStart + fraction * span;
        renderFrame(performance.now(), { forceHud: true, forceFollow: state.follow });
      },
    },
  );

  bindMobileViewportLock(() => {
    requestAnimationFrame(() => renderer?.invalidateSize());
  });
  bindEvents();

  try {
    const catalog = await loader.loadCatalog();
    state.catalog = catalog;
    state.stopsById = new Map(catalog.stops.map((s) => [s.id, s]));
    state.ridersById = new Map(catalog.riders.map((r) => [r.id, r]));
    state.chapters = buildAllDaysChapters(catalog.days);

    dom.tripSubtitle.textContent = catalog.subtitle;

    const initial = parseUrlState(window.location.search, catalog);
    state.activeDay = initial.day;
    state.mode = initial.mode;
    state.visibleRiders = initial.visibleRiders;
    state.basemap = initial.basemap;
    state.follow = initial.follow;

    populateDaySelect(dom.daySelect, catalog, state.activeDay);
    setSpeed(state.speed);
    dom.basemapSelect.value = state.basemap;

    renderer = createMapRenderer("map", {
      initialBounds: getCurrentDayBounds(),
      initialBasemap: state.basemap,
      onUserCameraMove: () => {
        if (state.follow) setFollow(false);
      },
      onSelectDay: (dayId) => {
        if (dayId !== state.activeDay) {
          activateView(dayId, { pushHistory: true }).catch((err) => setStatus(err.message));
        }
      },
    });
    renderer.renderHarborStops(catalog.stops, catalog.days);
    setFollow(state.follow);
    // Expose lightweight read-only debug hooks for automated browser tests
    window.__salishDebug = {
      getMapCenter: () => {
        const c = renderer.map.getCenter();
        return { lat: c.lat, lon: c.lng, zoom: renderer.map.getZoom() };
      },
      isFollowing: () => state.follow,
    };

    await activateView(state.activeDay, {
      pushHistory: false,
      initialOffset: initial.timeOffset,
    });
  } catch (err) {
    setStatus(err instanceof Error ? err.message : "Could not load Salish 100 tracks.");
  }
}

init();
