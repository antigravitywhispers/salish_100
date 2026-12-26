/**
 * Salish 100 Voyage Playback orchestrator.
 * Connects catalog/day lazy loader, timeline engine, shared-canvas map renderer, and UI controls.
 */

import { createDataLoader } from "./data-loader.js";
import { createMapRenderer } from "./map-renderer.js";
import {
  computeCampPolaroidCapacity,
  computePhotoToastLayout,
  findTriggeredPhotoMatch,
  findUpcomingPhotoBuckets,
  markBucketWitnessedByNearbyRiders,
  partitionCampPhotos,
  pickRandomPhotoFromBucket,
  selectBalancedCampPhotos,
} from "./photo-engine.js";
import { computeSunDialState, formatDayTitleDate } from "./sun-dial.js";
import { sampleFleetCurrent } from "./tide-engine.js";
import { sampleFleetWind } from "./wind-engine.js";
import {
  SPEED_SLIDER_MAX,
  SUSTAINED_ANIMATION_MIN_SECONDS,
  buildAllDaysChapters,
  computeDayTimelineBounds,
  computeDefaultPlaybackSpeed,
  computeLegProgress,
  computePaddlingRunSeconds,
  computeSpeedAverageWindowSeconds,
  findChapterAtTime,
  findTrackState,
  formatDuration,
  formatPacificClock,
  formatSignedDuration,
  formatSpeedLabel,
  isForcedPaddling,
  isPaddlingState,
  sliderValueToSpeed,
  speedToSliderValue,
  timelineToTrackEpoch,
} from "./timeline-engine.js";
import {
  bindMobileViewportLock,
  createTimelineScrubber,
  populateDaySelect,
  renderHeartRateGauges,
  renderRiderCards,
  renderVoyageHud,
} from "./ui-controls.js";
import { buildShareUrl, parseUrlState } from "./url-state.js";
import { pickWorkMood, renderWindsurferCloseups } from "./windsurfer-closeup.js";

const MAX_FRAME_DELTA_SECONDS = 0.1;
const THEME_STORAGE_KEY = "salish-playback-theme";
const LEGACY_STORY_STORAGE_KEY = "salish-story-overlay";
const SUN_DIAL_STORAGE_KEY = "salish-sun-dial";
const DAY_TITLES_STORAGE_KEY = "salish-day-titles";
const TITLE_CARD_WAIT_STORAGE_KEY = "salish-title-card-wait";
const PHOTOS_STORAGE_KEY = "salish-trip-photos";
const WIND_OVERLAY_STORAGE_KEY = "salish-wind-overlay";
const TIDE_OVERLAY_STORAGE_KEY = "salish-tide-overlay";
const CLOSEUP_STORAGE_KEY = "salish-windsurfer-closeup";
const CLOSEUP_STYLE_STORAGE_KEY = "salish-closeup-style";
const TROY_MODE_STORAGE_KEY = "salish-troy-mode";
const ICON_TYPE_STORAGE_KEY = "salish-icon-type";
const FULL_ROUTE_STORAGE_KEY = "salish-full-route";
const PIN_NAMES_STORAGE_KEY = "salish-pin-names";
const LABEL_SPEED_STORAGE_KEY = "salish-label-speed";
const HR_RIDERS_STORAGE_KEY = "salish-hr-riders";
const OPENING_TITLE_CARD_MS = 2300;
const INTER_DAY_TITLE_CARD_MS = 3700;
const UNDERWAY_PHOTO_DISPLAY_MS = 9000;
const UNDERWAY_PHOTO_COOLDOWN_MS = 1800;
const CAMP_PHOTO_STAGGER_MS = 460;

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
  hrPanel: document.querySelector("#hr-panel"),
  sunDial: document.querySelector("#sun-dial"),
  sunDialNeedle: document.querySelector("#sun-dial-needle"),
  sunDialSun: document.querySelector("#sun-dial-sun"),
  sunDialMoon: document.querySelector("#sun-dial-moon"),
  sunDialDay: document.querySelector("#sun-dial-day"),
  sunDialTime: document.querySelector("#sun-dial-time"),
  sunDialPhase: document.querySelector("#sun-dial-phase"),
  windGauge: document.querySelector("#wind-gauge"),
  windGaugeArrow: document.querySelector("#wind-gauge-arrow"),
  windGaugeSpeed: document.querySelector("#wind-gauge-speed"),
  windGaugeDir: document.querySelector("#wind-gauge-dir"),
  windGaugeGust: document.querySelector("#wind-gauge-gust"),
  windGaugeStation: document.querySelector("#wind-gauge-station"),
  windGaugeDist: document.querySelector("#wind-gauge-dist"),
  tideGauge: document.querySelector("#tide-gauge"),
  tideGaugeArrow: document.querySelector("#tide-gauge-arrow"),
  tideGaugeSpeed: document.querySelector("#tide-gauge-speed"),
  tideGaugeDir: document.querySelector("#tide-gauge-dir"),
  tideGaugePhase: document.querySelector("#tide-gauge-phase"),
  tideGaugeStation: document.querySelector("#tide-gauge-station"),
  tideGaugeDist: document.querySelector("#tide-gauge-dist"),
  closeupDock: document.querySelector("#closeup-dock"),
  photoToast: document.querySelector("#photo-toast"),
  photoToastClose: document.querySelector("#photo-toast-close"),
  photoToastBtn: document.querySelector("#photo-toast-btn"),
  photoToastImg: document.querySelector("#photo-toast-img"),
  photoToastMeta: document.querySelector("#photo-toast-meta"),
  photoToastBadge: document.querySelector("#photo-toast-badge"),
  dayTitleCard: document.querySelector("#day-title-card"),
  titleCardPhotosA: document.querySelector("#title-card-photos-a"),
  titleCardPhotosB: document.querySelector("#title-card-photos-b"),
  titleCardEyebrow: document.querySelector("#title-card-eyebrow"),
  titleCardDay: document.querySelector("#title-card-day"),
  titleCardRoute: document.querySelector("#title-card-route"),
  titleCardMeta: document.querySelector("#title-card-meta"),
  titleCardHint: document.querySelector("#title-card-hint"),
  photoLightbox: document.querySelector("#photo-lightbox"),
  lightboxBackdrop: document.querySelector("#lightbox-backdrop"),
  lightboxClose: document.querySelector("#lightbox-close"),
  lightboxPrev: document.querySelector("#lightbox-prev"),
  lightboxNext: document.querySelector("#lightbox-next"),
  lightboxImg: document.querySelector("#lightbox-img"),
  lightboxTitle: document.querySelector("#lightbox-title"),
  lightboxSub: document.querySelector("#lightbox-sub"),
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
  iconTypeSelect: document.querySelector("#icon-type-select"),
  optFullRoute: document.querySelector("#opt-full-route"),
  optPinNames: document.querySelector("#opt-pin-names"),
  optLabelSpeed: document.querySelector("#opt-label-speed"),
  optSunDial: document.querySelector("#opt-sun-dial"),
  optWindGauge: document.querySelector("#opt-wind-gauge"),
  optTideGauge: document.querySelector("#opt-tide-gauge"),
  optDayTitles: document.querySelector("#opt-day-titles"),
  titleCardPauseRow: document.querySelector("#title-card-pause-row"),
  optTitleCardWait: document.querySelector("#opt-title-card-wait"),
  optPhotos: document.querySelector("#opt-photos"),
  optCloseup: document.querySelector("#opt-closeup"),
  closeupStyleRow: document.querySelector("#closeup-style-row"),
  closeupStyleSelect: document.querySelector("#closeup-style-select"),
  troyModeRow: document.querySelector("#troy-mode-row"),
  optTroyMode: document.querySelector("#opt-troy-mode"),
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
  hrRiders: new Set(),
  basemap: "satellite-labels",
  iconType: "lets-be-real",
  fullRouteEnabled: false,
  pinNamesEnabled: true,
  labelSpeedEnabled: true,
  follow: true,
  sunDialEnabled: true,
  windOverlayEnabled: true,
  tideOverlayEnabled: true,
  dayTitlesEnabled: true,
  titleCardWaitForClick: true,
  photosEnabled: true,
  closeupEnabled: true,
  closeupStyle: "action-real",
  troyMode: true,
  troyWorkMood: pickWorkMood(),
  troyWorkMoodNextAt: 0,
  workMoodTimer: 0,
  lastSunPhase: "morning",
  lastTargetPositions: [],
  windBundle: null,
  tideBundle: null,
  photoTimeline: null,
  shownPhotoBuckets: new Set(),
  shownPhotoIds: new Set(),
  triggeredRiderBuckets: new Set(),
  reachedRiderPhotos: new Set(),
  lastRiderPhotoState: new Map(),
  preloadedPhotoUrls: new Set(),
  lastPhotoDayId: null,
  lastPhotoEpoch: null,
  photoToastTimer: 0,
  photoToastHovered: false,
  activeToastRect: null,
  lastToastLayoutAt: 0,
  lastAutoPhotoAt: 0,
  activeToastBucket: null,
  activeToastPhoto: null,
  titleCardPhotoTimers: [],
  lightboxList: [],
  lightboxIndex: 0,
  wasPlayingBeforeLightbox: false,
  titleCardActive: false,
  titleCardTimer: 0,
  titleCardFadeTimer: 0,
  shownTitleCardDayId: null,
  lastSunDialKey: "",
  lastWindKey: "",
  lastTideKey: "",
  speed: 300,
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

function setFollow(enabled, { syncCamera = false, smooth = false } = {}) {
  state.follow = Boolean(enabled);
  dom.btnFollow.setAttribute("aria-pressed", String(state.follow));
  dom.btnFollow.title = state.follow
    ? "Following active sailors (drag map to stop)"
    : "Follow active sailors on map";
  if (!state.follow) {
    renderer?.cancelFollowGlide();
    return;
  }
  if (syncCamera) {
    if (smooth && !state.playing && state.lastTargetPositions.length > 0) {
      renderer?.glideToFollowPositions(state.lastTargetPositions, {
        delayMs: 0,
        durationMs: 850,
      });
    } else {
      renderFrame(performance.now(), { forceHud: false, forceFollow: true });
    }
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
  if (renderer && state.catalog && !state.playing) {
    renderFrame(performance.now(), { forceHud: true });
  }
}

function setSpeedPopoverOpen(open) {
  dom.speedPopover.hidden = !open;
  dom.btnSpeed.setAttribute("aria-expanded", String(open));
}

function setSunDialEnabled(enabled, { persist = true } = {}) {
  state.sunDialEnabled = Boolean(enabled);
  if (dom.optSunDial) dom.optSunDial.checked = state.sunDialEnabled;
  if (persist) {
    try {
      localStorage.setItem(SUN_DIAL_STORAGE_KEY, state.sunDialEnabled ? "1" : "0");
    } catch {
      // Ignore storage quota / private mode restrictions
    }
  }
  state.lastSunDialKey = "";
  if (!state.sunDialEnabled) {
    if (dom.sunDial) dom.sunDial.hidden = true;
  } else {
    renderFrame(performance.now(), { forceHud: false });
  }
}

function setDayTitlesEnabled(enabled, { persist = true } = {}) {
  state.dayTitlesEnabled = Boolean(enabled);
  if (dom.optDayTitles) dom.optDayTitles.checked = state.dayTitlesEnabled;
  if (dom.titleCardPauseRow) dom.titleCardPauseRow.hidden = !state.dayTitlesEnabled;
  if (persist) {
    try {
      localStorage.setItem(DAY_TITLES_STORAGE_KEY, state.dayTitlesEnabled ? "1" : "0");
    } catch {
      // Ignore storage quota / private mode restrictions
    }
  }
  if (!state.dayTitlesEnabled && state.titleCardActive) {
    dismissDayTitleCard({ resume: state.playing, immediate: true });
  }
}

function setTitleCardWaitForClick(enabled, { persist = true } = {}) {
  state.titleCardWaitForClick = Boolean(enabled);
  if (dom.optTitleCardWait) dom.optTitleCardWait.checked = state.titleCardWaitForClick;
  if (persist) {
    try {
      localStorage.setItem(TITLE_CARD_WAIT_STORAGE_KEY, state.titleCardWaitForClick ? "1" : "0");
    } catch {
      // Ignore storage quota / private mode restrictions
    }
  }
  if (dom.titleCardHint) {
    dom.titleCardHint.textContent = state.titleCardWaitForClick
      ? "Paused · Click or press Space to continue"
      : "Click to continue";
  }
  if (state.titleCardActive) {
    if (state.titleCardWaitForClick && state.titleCardTimer) {
      clearTimeout(state.titleCardTimer);
      state.titleCardTimer = 0;
    } else if (!state.titleCardWaitForClick && !state.titleCardTimer) {
      state.titleCardTimer = setTimeout(() => {
        state.titleCardTimer = 0;
        dismissDayTitleCard({ resume: state.playing, immediate: false });
      }, OPENING_TITLE_CARD_MS);
    }
  }
}

function updateSunDial(epochSeconds, dayNumber) {
  if (!Number.isFinite(epochSeconds)) {
    if (dom.sunDial) dom.sunDial.hidden = true;
    return;
  }
  const dial =
    state.sunDialEnabled || state.closeupEnabled
      ? computeSunDialState(epochSeconds, { dayNumber })
      : null;
  if (dial?.phase) state.lastSunPhase = dial.phase;

  if (!dom.sunDial || !state.sunDialEnabled || !dial) {
    if (dom.sunDial) dom.sunDial.hidden = true;
    return;
  }

  const key = `${dial.dayBadge}|${dial.shortTime}|${dial.phase}|${dial.dialAngleDeg.toFixed(1)}|${dial.sunVisible ? 1 : 0}|${dial.moonVisible ? 1 : 0}`;
  if (dom.sunDial.hidden) dom.sunDial.hidden = false;
  if (key === state.lastSunDialKey) return;
  state.lastSunDialKey = key;

  dom.sunDial.dataset.phase = dial.phase;
  dom.sunDialNeedle?.setAttribute("transform", `rotate(${dial.dialAngleDeg.toFixed(2)} 100 82)`);
  dom.sunDialSun?.setAttribute("transform", `translate(${dial.sunX} ${dial.sunY})`);
  dom.sunDialSun?.setAttribute("opacity", dial.sunVisible ? "1" : "0");
  dom.sunDialMoon?.setAttribute("transform", `translate(${dial.moonX} ${dial.moonY})`);
  dom.sunDialMoon?.setAttribute("opacity", dial.moonVisible ? "0.92" : "0");
  if (dom.sunDialDay) {
    dom.sunDialDay.textContent = Number.isFinite(dayNumber) ? `D${dayNumber}` : "S100";
  }
  if (dom.sunDialTime) dom.sunDialTime.textContent = dial.shortTime;
  if (dom.sunDialPhase) dom.sunDialPhase.textContent = dial.phaseLabel;
}

function getTroyWorkMood(now = performance.now()) {
  if (now >= state.troyWorkMoodNextAt) {
    state.troyWorkMood = pickWorkMood();
    state.troyWorkMoodNextAt = now + 2400 + Math.random() * 2600;
  }
  return state.troyWorkMood;
}

function syncWorkMoodTimer(hasWorkingEntry) {
  if (hasWorkingEntry && state.closeupEnabled) {
    if (!state.workMoodTimer) {
      state.workMoodTimer = setInterval(() => {
        if (!state.closeupEnabled) return;
        state.troyWorkMood = pickWorkMood();
        state.troyWorkMoodNextAt = performance.now() + 2600;
        if (!state.playing) {
          renderFrame(performance.now(), { forceHud: false });
        }
      }, 2800);
    }
  } else if (state.workMoodTimer) {
    clearInterval(state.workMoodTimer);
    state.workMoodTimer = 0;
  }
}

function setCloseupEnabled(enabled, { persist = true } = {}) {
  state.closeupEnabled = Boolean(enabled);
  if (dom.optCloseup) dom.optCloseup.checked = state.closeupEnabled;
  if (dom.closeupStyleRow) dom.closeupStyleRow.hidden = !state.closeupEnabled;
  if (dom.troyModeRow) dom.troyModeRow.hidden = !state.closeupEnabled;
  if (persist) {
    try {
      localStorage.setItem(CLOSEUP_STORAGE_KEY, state.closeupEnabled ? "1" : "0");
    } catch {
      // Ignore storage restrictions
    }
  }
  renderer?.invalidateOverlayInsets();
  if (!state.closeupEnabled) {
    renderWindsurferCloseups(dom.closeupDock, []);
  } else {
    renderFrame(performance.now(), { forceHud: false });
  }
}

function setCloseupStyle(nextStyle, { persist = true } = {}) {
  state.closeupStyle =
    nextStyle === "action" || nextStyle === "action-real" ? nextStyle : "portrait";
  if (dom.closeupStyleSelect) dom.closeupStyleSelect.value = state.closeupStyle;
  if (persist) {
    try {
      localStorage.setItem(CLOSEUP_STYLE_STORAGE_KEY, state.closeupStyle);
    } catch {
      // Ignore storage restrictions
    }
  }
  if (state.closeupEnabled) {
    renderFrame(performance.now(), { forceHud: false });
  }
}

function setTroyMode(enabled, { persist = true } = {}) {
  state.troyMode = Boolean(enabled);
  if (dom.optTroyMode) dom.optTroyMode.checked = state.troyMode;
  if (persist) {
    try {
      localStorage.setItem(TROY_MODE_STORAGE_KEY, state.troyMode ? "1" : "0");
    } catch {
      // Ignore storage restrictions
    }
  }
  if (state.closeupEnabled) {
    renderFrame(performance.now(), { forceHud: false });
  }
}

function syncControlsFromState() {
  if (dom.optFullRoute) dom.optFullRoute.checked = state.fullRouteEnabled;
  if (dom.optPinNames) dom.optPinNames.checked = state.pinNamesEnabled;
  if (dom.optLabelSpeed) dom.optLabelSpeed.checked = state.labelSpeedEnabled;
  if (dom.optSunDial) dom.optSunDial.checked = state.sunDialEnabled;
  if (dom.optWindGauge) dom.optWindGauge.checked = state.windOverlayEnabled;
  if (dom.optTideGauge) dom.optTideGauge.checked = state.tideOverlayEnabled;
  if (dom.optDayTitles) dom.optDayTitles.checked = state.dayTitlesEnabled;
  if (dom.titleCardPauseRow) dom.titleCardPauseRow.hidden = !state.dayTitlesEnabled;
  if (dom.optTitleCardWait) dom.optTitleCardWait.checked = state.titleCardWaitForClick;
  if (dom.optPhotos) dom.optPhotos.checked = state.photosEnabled;
  if (dom.optCloseup) dom.optCloseup.checked = state.closeupEnabled;
  if (dom.closeupStyleRow) dom.closeupStyleRow.hidden = !state.closeupEnabled;
  if (dom.closeupStyleSelect) dom.closeupStyleSelect.value = state.closeupStyle;
  if (dom.troyModeRow) dom.troyModeRow.hidden = !state.closeupEnabled;
  if (dom.optTroyMode) dom.optTroyMode.checked = state.troyMode;
  if (dom.iconTypeSelect) dom.iconTypeSelect.value = state.iconType;
  if (dom.basemapSelect) dom.basemapSelect.value = state.basemap;
}

function setTideOverlayEnabled(enabled, { persist = true } = {}) {
  state.tideOverlayEnabled = Boolean(enabled);
  if (dom.optTideGauge) dom.optTideGauge.checked = state.tideOverlayEnabled;
  if (persist) {
    try {
      localStorage.setItem(TIDE_OVERLAY_STORAGE_KEY, state.tideOverlayEnabled ? "1" : "0");
    } catch {
      // Ignore storage restrictions
    }
  }
  state.lastTideKey = "";
  if (!state.tideOverlayEnabled) {
    if (dom.tideGauge) dom.tideGauge.hidden = true;
  } else {
    renderFrame(performance.now(), { forceHud: false });
  }
}

function updateTideGauge(epochSeconds, positions) {
  if (!dom.tideGauge) return;
  if (!state.tideOverlayEnabled || !state.tideBundle || !Number.isFinite(epochSeconds)) {
    dom.tideGauge.hidden = true;
    return;
  }
  let lat = null;
  let lon = null;
  if (positions && positions.length > 0) {
    lat = positions.reduce((sum, p) => sum + p[0], 0) / positions.length;
    lon = positions.reduce((sum, p) => sum + p[1], 0) / positions.length;
  }
  const reading = sampleFleetCurrent(state.tideBundle, epochSeconds, lat, lon);
  if (!reading) {
    dom.tideGauge.hidden = true;
    return;
  }

  const speedLabel = reading.phase === "slack" ? "Slack" : `${reading.speedKt.toFixed(1)} kt`;
  const dirLabel = reading.hasDirection ? reading.cardinal : "";
  const phaseBadge =
    reading.phase === "slack"
      ? "Slack water"
      : reading.phase === "flood"
        ? "Flood · In"
        : "Ebb · Out";
  const distText = Number.isFinite(reading.distanceNm) ? `${reading.distanceNm.toFixed(1)}nm` : "";
  const farTag = reading.reliability === "distant" ? " · far" : "";
  const distSuffix = distText ? `· ${distText}${farTag}` : "";
  const key = `${reading.stationId}|${speedLabel}|${dirLabel}|${phaseBadge}|${reading.flowDeg}|${reading.tier}|${reading.phase}|${reading.reliability}|${distText}`;
  if (dom.tideGauge.hidden) dom.tideGauge.hidden = false;
  if (key === state.lastTideKey) return;
  state.lastTideKey = key;

  dom.tideGauge.dataset.phase = reading.phase;
  dom.tideGauge.dataset.tier = reading.tier;
  dom.tideGauge.dataset.hasDir = reading.hasDirection ? "1" : "0";
  dom.tideGauge.dataset.reliability = reading.reliability || "local";
  dom.tideGaugeArrow?.setAttribute("transform", `rotate(${reading.flowDeg} 50 50)`);
  if (dom.tideGaugeSpeed) dom.tideGaugeSpeed.textContent = speedLabel;
  if (dom.tideGaugeDir) dom.tideGaugeDir.textContent = dirLabel;
  if (dom.tideGaugePhase) dom.tideGaugePhase.textContent = phaseBadge;
  if (dom.tideGaugeStation) dom.tideGaugeStation.textContent = reading.stationName;
  if (dom.tideGaugeDist) dom.tideGaugeDist.textContent = distSuffix;
  dom.tideGauge.setAttribute(
    "aria-label",
    reading.phase === "slack"
      ? `Tidal current slack water at ${reading.stationName} (${distText})`
      : `Tidal current ${reading.speedKt.toFixed(1)} knots ${reading.phaseLabel} (${reading.flowLabel}) toward ${reading.cardinal} at ${reading.stationName} (${distText})`,
  );
}

function setWindOverlayEnabled(enabled, { persist = true } = {}) {
  state.windOverlayEnabled = Boolean(enabled);
  if (dom.optWindGauge) dom.optWindGauge.checked = state.windOverlayEnabled;
  if (persist) {
    try {
      localStorage.setItem(WIND_OVERLAY_STORAGE_KEY, state.windOverlayEnabled ? "1" : "0");
    } catch {
      // Ignore storage restrictions
    }
  }
  state.lastWindKey = "";
  if (!state.windOverlayEnabled) {
    if (dom.windGauge) dom.windGauge.hidden = true;
  } else {
    renderFrame(performance.now(), { forceHud: false });
  }
}

function sampleWindFlowForPoint(epochSeconds, lat, lon) {
  if (!state.windBundle || !Number.isFinite(epochSeconds)) return null;
  const reading = sampleFleetWind(state.windBundle, epochSeconds, lat, lon);
  return reading?.hasDirection ? reading.flowDeg : null;
}

function updateWindGauge(epochSeconds, positions) {
  if (!dom.windGauge) return;
  if (!state.windOverlayEnabled || !state.windBundle || !Number.isFinite(epochSeconds)) {
    dom.windGauge.hidden = true;
    return;
  }
  let lat = null;
  let lon = null;
  if (positions && positions.length > 0) {
    lat = positions.reduce((sum, p) => sum + p[0], 0) / positions.length;
    lon = positions.reduce((sum, p) => sum + p[1], 0) / positions.length;
  }
  const reading = sampleFleetWind(state.windBundle, epochSeconds, lat, lon);
  if (!reading) {
    dom.windGauge.hidden = true;
    return;
  }

  const speedLabel = reading.calm ? "Calm" : `${Math.round(reading.speedKt)} kt`;
  const dirLabel = reading.calm ? "" : reading.cardinal;
  const gustLabel = !reading.calm && reading.gustKt > 0 ? `G ${Math.round(reading.gustKt)} kt` : "";
  const distText = Number.isFinite(reading.distanceNm) ? `${reading.distanceNm.toFixed(1)}nm` : "";
  const farTag = reading.reliability === "distant" ? " · far" : "";
  const distSuffix = distText ? `· ${distText}${farTag}` : "";
  const key = `${reading.stationId}|${speedLabel}|${dirLabel}|${gustLabel}|${reading.flowDeg}|${reading.tier}|${reading.hasDirection ? 1 : 0}|${reading.reliability}|${distText}`;
  if (dom.windGauge.hidden) dom.windGauge.hidden = false;
  if (key === state.lastWindKey) return;
  state.lastWindKey = key;

  dom.windGauge.dataset.tier = reading.tier;
  dom.windGauge.dataset.hasDir = reading.hasDirection ? "1" : "0";
  dom.windGauge.dataset.reliability = reading.reliability || "local";
  dom.windGaugeArrow?.setAttribute("transform", `rotate(${reading.flowDeg} 50 50)`);
  if (dom.windGaugeSpeed) dom.windGaugeSpeed.textContent = speedLabel;
  if (dom.windGaugeDir) dom.windGaugeDir.textContent = dirLabel;
  if (dom.windGaugeGust) {
    dom.windGaugeGust.textContent = gustLabel;
    dom.windGaugeGust.hidden = !gustLabel;
  }
  if (dom.windGaugeStation) dom.windGaugeStation.textContent = reading.stationName;
  if (dom.windGaugeDist) dom.windGaugeDist.textContent = distSuffix;
  dom.windGauge.setAttribute(
    "aria-label",
    reading.calm
      ? `Historical wind calm at ${reading.stationName} (${distText}, ${reading.reliabilityLabel})`
      : `Historical wind ${reading.speedKt} knots from ${reading.cardinal} at ${reading.stationName} (${distText}, ${reading.reliabilityLabel})`,
  );
}

function preloadPhotoUrl(url) {
  if (!url || state.preloadedPhotoUrls.has(url)) return;
  state.preloadedPhotoUrls.add(url);
  const img = new Image();
  img.decoding = "async";
  img.src = url;
}

function resetPhotoTracking() {
  state.shownPhotoBuckets.clear();
  state.shownPhotoIds.clear();
  state.triggeredRiderBuckets.clear();
  state.reachedRiderPhotos.clear();
  state.lastRiderPhotoState.clear();
  state.lastPhotoDayId = null;
  state.lastPhotoEpoch = null;
}

function dismissPhotoToast() {
  if (state.photoToastTimer) {
    clearTimeout(state.photoToastTimer);
    state.photoToastTimer = 0;
  }
  state.activeToastBucket = null;
  state.activeToastPhoto = null;
  state.activeToastRect = null;
  renderer?.highlightPhotoBucket(null);
  if (dom.photoToast) {
    dom.photoToast.classList.remove("is-visible", "is-positioned");
    dom.photoToast.style.left = "";
    dom.photoToast.style.top = "";
    dom.photoToast.style.width = "";
    dom.photoToast.style.removeProperty("--photo-toast-img-max-h");
    dom.photoToast.hidden = true;
  }
}

function positionPhotoToast({ force = false, leadPositions = [] } = {}) {
  if (!dom.photoToast || dom.photoToast.hidden || !renderer) return;
  const now = performance.now();
  if (!force && now - state.lastToastLayoutAt < 220) return;
  state.lastToastLayoutAt = now;

  const { mapWidth, mapHeight, obstacles } = renderer.getOverlayRects();
  if (mapWidth <= 0 || mapHeight <= 0) return;
  const sailorPoints = renderer.getSailorScreenPoints(leadPositions);
  const photo = state.activeToastPhoto;
  const aspectRatio =
    photo && photo.width > 0 && photo.height > 0 ? photo.width / photo.height : 4 / 3;

  const layout = computePhotoToastLayout({
    mapWidth,
    mapHeight,
    sailorPoints,
    obstacles,
    aspectRatio,
    isMobile: window.innerWidth <= 760,
    currentRect: force ? null : state.activeToastRect,
  });
  state.activeToastRect = layout;

  dom.photoToast.classList.add("is-positioned");
  dom.photoToast.dataset.slot = layout.slot || "";
  dom.photoToast.style.left = `${layout.left}px`;
  dom.photoToast.style.top = `${layout.top}px`;
  dom.photoToast.style.width = `${layout.width}px`;
  dom.photoToast.style.setProperty("--photo-toast-img-max-h", `${layout.maxImgHeight}px`);
}

function schedulePhotoToastDismiss(delayMs = UNDERWAY_PHOTO_DISPLAY_MS) {
  if (state.photoToastTimer) {
    clearTimeout(state.photoToastTimer);
    state.photoToastTimer = 0;
  }
  state.photoToastTimer = setTimeout(() => {
    state.photoToastTimer = 0;
    if (state.photoToastHovered) {
      schedulePhotoToastDismiss(1200);
      return;
    }
    dismissPhotoToast();
  }, delayMs);
}

function showUnderwayPhotoToast(bucket, pick) {
  if (!dom.photoToast || !bucket || !pick?.photo) return;
  const { photo, bucketSize } = pick;
  state.activeToastBucket = bucket;
  state.activeToastPhoto = photo;
  state.lastAutoPhotoAt = performance.now();

  const timeText = formatPacificClock(photo.epoch, true);
  const shortTimeText = timeText.replace(/\s+[A-Z]{2,4}$/, "");
  if (dom.photoToastImg) {
    dom.photoToastImg.src = photo.url;
    dom.photoToastImg.alt = `Day ${photo.dayNumber} photo at ${timeText}`;
  }
  if (dom.photoToastMeta) {
    dom.photoToastMeta.textContent = `Day ${photo.dayNumber} · ${shortTimeText}`;
  }
  if (dom.photoToastBadge) {
    if (bucketSize > 1) {
      const displayIdx = Math.max(1, (pick.bucketIndex ?? 0) + 1);
      dom.photoToastBadge.textContent = `${displayIdx} of ${bucketSize}`;
      dom.photoToastBadge.hidden = false;
    } else {
      dom.photoToastBadge.hidden = true;
    }
  }
  dom.photoToast.hidden = false;
  positionPhotoToast({ force: true });
  requestAnimationFrame(() => {
    if (dom.photoToast && !dom.photoToast.hidden) {
      dom.photoToast.classList.add("is-visible");
    }
  });
  renderer?.highlightPhotoBucket(bucket.id);
  schedulePhotoToastDismiss(UNDERWAY_PHOTO_DISPLAY_MS);
}

function renderActivePhotoPins(dayId) {
  if (!renderer) return;
  if (!state.photosEnabled || !state.photoTimeline || !dayId) {
    renderer.renderPhotoBuckets([]);
    return;
  }
  const buckets = state.photoTimeline.underwayBucketsByDay.get(dayId) ?? [];
  renderer.renderPhotoBuckets(buckets, {
    onSelectBucket: (bucket) => {
      openPhotoLightbox(bucket.photos, 0);
    },
  });
}

function setPhotosEnabled(enabled, { persist = true } = {}) {
  state.photosEnabled = Boolean(enabled);
  if (dom.optPhotos) dom.optPhotos.checked = state.photosEnabled;
  if (persist) {
    try {
      localStorage.setItem(PHOTOS_STORAGE_KEY, state.photosEnabled ? "1" : "0");
    } catch {
      // Ignore storage restrictions
    }
  }
  if (!state.photosEnabled) {
    dismissPhotoToast();
    clearTitleCardPhotos();
    renderer?.renderPhotoBuckets([]);
  } else {
    const activeDayId =
      state.activeDay === "all"
        ? (state.currentAllDaysChapterId ?? state.chapters[0]?.id)
        : state.activeDay;
    renderActivePhotoPins(activeDayId);
  }
}

function maybeTriggerUnderwayPhoto(dayId, epochSeconds, photoRiders = [], legBounds = null) {
  if (!state.photosEnabled || !state.photoTimeline || !dayId || !Number.isFinite(epochSeconds)) {
    return;
  }
  const buckets = state.photoTimeline.underwayBucketsByDay.get(dayId) ?? [];
  if (buckets.length === 0) return;

  // Quietly preload the next 3 underway photo buckets ahead of the fleet so triggers pop instantly
  for (const upcoming of findUpcomingPhotoBuckets(buckets, epochSeconds, 3)) {
    for (const p of upcoming.photos) preloadPhotoUrl(p.url);
  }

  const prevDayId = state.lastPhotoDayId;
  const prevEpoch = state.lastPhotoEpoch;
  state.lastPhotoDayId = dayId;
  state.lastPhotoEpoch = epochSeconds;

  const isForwardSameDay =
    prevDayId === dayId && Number.isFinite(prevEpoch) && epochSeconds >= prevEpoch;
  if (prevDayId !== dayId) {
    state.reachedRiderPhotos.clear();
    state.lastRiderPhotoState.clear();
  }

  const ridersWithStep = photoRiders.map((r) => {
    const prev = state.lastRiderPhotoState.get(r.riderId);
    const prevValid =
      isForwardSameDay &&
      prev &&
      prev.dayId === dayId &&
      Number.isFinite(prev.epoch) &&
      Number.isFinite(r.epoch) &&
      r.epoch >= prev.epoch;
    return {
      ...r,
      prevLat: prevValid ? prev.lat : null,
      prevLon: prevValid ? prev.lon : null,
      prevEpoch: prevValid ? prev.epoch : null,
    };
  });

  // Always snapshot current per-rider photo positions/epochs so the first playing frame has exact deltas
  for (const r of photoRiders) {
    if (r?.riderId && Number.isFinite(r.lat) && Number.isFinite(r.lon)) {
      state.lastRiderPhotoState.set(r.riderId, {
        dayId,
        epoch: Number.isFinite(r.epoch) ? r.epoch : epochSeconds,
        lat: r.lat,
        lon: r.lon,
      });
    }
  }

  if (!state.playing || state.titleCardActive) return;
  if (!isForwardSameDay) return;

  const toastActive = Boolean(dom.photoToast && !dom.photoToast.hidden);
  const knownRiderNames = (state.catalog?.riders || []).map((r) => r.name);
  const match = findTriggeredPhotoMatch(buckets, {
    activeRiders: ridersWithStep,
    knownRiderNames,
    prevEpoch,
    nextEpoch: epochSeconds,
    shownBucketIds: state.shownPhotoBuckets,
    shownPhotoIds: state.shownPhotoIds,
    triggeredRiderBuckets: state.triggeredRiderBuckets,
    reachedRiderPhotos: state.reachedRiderPhotos,
    legBounds,
    toastActive,
  });
  if (!match) return;
  const triggered = match.bucket;

  const now = performance.now();
  // Avoid rapid photo strobing during extreme 2000x-5000x playback (without permanently swallowing the cluster)
  if (toastActive && now - state.lastAutoPhotoAt < UNDERWAY_PHOTO_COOLDOWN_MS) {
    return;
  }
  const pick = pickRandomPhotoFromBucket(triggered, Math.random, {
    excludePhotoIds: state.shownPhotoIds,
    eligiblePhotoIds: match.eligiblePhotoIds,
    riderFirstName: match.riderFirstName,
    knownRiderFirstNames: match.knownRiderFirstNames,
  });
  if (!pick) return;

  state.shownPhotoBuckets.add(triggered.id);
  state.shownPhotoIds.add(pick.photo.id);
  markBucketWitnessedByNearbyRiders(
    triggered,
    ridersWithStep,
    state.triggeredRiderBuckets,
    undefined,
    {
      matchedRiderId: match.rider?.riderId ?? null,
      matchedRiderFirstName: match.riderFirstName,
      shownPhotoIds: state.shownPhotoIds,
      knownRiderFirstNames: match.knownRiderFirstNames,
    },
  );
  showUnderwayPhotoToast(triggered, pick);
}

function clearTitleCardPhotos() {
  for (const tid of state.titleCardPhotoTimers) clearTimeout(tid);
  state.titleCardPhotoTimers = [];
  dom.titleCardPhotosA?.replaceChildren();
  dom.titleCardPhotosB?.replaceChildren();
  dom.dayTitleCard?.classList.remove("has-camp-photos");
  if (dom.dayTitleCard) delete dom.dayTitleCard.dataset.campDensity;
}

function renderLightboxCurrent() {
  const photo = state.lightboxList[state.lightboxIndex];
  if (!photo || !dom.photoLightbox) return;
  const timeText = formatPacificClock(photo.epoch, true);
  const phaseTag =
    photo.phase === "camp" ? "Camp" : photo.phase === "launch" ? "Launch" : "Underway";
  if (dom.lightboxImg) {
    dom.lightboxImg.src = photo.url;
    dom.lightboxImg.alt = `Day ${photo.dayNumber} ${phaseTag.toLowerCase()} photo at ${timeText}`;
  }
  if (dom.lightboxTitle) {
    dom.lightboxTitle.textContent = `Day ${photo.dayNumber} · ${phaseTag} · ${timeText}`;
  }
  if (dom.lightboxSub) {
    const countText =
      state.lightboxList.length > 1
        ? `Photo ${state.lightboxIndex + 1} of ${state.lightboxList.length}`
        : "";
    const ownerText = photo.ownerName ? `Photo by ${photo.ownerName}` : "";
    dom.lightboxSub.textContent = [countText, ownerText].filter(Boolean).join(" · ");
  }
  const hasMultiple = state.lightboxList.length > 1;
  if (dom.lightboxPrev) dom.lightboxPrev.hidden = !hasMultiple;
  if (dom.lightboxNext) dom.lightboxNext.hidden = !hasMultiple;
}

function openPhotoLightbox(photos, startIndex = 0) {
  if (!dom.photoLightbox || !Array.isArray(photos) || photos.length === 0) return;
  state.wasPlayingBeforeLightbox = state.playing && !state.titleCardActive;
  if (state.playing && !state.titleCardActive) {
    // Pause animation loop cleanly without dismissing an open Day Title Card
    state.playing = false;
    if (state.frameId) cancelAnimationFrame(state.frameId);
    state.frameId = 0;
    state.lastFrameAt = null;
    dom.btnPlay.textContent = "Play";
  }
  if (state.titleCardActive && state.titleCardTimer) {
    clearTimeout(state.titleCardTimer);
    state.titleCardTimer = 0;
  }
  dismissPhotoToast();
  state.lightboxList = photos;
  state.lightboxIndex = Math.max(0, Math.min(photos.length - 1, startIndex));
  renderLightboxCurrent();
  dom.photoLightbox.hidden = false;
  requestAnimationFrame(() => {
    dom.photoLightbox?.classList.add("is-open");
    dom.lightboxClose?.focus();
  });
}

function closePhotoLightbox() {
  if (!dom.photoLightbox || dom.photoLightbox.hidden) return;
  dom.photoLightbox.classList.remove("is-open");
  dom.photoLightbox.hidden = true;
  if (state.titleCardActive && !state.titleCardWaitForClick && !state.titleCardTimer) {
    state.titleCardTimer = setTimeout(() => {
      state.titleCardTimer = 0;
      dismissDayTitleCard({ resume: state.playing, immediate: false });
    }, OPENING_TITLE_CARD_MS);
  } else if (state.wasPlayingBeforeLightbox) {
    state.wasPlayingBeforeLightbox = false;
    play();
  }
}

function stepLightbox(delta) {
  if (!state.lightboxList || state.lightboxList.length <= 1) return;
  const n = state.lightboxList.length;
  state.lightboxIndex = (state.lightboxIndex + delta + n) % n;
  renderLightboxCurrent();
}

function dismissDayTitleCard({ resume = false, immediate = false } = {}) {
  if (state.titleCardTimer) {
    clearTimeout(state.titleCardTimer);
    state.titleCardTimer = 0;
  }
  if (state.titleCardFadeTimer) {
    clearTimeout(state.titleCardFadeTimer);
    state.titleCardFadeTimer = 0;
  }
  clearTitleCardPhotos();
  const wasActive = state.titleCardActive;
  state.titleCardActive = false;

  if (dom.dayTitleCard) {
    dom.dayTitleCard.classList.remove("is-visible");
    if (immediate || !wasActive) {
      dom.dayTitleCard.hidden = true;
    } else {
      state.titleCardFadeTimer = setTimeout(() => {
        state.titleCardFadeTimer = 0;
        if (!state.titleCardActive && dom.dayTitleCard) {
          dom.dayTitleCard.hidden = true;
        }
      }, 240);
    }
  }

  if (resume && state.playing && !state.frameId) {
    state.lastFrameAt = null;
    state.frameId = requestAnimationFrame(onAnimationFrame);
  }
}

function showDayTitleCard(dayMeta, { durationMs = INTER_DAY_TITLE_CARD_MS } = {}) {
  if (!dom.dayTitleCard || !dayMeta || !state.dayTitlesEnabled) return false;
  if (state.frameId) {
    cancelAnimationFrame(state.frameId);
    state.frameId = 0;
  }
  if (state.titleCardTimer) {
    clearTimeout(state.titleCardTimer);
    state.titleCardTimer = 0;
  }
  if (state.titleCardFadeTimer) {
    clearTimeout(state.titleCardFadeTimer);
    state.titleCardFadeTimer = 0;
  }

  const fromStop = state.stopsById.get(dayMeta.fromStop);
  const toStop = state.stopsById.get(dayMeta.toStop);
  const dateLabel = formatDayTitleDate(dayMeta.id);
  const totalDays = state.catalog?.days?.length || 7;
  const routeText = `${fromStop?.shortName ?? ""} → ${toStop?.shortName ?? ""}`.trim();
  const distances = (dayMeta.riders || [])
    .map((r) => r.distanceNm)
    .filter((v) => Number.isFinite(v) && v > 0);
  const avgNm =
    distances.length > 0 ? distances.reduce((a, b) => a + b, 0) / distances.length : null;
  const metaParts = [];
  if (avgNm !== null) metaParts.push(`~${avgNm.toFixed(1)} nm`);
  if (dayMeta.riders?.length) {
    metaParts.push(`${dayMeta.riders.length} ${dayMeta.riders.length === 1 ? "sailor" : "sailors"}`);
  }

  dom.titleCardEyebrow.textContent = dateLabel
    ? `${dateLabel} · Leg ${dayMeta.dayNumber} of ${totalDays}`
    : `Leg ${dayMeta.dayNumber} of ${totalDays}`;
  dom.titleCardDay.textContent = `Day ${dayMeta.dayNumber}`;
  dom.titleCardRoute.textContent = routeText || dayMeta.label || dayMeta.id;
  dom.titleCardMeta.textContent = metaParts.join(" · ");
  if (dom.titleCardHint) {
    dom.titleCardHint.textContent = state.titleCardWaitForClick
      ? "Paused · Click or press Space to continue"
      : "Click to continue";
  }

  // Pop up an evenly balanced random mix of camp / pre-launch photos around the Day Title Card
  clearTitleCardPhotos();
  dismissPhotoToast();
  const campPhotos =
    state.photosEnabled && state.photoTimeline
      ? (state.photoTimeline.campPhotosByDay.get(dayMeta.id) ?? [])
      : [];
  const stageRect = dom.dayTitleCard?.parentElement?.getBoundingClientRect();
  const maxPolaroids = computeCampPolaroidCapacity({
    mapWidth: stageRect?.width || window.innerWidth,
    mapHeight: stageRect?.height || window.innerHeight,
    isMobile: window.innerWidth <= 760,
  });
  const displayCampPhotos = selectBalancedCampPhotos(campPhotos, maxPolaroids);
  if (campPhotos.length > displayCampPhotos.length) {
    metaParts.push(`${campPhotos.length} camp photos`);
    dom.titleCardMeta.textContent = metaParts.join(" · ");
  }
  if (displayCampPhotos.length > 0 && dom.titleCardPhotosA && dom.titleCardPhotosB) {
    dom.dayTitleCard.classList.add("has-camp-photos");
    dom.dayTitleCard.dataset.campDensity = displayCampPhotos.length <= 4 ? "sparse" : "rich";
    const tilts = [-4.5, 3.8, -2.6, 4.2, -3.5, 2.8, -4.0, 3.4, -2.2];
    const { earlier, later } = partitionCampPhotos(displayCampPhotos);
    const orderedPlacements = [
      ...earlier.map((photo) => ({ photo, host: dom.titleCardPhotosA })),
      ...later.map((photo) => ({ photo, host: dom.titleCardPhotosB })),
    ];
    orderedPlacements.forEach(({ photo, host }, idx) => {
      preloadPhotoUrl(photo.url);
      const fig = document.createElement("button");
      fig.type = "button";
      fig.className = "camp-polaroid";
      fig.style.setProperty("--tilt", `${tilts[idx % tilts.length]}deg`);
      fig.dataset.photoId = photo.id;
      fig.dataset.category = photo.cat || "other";
      fig.dataset.epoch = String(photo.epoch);
      const shortTime = formatPacificClock(photo.epoch, true).replace(/\s+[A-Z]{2,4}$/, "");
      const capText = `${photo.phase === "launch" ? "Morning" : "Camp"} · ${shortTime}`;
      fig.setAttribute("aria-label", `View ${capText} photo`);
      fig.innerHTML = `
        <img src="${photo.url}" alt="${capText}" decoding="async">
        <span class="camp-polaroid-cap">${capText}</span>
      `;
      fig.addEventListener("click", (e) => {
        e.stopPropagation();
        const fullIdx = Math.max(0, campPhotos.indexOf(photo));
        openPhotoLightbox(campPhotos, fullIdx);
      });
      host.append(fig);
      const tid = setTimeout(() => {
        fig.classList.add("is-popped");
      }, 240 + idx * CAMP_PHOTO_STAGGER_MS);
      state.titleCardPhotoTimers.push(tid);
    });
  }

  state.titleCardActive = true;
  dom.dayTitleCard.hidden = false;
  // Trigger CSS fade-in on next frame
  requestAnimationFrame(() => {
    if (state.titleCardActive && dom.dayTitleCard) {
      dom.dayTitleCard.classList.add("is-visible");
    }
  });

  if (!state.titleCardWaitForClick) {
    const effectiveMs =
      displayCampPhotos.length > 0
        ? Math.min(7800, Math.max(durationMs, 240 + displayCampPhotos.length * CAMP_PHOTO_STAGGER_MS + 2200))
        : durationMs;
    state.titleCardTimer = setTimeout(() => {
      state.titleCardTimer = 0;
      dismissDayTitleCard({ resume: state.playing, immediate: false });
    }, effectiveMs);
  }
  return true;
}

function pause() {
  state.playing = false;
  if (state.frameId) cancelAnimationFrame(state.frameId);
  state.frameId = 0;
  state.lastFrameAt = null;
  dismissDayTitleCard({ resume: false, immediate: true });
  dom.btnPlay.textContent = "Play";
}

function play() {
  if (state.playing) return;
  renderer?.cancelFollowGlide();
  const span = Math.max(1, state.rangeEnd - state.rangeStart);
  const nearEnd = state.currentTime >= state.rangeEnd - Math.max(1, span * 0.005);
  if (nearEnd) {
    state.currentTime = state.rangeStart;
    state.shownTitleCardDayId = null;
    resetPhotoTracking();
    renderFrame(performance.now(), { forceHud: true, forceFollow: state.follow });
  }
  state.playing = true;
  state.lastFrameAt = null;
  dom.btnPlay.textContent = "Pause";

  // Show opening day title card when starting from the beginning of a leg/voyage
  const nearStart = state.currentTime <= state.rangeStart + Math.max(1, span * 0.005);
  if (state.dayTitlesEnabled && nearStart && state.catalog) {
    const startDayId = state.activeDay === "all" ? state.chapters[0]?.id : state.activeDay;
    if (startDayId && state.shownTitleCardDayId !== startDayId) {
      const dayMeta = state.catalog.days.find((d) => d.id === startDayId);
      if (dayMeta) {
        state.shownTitleCardDayId = startDayId;
        renderFrame(performance.now(), { forceHud: true });
        if (showDayTitleCard(dayMeta, { durationMs: OPENING_TITLE_CARD_MS })) {
          return;
        }
      }
    }
  }

  state.frameId = requestAnimationFrame(onAnimationFrame);
}

function togglePlay() {
  if (state.playing) pause();
  else play();
}

function onAnimationFrame(now) {
  if (!state.playing || state.titleCardActive) return;
  const rawDt = state.lastFrameAt === null ? 0 : (now - state.lastFrameAt) / 1000;
  state.lastFrameAt = now;
  const dt = Math.min(MAX_FRAME_DELTA_SECONDS, Math.max(0, rawDt));

  const nextTime = Math.min(state.rangeEnd, state.currentTime + dt * state.speed);

  // Brief pause + title card when crossing into the next day during All-Days playback
  if (state.activeDay === "all" && state.dayTitlesEnabled && state.chapters.length > 1) {
    const prevLoc = findChapterAtTime(state.chapters, state.currentTime);
    const nextLoc = findChapterAtTime(state.chapters, nextTime);
    if (
      prevLoc &&
      nextLoc &&
      nextLoc.chapter.id !== prevLoc.chapter.id &&
      state.shownTitleCardDayId !== nextLoc.chapter.id
    ) {
      state.currentTime = nextLoc.chapter.timelineStart;
      state.shownTitleCardDayId = nextLoc.chapter.id;
      renderFrame(now, { forceHud: true, dtSeconds: dt });
      const dayMeta = state.catalog?.days.find((d) => d.id === nextLoc.chapter.id);
      if (dayMeta && showDayTitleCard(dayMeta, { durationMs: INTER_DAY_TITLE_CARD_MS })) {
        return;
      }
    }
  }

  state.currentTime = nextTime;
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
  const hrEntries = [];
  const closeupEntries = [];
  const activePositions = [];
  const photoRiders = [];
  const leadPositions = [];
  const fallbackPositions = [];
  const lookaheadSec = state.playing ? Math.min(900, state.speed * 0.35) : 0;
  const speedWindowSeconds = computeSpeedAverageWindowSeconds(state.speed);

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
      renderActivePhotoPins(chapter.id);
      // Preload next day's camp photos so inter-day title card Polaroids pop in instantly
      const nextCh = state.chapters[chapterIndex + 1];
      if (nextCh && state.photosEnabled && state.photoTimeline) {
        for (const p of state.photoTimeline.campPhotosByDay.get(nextCh.id) ?? []) {
          preloadPhotoUrl(p.url);
        }
      }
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
          if (!decoded && isVisible && state.closeupEnabled && rider.id === "Troy_V") {
            closeupEntries.push({
              rider,
              working: true,
              workMood: getTroyWorkMood(now),
            });
          }
          continue;
        }
        const trackState = findTrackState(decoded, epochSeconds, { speedWindowSeconds });
        const windFlowDeg = trackState
          ? sampleWindFlowForPoint(epochSeconds, trackState.lat, trackState.lon)
          : null;
        if (trackState) {
          trackState.forcedPaddling = isForcedPaddling(chapter.id, rider.id, epochSeconds);
          trackState.paddlingDurationSec = trackState.forcedPaddling
            ? SUSTAINED_ANIMATION_MIN_SECONDS
            : isPaddlingState(trackState, windFlowDeg)
              ? computePaddlingRunSeconds(decoded, trackState, windFlowDeg, undefined, speedWindowSeconds)
              : 0;
        }
        renderer.updateActiveRiderFrame(rider, decoded, trackState, { visible: true, windFlowDeg });
        if (trackState) {
          const progress = computeLegProgress(trackState.lat, trackState.lon, fromStop, toStop);
          fallbackPositions.push([trackState.lat, trackState.lon]);
          photoRiders.push({
            riderId: rider.id,
            name: rider.name,
            lat: trackState.lat,
            lon: trackState.lon,
            epoch: epochSeconds,
            started: trackState.started,
            finished: trackState.finished,
            legProgress: progress,
          });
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
            progress,
          });
          if (state.hrRiders.has(rider.id) && (decoded.hasHr || rider.hasHr)) {
            hrEntries.push({ rider, hrBpm: trackState.hrBpm });
          }
          if (state.closeupEnabled) {
            closeupEntries.push({
              rider,
              speedKt: trackState.avgSpeedKt ?? trackState.speedKt ?? 0,
              hrBpm: trackState.hrBpm,
              active: trackState.active,
              inGap: trackState.inGap,
              gapDurationSec: trackState.gapDurationSec,
              paddlingDurationSec: trackState.paddlingDurationSec,
              forcedPaddling: Boolean(trackState.forcedPaddling),
              finished: trackState.finished,
              bearingDeg: trackState.bearingDeg,
              windFlowDeg,
            });
          }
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
    updateSunDial(epochSeconds, chapter.dayNumber);
    const gaugeCoords = activePositions.length > 0 ? activePositions : fallbackPositions;
    updateWindGauge(epochSeconds, gaugeCoords);
    updateTideGauge(epochSeconds, gaugeCoords);
    maybeTriggerUnderwayPhoto(chapter.id, epochSeconds, photoRiders, { fromStop, toStop });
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
          if (!decoded && isVisible && state.closeupEnabled && rider.id === "Troy_V") {
            closeupEntries.push({
              rider,
              working: true,
              workMood: getTroyWorkMood(now),
            });
          }
          continue;
        }
        const summary = getRiderSummaryForDay(state.activeDay, rider.id);
        const targetEpoch = timelineToTrackEpoch(
          state.currentTime,
          { decoded, launchEpoch: summary?.launchEpoch },
          state.mode,
        );
        const trackState = findTrackState(decoded, targetEpoch, { speedWindowSeconds });
        const windFlowDeg = trackState
          ? sampleWindFlowForPoint(targetEpoch, trackState.lat, trackState.lon)
          : null;
        if (trackState) {
          trackState.forcedPaddling = isForcedPaddling(state.activeDay, rider.id, targetEpoch);
          trackState.paddlingDurationSec = trackState.forcedPaddling
            ? SUSTAINED_ANIMATION_MIN_SECONDS
            : isPaddlingState(trackState, windFlowDeg)
              ? computePaddlingRunSeconds(decoded, trackState, windFlowDeg, undefined, speedWindowSeconds)
              : 0;
        }
        renderer.updateActiveRiderFrame(rider, decoded, trackState, { visible: true, windFlowDeg });
        if (trackState) {
          const progress = computeLegProgress(trackState.lat, trackState.lon, fromStop, toStop);
          fallbackPositions.push([trackState.lat, trackState.lon]);
          photoRiders.push({
            riderId: rider.id,
            name: rider.name,
            lat: trackState.lat,
            lon: trackState.lon,
            epoch: targetEpoch,
            started: trackState.started,
            finished: trackState.finished,
            legProgress: progress,
          });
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
            progress,
          });
          if (state.hrRiders.has(rider.id) && (decoded.hasHr || rider.hasHr)) {
            hrEntries.push({ rider, hrBpm: trackState.hrBpm });
          }
          if (state.closeupEnabled) {
            closeupEntries.push({
              rider,
              speedKt: trackState.avgSpeedKt ?? trackState.speedKt ?? 0,
              hrBpm: trackState.hrBpm,
              active: trackState.active,
              inGap: trackState.inGap,
              gapDurationSec: trackState.gapDurationSec,
              paddlingDurationSec: trackState.paddlingDurationSec,
              forcedPaddling: Boolean(trackState.forcedPaddling),
              finished: trackState.finished,
              bearingDeg: trackState.bearingDeg,
              windFlowDeg,
            });
          }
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

    // Compute real Pacific solar epoch for the Sun Dial (even when launch departures are aligned)
    let solarEpoch = state.currentTime;
    if (state.mode === "aligned" && dayMeta) {
      const anchors = (dayMeta.riders || [])
        .filter((r) => state.visibleRiders.has(r.riderId) && Number.isFinite(r.launchEpoch))
        .map((r) => r.launchEpoch);
      const avgAnchor =
        anchors.length > 0
          ? anchors.reduce((a, b) => a + b, 0) / anchors.length
          : dayMeta.startEpoch;
      solarEpoch = avgAnchor + state.currentTime;
    }
    updateSunDial(solarEpoch, dayMeta?.dayNumber ?? null);
    const dayGaugeCoords = activePositions.length > 0 ? activePositions : fallbackPositions;
    updateWindGauge(solarEpoch, dayGaugeCoords);
    updateTideGauge(solarEpoch, dayGaugeCoords);
    maybeTriggerUnderwayPhoto(state.activeDay, solarEpoch, photoRiders, { fromStop, toStop });
  }

  // Keep rider name pills cleanly separated when riders are close together
  renderer.deoverlapRiderLabels();

  // Update per-racer heart rate gauges and Windsurfer Closeup portraits before Follow measures safe insets
  renderHeartRateGauges(dom.hrPanel, hrEntries);
  const activeCloseups = state.closeupEnabled ? closeupEntries : [];
  renderWindsurferCloseups(dom.closeupDock, activeCloseups, {
    skyPhase: state.lastSunPhase,
    style: state.closeupStyle,
    troyMode: state.troyMode,
  });
  syncWorkMoodTimer(activeCloseups.some((e) => e.working));

  // Throttle DOM updates for the collapsible HUD when playing at 60fps
  if (!dom.hudBody.hidden && (forceHud || now - state.lastHudUpdateAt >= 200)) {
    state.lastHudUpdateAt = now;
    renderVoyageHud(dom.hudList, dom.hudEmpty, hudEntries);
  }

  const targets = activePositions.length > 0 ? activePositions : fallbackPositions;
  state.lastTargetPositions = targets;

  // Opt-in Follow camera tracks active sailors inside the unobstructed overlay safe area
  if (state.follow && (state.playing || forceFollow || scrubber?.isDragging())) {
    renderer.followPositions(targets, {
      leadPositions: activePositions.length > 0 ? leadPositions : [],
      dtSeconds,
      force: forceFollow,
      immediate: Boolean(scrubber?.isDragging()),
    });
  }

  // Keep visible underway photo popup cleanly clear of moving sailors
  if (dom.photoToast && !dom.photoToast.hidden) {
    positionPhotoToast({
      force: false,
      leadPositions: activePositions.length > 0 ? leadPositions : [],
    });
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
      // Prewarm z=9 underlay + z=10/11/12 corridor tiles across Olympia -> Port Townsend
      // so later playback days (Days 4-7) are already cached before sailors arrive.
      renderer.prewarmRouteTiles(stopCoords, [9, 10, 11, 12], 1);
    } else {
      const meta = state.catalog.days.find((d) => d.id === dayId);
      const from = state.stopsById.get(meta?.fromStop);
      const to = state.stopsById.get(meta?.toStop);
      const pts = [];
      if (from) pts.push([from.lat, from.lon]);
      if (to) pts.push([to.lat, to.lon]);
      if (pts.length > 0) renderer.prewarmRouteTiles(pts, [9, 10, 11, 12], 1);
    }
  };
  if (typeof requestIdleCallback === "function") {
    requestIdleCallback(run, { timeout: 600 });
  } else {
    setTimeout(run, 250);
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
  state.shownTitleCardDayId = null;
  state.lastSunDialKey = "";
  resetPhotoTracking();
  dismissPhotoToast();
  if (dayId === "all") state.mode = "absolute";
  if (pushHistory) setFollow(dayId === "all");

  dom.daySelect.value = dayId;
  dom.timeModeRow.hidden = dayId === "all";
  dom.timeModeSelect.value = state.mode;
  dom.riderCount.textContent = String(state.catalog.riders.length);

  const { anyApproximate } = renderRiderCards(dom.riderList, state.catalog, {
    activeDay: dayId,
    visibleRiders: state.visibleRiders,
    hrRiders: state.hrRiders,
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
    onToggleHr: (riderId, checked) => {
      if (checked) state.hrRiders.add(riderId);
      else state.hrRiders.delete(riderId);
      try {
        localStorage.setItem(HR_RIDERS_STORAGE_KEY, JSON.stringify([...state.hrRiders]));
      } catch {
        // Ignore storage restrictions
      }
      renderer?.invalidateOverlayInsets();
      renderFrame(performance.now(), { forceHud: false });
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
    renderActivePhotoPins(dayId);
    refreshTimelineBounds({ initialOffset });
    setStatus("");
  }

  dom.voyageHud.hidden = false;
  renderer.invalidateOverlayInsets();
  renderer.fitBounds(getCurrentDayBounds(), { animate: false, maxZoom: dayId === "all" ? 11 : 13 });
  scheduleRouteTilePrewarm(dayId);

  // Brief Puget Sound / leg overview establishing shot, then smooth glide into sailors when Follow is selected
  if (state.follow && !state.playing && state.lastTargetPositions.length > 0) {
    renderer.glideToFollowPositions(state.lastTargetPositions, {
      delayMs: dayId === "all" ? 650 : 400,
      durationMs: dayId === "all" ? 1650 : 1100,
    });
  }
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
    state.shownTitleCardDayId = null;
    resetPhotoTracking();
    dismissPhotoToast();
    state.currentTime =
      state.activeDay !== "all" && state.mode === "aligned"
        ? Math.max(state.rangeStart, Math.min(state.rangeEnd, 0))
        : state.rangeStart;
    renderFrame(performance.now(), { forceHud: true });
  });

  dom.photoToastClose?.addEventListener("click", (e) => {
    e.stopPropagation();
    dismissPhotoToast();
  });
  dom.photoToastBtn?.addEventListener("click", () => {
    if (!state.activeToastBucket) return;
    const photos = state.activeToastBucket.photos;
    const idx = Math.max(0, photos.indexOf(state.activeToastPhoto));
    openPhotoLightbox(photos, idx);
  });
  dom.photoToast?.addEventListener("mouseenter", () => {
    state.photoToastHovered = true;
  });
  dom.photoToast?.addEventListener("mouseleave", () => {
    state.photoToastHovered = false;
  });

  dom.lightboxClose?.addEventListener("click", closePhotoLightbox);
  dom.lightboxBackdrop?.addEventListener("click", closePhotoLightbox);
  dom.lightboxPrev?.addEventListener("click", () => stepLightbox(-1));
  dom.lightboxNext?.addEventListener("click", () => stepLightbox(1));

  dom.dayTitleCard?.addEventListener("click", () => {
    if (state.titleCardActive) {
      dismissDayTitleCard({ resume: state.playing, immediate: true });
    }
  });
  dom.dayTitleCard?.addEventListener("keydown", (e) => {
    if (state.titleCardActive && (e.key === "Enter" || e.key === " " || e.key === "Escape")) {
      e.preventDefault();
      dismissDayTitleCard({ resume: state.playing, immediate: true });
    }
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
    setFollow(!state.follow, { syncCamera: true, smooth: true });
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
    if (dom.photoLightbox && !dom.photoLightbox.hidden) {
      if (e.key === "Escape") {
        e.preventDefault();
        closePhotoLightbox();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        stepLightbox(-1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        stepLightbox(1);
      }
      return;
    }
    const tag = e.target?.tagName;
    if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || tag === "BUTTON") return;
    if (e.key === " ") {
      e.preventDefault();
      if (state.titleCardActive) {
        dismissDayTitleCard({ resume: state.playing, immediate: true });
      } else if (!dom.btnPlay.disabled) {
        togglePlay();
      }
    } else if (e.key === "Escape" && state.titleCardActive) {
      e.preventDefault();
      dismissDayTitleCard({ resume: state.playing, immediate: true });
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

  dom.iconTypeSelect?.addEventListener("change", () => {
    const val = dom.iconTypeSelect.value;
    state.iconType = val === "dot" || val === "lets-be-real" ? val : "windsurfer";
    renderer?.setIconType(state.iconType);
    try {
      localStorage.setItem(ICON_TYPE_STORAGE_KEY, state.iconType);
    } catch {
      // Ignore storage restrictions
    }
  });

  dom.optFullRoute.addEventListener("change", () => {
    state.fullRouteEnabled = dom.optFullRoute.checked;
    renderer?.setShowFullRoutes(state.fullRouteEnabled);
    try {
      localStorage.setItem(FULL_ROUTE_STORAGE_KEY, state.fullRouteEnabled ? "1" : "0");
    } catch {
      // Ignore storage restrictions
    }
    if (state.activeDay === "all") {
      const loc = findChapterAtTime(state.chapters, state.currentTime);
      if (loc) updateAllDaysBackgroundRoutes(loc.index);
    }
  });

  dom.optPinNames.addEventListener("change", () => {
    state.pinNamesEnabled = dom.optPinNames.checked;
    renderer?.setPinNames(state.pinNamesEnabled);
    try {
      localStorage.setItem(PIN_NAMES_STORAGE_KEY, state.pinNamesEnabled ? "1" : "0");
    } catch {
      // Ignore storage restrictions
    }
  });

  dom.optLabelSpeed?.addEventListener("change", () => {
    state.labelSpeedEnabled = dom.optLabelSpeed.checked;
    renderer?.setShowLabelSpeed(state.labelSpeedEnabled);
    try {
      localStorage.setItem(LABEL_SPEED_STORAGE_KEY, state.labelSpeedEnabled ? "1" : "0");
    } catch {
      // Ignore storage restrictions
    }
  });

  dom.optSunDial?.addEventListener("change", () => {
    setSunDialEnabled(dom.optSunDial.checked);
    renderer?.invalidateOverlayInsets();
  });

  dom.optWindGauge?.addEventListener("change", () => {
    setWindOverlayEnabled(dom.optWindGauge.checked);
    renderer?.invalidateOverlayInsets();
  });

  dom.optTideGauge?.addEventListener("change", () => {
    setTideOverlayEnabled(dom.optTideGauge.checked);
    renderer?.invalidateOverlayInsets();
  });

  dom.optDayTitles?.addEventListener("change", () => {
    setDayTitlesEnabled(dom.optDayTitles.checked);
  });

  dom.optTitleCardWait?.addEventListener("change", () => {
    setTitleCardWaitForClick(dom.optTitleCardWait.checked);
  });

  dom.optPhotos?.addEventListener("change", () => {
    setPhotosEnabled(dom.optPhotos.checked);
  });

  dom.optCloseup?.addEventListener("change", () => {
    setCloseupEnabled(dom.optCloseup.checked);
  });

  dom.closeupStyleSelect?.addEventListener("change", () => {
    setCloseupStyle(dom.closeupStyleSelect.value);
  });

  dom.optTroyMode?.addEventListener("change", () => {
    setTroyMode(dom.optTroyMode.checked);
  });

  dom.hudToggle.addEventListener("click", () => {
    const open = dom.hudBody.hidden;
    dom.hudBody.hidden = !open;
    dom.hudToggle.setAttribute("aria-expanded", String(open));
    dom.hudToggle.textContent = open ? "−" : "+";
    renderer?.invalidateOverlayInsets();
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

  // Prevent browser form-history restoration (soft reload / bfcache) from desyncing checkboxes from live state
  window.addEventListener("pageshow", () => {
    syncControlsFromState();
  });
}

async function init() {
  try {
    const savedTheme = localStorage.getItem(THEME_STORAGE_KEY);
    if (savedTheme === "light" || savedTheme === "dark") applyTheme(savedTheme);
    const legacyStory = localStorage.getItem(LEGACY_STORY_STORAGE_KEY);
    const savedSun = localStorage.getItem(SUN_DIAL_STORAGE_KEY);
    if (savedSun === "0" || (savedSun === null && legacyStory === "0")) state.sunDialEnabled = false;
    const savedTitles = localStorage.getItem(DAY_TITLES_STORAGE_KEY);
    if (savedTitles === "0" || (savedTitles === null && legacyStory === "0")) state.dayTitlesEnabled = false;
    const savedTitleWait = localStorage.getItem(TITLE_CARD_WAIT_STORAGE_KEY);
    if (savedTitleWait === "0") state.titleCardWaitForClick = false;
    const savedPhotos = localStorage.getItem(PHOTOS_STORAGE_KEY);
    if (savedPhotos === "0") state.photosEnabled = false;
    const savedWind = localStorage.getItem(WIND_OVERLAY_STORAGE_KEY);
    if (savedWind === "0") state.windOverlayEnabled = false;
    const savedTide = localStorage.getItem(TIDE_OVERLAY_STORAGE_KEY);
    if (savedTide === "0") state.tideOverlayEnabled = false;
    const savedCloseup = localStorage.getItem(CLOSEUP_STORAGE_KEY);
    if (savedCloseup === "0") state.closeupEnabled = false;
    const savedCloseupStyle = localStorage.getItem(CLOSEUP_STYLE_STORAGE_KEY);
    if (
      savedCloseupStyle === "action" ||
      savedCloseupStyle === "action-real" ||
      savedCloseupStyle === "portrait"
    ) {
      state.closeupStyle = savedCloseupStyle;
    }
    const savedTroyMode = localStorage.getItem(TROY_MODE_STORAGE_KEY);
    if (savedTroyMode === "0") state.troyMode = false;
    const savedIcon = localStorage.getItem(ICON_TYPE_STORAGE_KEY);
    if (savedIcon === "dot" || savedIcon === "windsurfer" || savedIcon === "lets-be-real") {
      state.iconType = savedIcon;
    }
    const savedFullRoute = localStorage.getItem(FULL_ROUTE_STORAGE_KEY);
    if (savedFullRoute === "1") state.fullRouteEnabled = true;
    const savedPinNames = localStorage.getItem(PIN_NAMES_STORAGE_KEY);
    if (savedPinNames === "0") state.pinNamesEnabled = false;
    const savedLabelSpeed = localStorage.getItem(LABEL_SPEED_STORAGE_KEY);
    if (savedLabelSpeed === "0") state.labelSpeedEnabled = false;
    const savedHr = localStorage.getItem(HR_RIDERS_STORAGE_KEY);
    if (savedHr) {
      const parsedHr = JSON.parse(savedHr);
      if (Array.isArray(parsedHr)) state.hrRiders = new Set(parsedHr.filter((x) => typeof x === "string"));
    }
  } catch {
    // Default dark theme & enabled overlays
  }
  syncControlsFromState();

  scrubber = createTimelineScrubber(
    dom.scrubberTrack,
    dom.scrubberFill,
    dom.scrubberThumb,
    dom.scrubberChapters,
    {
      onScrubStart: () => {
        renderer?.cancelFollowGlide();
        state.wasPlayingBeforeScrub = state.playing;
        state.shownTitleCardDayId = null;
        resetPhotoTracking();
        dismissPhotoToast();
        if (state.playing) pause();
        else dismissDayTitleCard({ resume: false, immediate: true });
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
    requestAnimationFrame(() => {
      renderer?.invalidateSize();
      if (dom.photoToast && !dom.photoToast.hidden) positionPhotoToast({ force: true });
    });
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
    renderer.map.on("moveend zoomend", () => {
      if (dom.photoToast && !dom.photoToast.hidden) {
        positionPhotoToast({ force: false });
      }
    });
    renderer.setShowFullRoutes(state.fullRouteEnabled);
    renderer.setPinNames(state.pinNamesEnabled);
    renderer.setIconType(state.iconType);
    renderer.setShowLabelSpeed(state.labelSpeedEnabled);
    syncControlsFromState();
    setFollow(state.follow);
    // Expose lightweight read-only debug hooks for automated browser tests
    window.__salishDebug = {
      getMapCenter: () => {
        const c = renderer.map.getCenter();
        return { lat: c.lat, lon: c.lng, zoom: renderer.map.getZoom() };
      },
      getSafeInsets: () => renderer.getSafeInsets({ forceMeasure: true }),
      renderHrSample: (entries) => renderHeartRateGauges(dom.hrPanel, entries),
      renderCloseupSample: (entries, opts) => renderWindsurferCloseups(dom.closeupDock, entries, opts),
      isFollowing: () => state.follow,
      isFollowGlideActive: () => renderer.isFollowGlideActive(),
      isTitleCardActive: () => state.titleCardActive,
      showUnderwayPhotoSample: (dayId = "2026-07-19", bucketIdx = 0) => {
        const buckets = state.photoTimeline?.underwayBucketsByDay?.get(dayId) ?? [];
        const b = buckets[bucketIdx];
        if (!b) return null;
        const pick = pickRandomPhotoFromBucket(b, () => 0);
        showUnderwayPhotoToast(b, pick);
        return { bucketId: b.id, count: b.photos.length, url: pick.photo.url };
      },
      showDayCardSample: (dayId = "2026-07-21") => {
        const meta = state.catalog?.days?.find((d) => d.id === dayId);
        if (!meta) return false;
        return showDayTitleCard(meta, { durationMs: 12000 });
      },
      getPhotoStats: () => ({
        loaded: Boolean(state.photoTimeline),
        totalPhotos: state.photoTimeline?.allPhotos?.length ?? 0,
        underwayDays: state.photoTimeline?.underwayBucketsByDay?.size ?? 0,
      }),
    };

    // Kick off historical Puget Sound wind, tidal current, and trip photo manifest fetches concurrently
    const windPromise = loader.loadWind(catalog).then((bundle) => {
      if (!bundle) return;
      state.windBundle = bundle;
      state.lastWindKey = "";
      renderFrame(performance.now(), { forceHud: false });
    });
    const tidesPromise = loader.loadTides(catalog).then((bundle) => {
      if (!bundle) return;
      state.tideBundle = bundle;
      state.lastTideKey = "";
      renderer?.invalidateOverlayInsets();
      renderFrame(performance.now(), { forceHud: false });
    });
    const photosPromise = loader.loadPhotos(catalog).then((timeline) => {
      if (!timeline) return;
      state.photoTimeline = timeline;
      const activeDayId =
        state.activeDay === "all"
          ? (state.currentAllDaysChapterId ?? state.chapters[0]?.id)
          : state.activeDay;
      renderActivePhotoPins(activeDayId);
      // Preload Day 1 launch/camp photos immediately
      for (const p of timeline.campPhotosByDay.get(state.chapters[0]?.id) ?? []) {
        preloadPhotoUrl(p.url);
      }
    });

    await activateView(state.activeDay, {
      pushHistory: false,
      initialOffset: initial.timeOffset,
    });
    await Promise.all([windPromise, tidesPromise, photosPromise]);
  } catch (err) {
    setStatus(err instanceof Error ? err.message : "Could not load Salish 100 tracks.");
  }
}

init();
