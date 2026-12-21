const CATALOG_URL = new URL("./catalog.json", document.baseURI);
let trackManifestUrl = null;
let viewSelection = null;
let urlSpecifiesView = false;
const TRACK_COLORS = [
  "#59d5ff",
  "#ffcb5b",
  "#ff7297",
  "#9d8aff",
  "#7ee089",
  "#ff9864",
  "#f500f5",
  "#00f500",
  "#f53100",
  "#b4da1b",
  "#f500a3",
  "#1bdac7",
  "#009bf5",
  "#ff2954",
  "#ed6eed",
  "#00f572",
  "#9d5cff",
  "#f58b00",
  "#f5d400",
  "#6eda1b",
];

// The Formula Discipline will be included in the Windsurf filter.
// I'm adding special internal handling so Troy feels special
const DISCIPLINES = ["Windsurf", "Windfoil", "Wingfoil", "Formula"];

const TILE_URL =
  "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";
const TILE_ATTRIBUTION =
  "Tiles &copy; Esri — Source: Esri, Vantor, Earthstar Geographics, and the GIS User Community";
const TILE_PREFETCH_MARGIN_PX = 256;
const EARTH_RADIUS_METERS = 6_371_000;
const GPS_SPIKE_MAX_SPEED_METERS_PER_SECOND = 30;
const GPS_SPIKE_RETURN_DISTANCE_METERS = 100;
const GPS_SPIKE_MIN_EXCURSION_METERS = 500;
const GPS_SPIKE_LOOKAHEAD_POINTS = 60;
const MIN_FINISH_AFTER_SYNC_SECONDS = 30 * 60;
const ALL_DAYS_CAMERA_MAX_ZOOM = 15;
const ALL_DAYS_CAMERA_MARGIN = 0.15;
const MIN_PLAYBACK_SPEED = 1;
const PLAYBACK_SPEED_DEFAULT_STEP = 0.25;
const PLAYBACK_SPEED_SLIDER_STEPS = 1000;
const PLAYBACK_SPEED_SLIDER_EASING = 3;
const clockFormatter = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  timeZone: "America/Los_Angeles",
  timeZoneName: "short",
});

const map = L.map("map", { preferCanvas: true });
L.tileLayer(TILE_URL, {
  attribution: TILE_ATTRIBUTION,
  maxZoom: 19,
  keepBuffer: 3,
  updateWhenIdle: false,
  updateWhenZooming: true,
}).addTo(map);
let tilePrefetchMap = null;

function updateTilePrefetchMap(center = map.getCenter(), zoom = map.getZoom()) {
  const visibleSize = map.getSize();
  if (visibleSize.x <= 0 || visibleSize.y <= 0) return;

  const width = visibleSize.x + TILE_PREFETCH_MARGIN_PX * 2;
  const height = visibleSize.y + TILE_PREFETCH_MARGIN_PX * 2;
  let created = false;
  if (!tilePrefetchMap) {
    const container = document.createElement("div");
    container.setAttribute("aria-hidden", "true");
    Object.assign(container.style, {
      position: "fixed",
      left: "-10000px",
      top: "0",
      width: `${width}px`,
      height: `${height}px`,
      visibility: "hidden",
      pointerEvents: "none",
    });
    document.body.append(container);
    tilePrefetchMap = L.map(container, {
      attributionControl: false,
      boxZoom: false,
      doubleClickZoom: false,
      dragging: false,
      keyboard: false,
      scrollWheelZoom: false,
      touchZoom: false,
      zoomControl: false,
    });
    L.tileLayer(TILE_URL, { maxZoom: 19, keepBuffer: 3 }).addTo(tilePrefetchMap);
    created = true;
  }

  const container = tilePrefetchMap.getContainer();
  const resized = container.clientWidth !== width || container.clientHeight !== height;
  if (resized) {
    container.style.width = `${width}px`;
    container.style.height = `${height}px`;
    tilePrefetchMap.invalidateSize({ pan: false });
  }

  if (
    created ||
    tilePrefetchMap.getZoom() !== zoom ||
    !tilePrefetchMap.getCenter().equals(center)
  ) {
    tilePrefetchMap.setView(center, zoom, { animate: false });
  }
}

map.on("moveend zoomend", () => {
  if (isAllDaysMode()) updateTilePrefetchMap();
});
const markerRenderer = L.svg({ pane: "markerPane" });

const ui = {
  mapArea: document.querySelector(".map-area"),
  eventDateControl: document.querySelector("#event-date-control"),
  eventDate: document.querySelector("#event-date"),
  racer: document.querySelector("#racer"),
  clock: document.querySelector("#clock"),
  elapsed: document.querySelector("#elapsed"),
  mode: document.querySelector("#time-mode"),
  modeControl: document.querySelector(".mode-control"),
  play: document.querySelector("#play-toggle"),
  reset: document.querySelector("#reset"),
  showFullTrack: document.querySelector("#show-full-track"),
  pinNames: document.querySelector("#pin-names"),
  leaderboard: document.querySelector("#leaderboard"),
  leaderboardCollapse: document.querySelector("#leaderboard-collapse"),
  leaderboardContent: document.querySelector("#leaderboard-content"),
  leaderboardList: document.querySelector("#leaderboard-list"),
  leaderboardEmpty: document.querySelector("#leaderboard-empty"),
  gpsSpikeCorrection: document.querySelector("#gps-spike-correction"),
  seek: document.querySelector("#seek"),
  speed: document.querySelector("#speed"),
  speedValue: document.querySelector("#speed-value"),
  speedMax: document.querySelector("#speed-max"),
  advancedSettings: document.querySelector("#advanced-settings"),
  syncLineControls: document.querySelector("#sync-line-controls"),
  syncPositionMarker: document.querySelector("#sync-position-marker"),
  drawSyncLine: document.querySelector("#draw-sync-line"),
  resetSyncLine: document.querySelector("#reset-sync-line"),
  status: document.querySelector("#status"),
  trackCount: document.querySelector("#track-count"),
  toggleTrackDetails: document.querySelector("#toggle-track-details"),
  disciplineFilters: document.querySelector("#discipline-filters"),
  trackList: document.querySelector("#track-list"),
};

const tracks = [];
const DEFAULT_MODE = "relative";
let mode = DEFAULT_MODE;
let rangeStart = 0;
let rangeEnd = 0;
let currentTime = 0;
let playing = false;
let playbackSpeedMax = 5000;
let frameId = 0;
let lastFrameAt = null;
let lastClockSecond = null;
let lastClockMode = null;
let lastLeaderboardSignature = null;
let cameraFitInProgress = false;
let allDaysTimelineEvents = [];
let triangulationContext = null;
let syncLine = null;
let defaultSyncLine = null;
let shareStateReady = false;
let syncLineLayer = null;
const syncLineHandles = [];
let drawingSyncLine = false;
let pendingSyncLinePoints = [];
let syncLineStartMarker = null;
let syncLinePreviewMarker = null;
let pendingSyncLinePreviewPoint = null;

function isAllDaysMode() {
  return viewSelection?.kind === "all";
}

function getCurrentAllDaysEvent() {
  return allDaysTimelineEvents.find(
    (event, index) =>
      currentTime >= event.timelineStart &&
      (currentTime < event.timelineEnd ||
        (index === allDaysTimelineEvents.length - 1 && currentTime <= event.timelineEnd)),
  );
}

function isTrackInCurrentDay(track) {
  return !isAllDaysMode() || getCurrentAllDaysEvent()?.id === track.eventId;
}

function formatDuration(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const remainder = total % 60;
  return [hours, minutes, remainder].map((part) => String(part).padStart(2, "0")).join(":");
}

function formatRelativeTime(seconds) {
  const total = Math.floor(Math.abs(seconds));
  const sign = seconds < 0 && total > 0 ? "-" : "";
  return `${sign}${formatDuration(total)}`;
}

function formatClock(epochSeconds) {
  return clockFormatter.format(new Date(epochSeconds * 1000));
}

function participantDotBackground(track) {
  return track.secondaryColor
    ? `linear-gradient(135deg, ${track.color} 50%, ${track.secondaryColor} 50%)`
    : track.color;
}

function participantDotBorderColor(track) {
  return track.color === "#ffffff" ? "#26383c" : "#ffffff";
}

function participantMarkerIcon(track) {
  const dot = document.createElement("span");
  dot.className = "participant-map-dot";
  dot.style.background = participantDotBackground(track);
  dot.style.borderColor = participantDotBorderColor(track);
  return L.divIcon({
    className: "participant-marker-icon",
    html: dot,
    iconSize: [16, 16],
    iconAnchor: [8, 8],
  });
}

function distanceMeters(first, second) {
  const radians = (degrees) => (degrees * Math.PI) / 180;
  const latitudeDelta = radians(second.lat - first.lat);
  const longitudeDelta = radians(second.lon - first.lon);
  const latitude1 = radians(first.lat);
  const latitude2 = radians(second.lat);
  const a =
    Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(latitude1) * Math.cos(latitude2) * Math.sin(longitudeDelta / 2) ** 2;
  return 2 * EARTH_RADIUS_METERS * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function detectGpsDropouts(points, nominalSampleSeconds) {
  const holds = [];
  for (let index = 1; index < points.length - 1; index += 1) {
    const previous = points[index - 1];
    const point = points[index];
    const intervalSeconds =
      previous.timestamp !== null && point.timestamp !== null
        ? point.timestamp - previous.timestamp
        : nominalSampleSeconds;
    if (!Number.isFinite(intervalSeconds) || intervalSeconds <= 0) continue;
    if (distanceMeters(previous, point) / intervalSeconds <= GPS_SPIKE_MAX_SPEED_METERS_PER_SECOND) {
      continue;
    }

    const startIndex = index - 1;
    let maximumDeviation = 0;
    let endIndex = -1;
    const lookaheadEnd = Math.min(points.length - 1, index + GPS_SPIKE_LOOKAHEAD_POINTS);
    for (let candidate = index; candidate <= lookaheadEnd; candidate += 1) {
      const deviation = distanceMeters(points[startIndex], points[candidate]);
      maximumDeviation = Math.max(maximumDeviation, deviation);
      if (
        candidate > index &&
        maximumDeviation >= GPS_SPIKE_MIN_EXCURSION_METERS &&
        deviation <= GPS_SPIKE_RETURN_DISTANCE_METERS
      ) {
        endIndex = candidate;
        break;
      }
    }
    if (endIndex < 0) continue;

    const anchor = points[startIndex];
    for (let corrected = startIndex + 1; corrected < endIndex; corrected += 1) {
      points[corrected].lat = anchor.lat;
      points[corrected].lon = anchor.lon;
    }
    const durationSeconds =
      previous.timestamp !== null && points[endIndex].timestamp !== null
        ? points[endIndex].timestamp - anchor.timestamp
        : (endIndex - startIndex) * nominalSampleSeconds;
    if (Number.isFinite(durationSeconds) && durationSeconds > 0) {
      holds.push({ startIndex, endIndex, durationSeconds });
    }
    index = endIndex;
  }
  return holds;
}

function parseGpx(xmlText) {
  const documentXml = new DOMParser().parseFromString(xmlText, "application/xml");
  if (documentXml.querySelector("parsererror")) {
    throw new Error("The file is not valid XML.");
  }

  const pointElements = [...documentXml.getElementsByTagNameNS("*", "trkpt")];
  if (pointElements.length < 2) {
    throw new Error("The GPX file must contain at least two track points.");
  }

  const points = pointElements.map((element) => {
    const lat = Number(element.getAttribute("lat"));
    const lon = Number(element.getAttribute("lon"));
    if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lon) || lon < -180 || lon > 180) {
      throw new Error("The GPX file contains an invalid latitude or longitude.");
    }

    const timeElement = [...element.children].find((child) => child.localName === "time");
    const timestamp = timeElement ? Date.parse(timeElement.textContent) / 1000 : null;
    if (timeElement && !Number.isFinite(timestamp)) {
      throw new Error("The GPX file contains an invalid timestamp.");
    }

    return { lat, lon, timestamp };
  });

  const timestampCount = points.filter((point) => point.timestamp !== null).length;
  if (timestampCount > 0 && timestampCount !== points.length) {
    throw new Error("Only some track points have timestamps. Export a complete timed GPX or use a file with no timestamps.");
  }

  if (timestampCount === points.length) {
    for (let index = 1; index < points.length; index += 1) {
      if (points[index].timestamp < points[index - 1].timestamp) {
        throw new Error("Track timestamps must be in chronological order.");
      }
    }
    if (points[points.length - 1].timestamp <= points[0].timestamp) {
      throw new Error("Track timestamps must span a positive duration.");
    }
  }

  return { points, hasTimestamps: timestampCount === points.length };
}

function isAllowedTrackFileReference(file) {
  if (typeof file !== "string" || !file.toLowerCase().endsWith(".gpx")) return false;
  if (file.includes("\\") || file.startsWith("/")) return false;
  if (!file.includes("/")) return !file.includes("..");
  return /^\.\.\/\.\.\/by-date\/\d{4}-\d{2}-\d{2}\/[^/]+\.gpx$/i.test(file);
}

async function loadCatalog() {
  const response = await fetch(CATALOG_URL);
  if (!response.ok) throw new Error(`Could not load event catalog (${response.status} ${response.statusText}).`);

  const catalog = await response.json();
  if (!catalog || !Array.isArray(catalog.dates) || catalog.dates.length === 0) {
    throw new Error("catalog.json must contain a non-empty dates array.");
  }
  if (!Array.isArray(catalog.racers)) {
    throw new Error("catalog.json must contain a racers array.");
  }
  return catalog;
}

function resolveViewSelection(catalog) {
  const params = new URLSearchParams(window.location.search);
  const warnings = [];
  const fallbackDateId = catalog.dates[0].id;
  const racerParam = params.get("racer");
  const dateParam = params.get("date");
  const validRacer = catalog.racers.some((entry) => entry.id === racerParam);
  const validDate = catalog.dates.some((entry) => entry.id === dateParam);
  const allDaysSelected = dateParam === "all";

  if (params.has("racer") && params.has("date")) {
    warnings.push("Only one of date or racer can be used in the URL; using racer.");
  }

  let kind = "date";
  let id = fallbackDateId;
  if (validRacer) {
    kind = "racer";
    id = racerParam;
  } else if (allDaysSelected) {
    kind = "all";
    id = "all";
  } else if (validDate) {
    kind = "date";
    id = dateParam;
  } else {
    if (racerParam) warnings.push("Ignored invalid racer in the URL.");
    if (dateParam) warnings.push("Ignored invalid date in the URL.");
  }

  urlSpecifiesView =
    (kind === "racer" && params.has("racer") && validRacer) ||
    (kind === "date" && params.has("date") && validDate) ||
    (kind === "all" && allDaysSelected);
  viewSelection = { kind, id };
  trackManifestUrl =
    kind === "racer"
      ? new URL(`./by-racer/${id}/tracks.json`, document.baseURI)
      : kind === "date"
        ? new URL(`./by-date/${id}/tracks.json`, document.baseURI)
        : null;

  return { warning: warnings.join(" ") };
}

function populateViewControls(catalog) {
  ui.eventDate.replaceChildren();
  const blankEventOption = document.createElement("option");
  blankEventOption.value = "";
  blankEventOption.textContent = "--";
  ui.eventDate.append(blankEventOption);
  const allDaysOption = document.createElement("option");
  allDaysOption.value = "all";
  allDaysOption.textContent = "All Days";
  ui.eventDate.append(allDaysOption);
  for (const entry of [...catalog.dates].sort((first, second) => first.id.localeCompare(second.id))) {
    const option = document.createElement("option");
    option.value = entry.id;
    option.textContent = entry.label;
    ui.eventDate.append(option);
  }

  ui.racer.replaceChildren();
  const blankRacerOption = document.createElement("option");
  blankRacerOption.value = "";
  blankRacerOption.textContent = "--";
  ui.racer.append(blankRacerOption);
  for (const entry of catalog.racers) {
    const option = document.createElement("option");
    option.value = entry.id;
    option.textContent = entry.label;
    ui.racer.append(option);
  }

  if (viewSelection.kind === "racer") {
    ui.racer.value = viewSelection.id;
    ui.eventDate.value = "";
  } else {
    ui.eventDate.value = viewSelection.id;
    ui.racer.value = "";
  }
}

function navigateWithViewParams({ date, racer }) {
  ui.mapArea.classList.remove("map-ready");
  const url = new URL(window.location.origin + window.location.pathname);
  const current = new URLSearchParams(window.location.search);
  if (current.has("sync")) url.searchParams.set("sync", current.get("sync"));
  const switchingAllDays = viewSelection.kind === "all" || date === "all";
  if (!switchingAllDays && current.has("participants")) {
    url.searchParams.set("participants", current.get("participants"));
  }
  if (racer) {
    url.searchParams.set("racer", racer);
  } else {
    if (current.has("mode")) url.searchParams.set("mode", current.get("mode"));
    if (date) url.searchParams.set("date", date);
  }
  window.location.href = url.href;
}

function bindViewControls() {
  ui.eventDate.addEventListener("change", () => {
    const selectedDate = ui.eventDate.value;
    if (
      !selectedDate ||
      (["date", "all"].includes(viewSelection.kind) && selectedDate === viewSelection.id)
    ) {
      return;
    }
    navigateWithViewParams({ date: selectedDate });
  });
  ui.racer.addEventListener("change", () => {
    const selectedRacer = ui.racer.value;
    if (!selectedRacer) {
      if (viewSelection.kind !== "racer") return;
      ui.mapArea.classList.remove("map-ready");
      window.location.href = window.location.pathname;
      return;
    }
    if (viewSelection.kind === "racer" && selectedRacer === viewSelection.id) return;
    navigateWithViewParams({ racer: selectedRacer });
  });
}

async function loadTrackManifest(manifestUrl = trackManifestUrl) {
  const response = await fetch(manifestUrl);
  if (!response.ok) throw new Error(`Could not load track manifest (${response.status} ${response.statusText}).`);

  const manifest = await response.json();
  if (!manifest || !Array.isArray(manifest.tracks) || manifest.tracks.length === 0) {
    throw new Error("The track manifest must contain a non-empty tracks array.");
  }
  if (!manifest.syncLine) {
    throw new Error("The track manifest must define a two-point syncLine.");
  }

  const parseLinePoint = (value, label) => {
    if (
      !Array.isArray(value) ||
      value.length !== 2 ||
      typeof value[0] !== "number" ||
      typeof value[1] !== "number" ||
      !Number.isFinite(value[0]) ||
      !Number.isFinite(value[1]) ||
      value[0] < -90 ||
      value[0] > 90 ||
      value[1] < -180 ||
      value[1] > 180
    ) {
      throw new Error(`syncLine.${label} must be [latitude, longitude] in the track manifest.`);
    }
    return { lat: value[0], lon: value[1] };
  };
  const parsedSyncLine = {
    start: parseLinePoint(manifest.syncLine.start, "start"),
    end: parseLinePoint(manifest.syncLine.end, "end"),
  };
  if (distanceMeters(parsedSyncLine.start, parsedSyncLine.end) < 1) {
    throw new Error("The syncLine endpoints in the track manifest must be at least one meter apart.");
  }

  const files = new Set();
  const names = new Set();
  const colors = new Set();
  const definitions = manifest.tracks.map((entry, index) => {
    if (!entry || typeof entry.name !== "string" || !entry.name.trim()) {
      throw new Error(`Track ${index + 1} needs a non-empty name in the track manifest.`);
    }
    if (!isAllowedTrackFileReference(entry.file)) {
      throw new Error(
        `Track ${entry.name} needs a GPX filename or ../../by-date/YYYY-MM-DD/name.gpx reference in the track manifest.`,
      );
    }
    const fileKey = entry.file.toLowerCase();
    const nameKey = entry.name.trim().toLowerCase();
    if (files.has(fileKey) || names.has(nameKey)) {
      throw new Error(`Track names and GPX filenames must be unique; check ${entry.name} in the track manifest.`);
    }
    files.add(fileKey);
    names.add(nameKey);

    const hasGear = entry.gear !== undefined && entry.gear !== null;
    if (hasGear && (typeof entry.gear !== "string" || !entry.gear.trim())) {
      throw new Error(`${entry.name} gear must be a non-empty string in the track manifest.`);
    }
    if (!DISCIPLINES.includes(entry.discipline)) {
      throw new Error(
        `${entry.name} discipline must be Windsurf, Windfoil, or Wingfoil in the track manifest.`,
      );
    }

    // Keep rendering resilient; CI separately requires explicit colors in the manifest.
    const hasColor = entry.color !== undefined && entry.color !== null;
    if (hasColor && (typeof entry.color !== "string" || !/^#[\da-f]{6}$/i.test(entry.color))) {
      throw new Error(`${entry.name} color must be a six-digit hex color in the track manifest.`);
    }
    const color = (hasColor ? entry.color : TRACK_COLORS[index])?.toLowerCase();
    if (!color) {
      throw new Error(`Add a unique color to ${entry.name} or extend the track color palette in app.js.`);
    }
    if (colors.has(color)) {
      throw new Error(`Track colors must be unique; check ${entry.name} in the track manifest.`);
    }
    colors.add(color);
    const hasSecondaryColor = entry.secondaryColor !== undefined && entry.secondaryColor !== null;
    if (
      hasSecondaryColor &&
      (typeof entry.secondaryColor !== "string" || !/^#[\da-f]{6}$/i.test(entry.secondaryColor))
    ) {
      throw new Error(`${entry.name} secondaryColor must be a six-digit hex color in the track manifest.`);
    }
    const secondaryColor = hasSecondaryColor ? entry.secondaryColor.toLowerCase() : null;
    if (secondaryColor === color) {
      throw new Error(`${entry.name} color and secondaryColor must be different.`);
    }

    const hasStartTime = entry.startTime !== undefined && entry.startTime !== null;
    if (hasStartTime) {
      const startHasTimezone =
        typeof entry.startTime === "string" &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(entry.startTime);
      if (!startHasTimezone || !Number.isFinite(Date.parse(entry.startTime))) {
        throw new Error(`${entry.name} startTime must be an ISO 8601 date-time with a timezone.`);
      }
    }
    if (entry.durationSeconds !== undefined && entry.durationSeconds !== null) {
      throw new Error(`${entry.name} durationSeconds must be provided inside timing.`);
    }
    const hasTiming = entry.timing !== undefined && entry.timing !== null;
    if (hasTiming && (typeof entry.timing !== "object" || Array.isArray(entry.timing))) {
      throw new Error(`${entry.name} timing must be an object.`);
    }
    let timing = null;
    if (hasTiming) {
      const hasTimingStart = entry.timing.start !== undefined && entry.timing.start !== null;
      const hasTimingDuration =
        entry.timing.durationSeconds !== undefined && entry.timing.durationSeconds !== null;
      if (!hasTimingStart || !hasTimingDuration) {
        throw new Error(`${entry.name} timing must contain both startTime and durationSeconds.`);
      }
      const timingStartHasTimezone =
        typeof entry.timing.start === "string" &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(
          entry.timing.start,
        );
      if (!timingStartHasTimezone || !Number.isFinite(Date.parse(entry.timing.start))) {
        throw new Error(`${entry.name} timing.start must be an ISO 8601 date-time with a timezone.`);
      }
      if (
        typeof entry.timing.durationSeconds !== "number" ||
        !Number.isFinite(entry.timing.durationSeconds) ||
        entry.timing.durationSeconds <= 0
      ) {
        throw new Error(`${entry.name} timing.durationSeconds must be a positive number.`);
      }
      timing = {
        start: entry.timing.start,
        durationSeconds: entry.timing.durationSeconds,
      };
    }
    if (entry.syncTime !== undefined && entry.syncTime !== null) {
      throw new Error(`${entry.name} syncTime is no longer supported; use startTime.`);
    }
    if (entry.syncAtStart !== undefined) {
      throw new Error(`${entry.name} syncAtStart is no longer supported; use startTime.`);
    }

    return {
      name: entry.name.trim(),
      file: entry.file,
      discipline: entry.discipline,
      gear: hasGear ? entry.gear.trim() : null,
      startTime: hasStartTime ? entry.startTime : null,
      timing,
      color,
      secondaryColor,
    };
  });
  return { tracks: definitions, syncLine: parsedSyncLine };
}

function racerIdFromTrackFile(file) {
  return file.split("/").pop().replace(/\.[^.]+$/, "");
}

async function loadAllDaysManifest(catalog) {
  const events = await Promise.all(
    [...catalog.dates]
      .sort((first, second) => first.id.localeCompare(second.id))
      .map(async (event) => {
        const manifestUrl = new URL(`./by-date/${event.id}/tracks.json`, document.baseURI);
        const manifest = await loadTrackManifest(manifestUrl);
        return {
          ...event,
          manifestUrl,
          syncLine: manifest.syncLine,
          tracks: manifest.tracks,
        };
      }),
  );
  const racerColors = new Map();
  for (const event of events) {
    for (const track of event.tracks) {
      const racerId = racerIdFromTrackFile(track.file);
      if (!racerColors.has(racerId)) racerColors.set(racerId, track.color);
    }
  }
  const definitions = events.flatMap((event) =>
    event.tracks.map((track) => ({
      ...track,
      name: `${event.label} - ${track.name}`,
      participantName: track.name,
      color: racerColors.get(racerIdFromTrackFile(track.file)),
      eventId: event.id,
      eventSyncLine: event.syncLine,
      manifestUrl: event.manifestUrl,
    })),
  );
  return {
    tracks: definitions,
    syncLine: events[0].syncLine,
    events,
  };
}

function createTwoCenterContext(points, line) {
  let latitudeTotal = 0;
  let longitudeTotal = 0;
  for (const point of points) {
    latitudeTotal += point.lat;
    longitudeTotal += point.lon;
  }
  const origin = {
    lat: latitudeTotal / points.length,
    lon: longitudeTotal / points.length,
  };
  const metersPerLongitude = 111_320 * Math.cos((origin.lat * Math.PI) / 180);
  let centerX = 0;
  let centerY = 0;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const point of points) {
    const x = (point.lon - origin.lon) * metersPerLongitude;
    const y = (point.lat - origin.lat) * 111_132;
    centerX += x;
    centerY += y;
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  centerX /= points.length;
  centerY /= points.length;
  const quarterSpan = (maxY - minY) / 4;
  const centers = [
    { x: centerX, y: centerY - quarterSpan },
    { x: centerX, y: centerY + quarterSpan },
  ];
  const gateCenter = {
    x: ((line.start.lon + line.end.lon) / 2 - origin.lon) * metersPerLongitude,
    y: ((line.start.lat + line.end.lat) / 2 - origin.lat) * 111_132,
  };
  return {
    origin,
    metersPerLongitude,
    centers: centers.map((point) => ({
      ...point,
      startAngle: Math.atan2(gateCenter.y - point.y, gateCenter.x - point.x),
    })),
  };
}

function getTwoCenterProgress(position, context) {
  const x = (position.lon - context.origin.lon) * context.metersPerLongitude;
  const y = (position.lat - context.origin.lat) * 111_132;
  const angularProgress = (center) => {
    const angle = Math.atan2(y - center.y, x - center.x) - center.startAngle;
    return ((angle / (2 * Math.PI)) % 1 + 1) % 1;
  };
  return (angularProgress(context.centers[0]) + angularProgress(context.centers[1])) / 2;
}

function copySyncLine(line) {
  return {
    start: { ...line.start },
    end: { ...line.end },
  };
}

function parseSyncLineParameter(value) {
  const parts = value.split(",");
  if (parts.length !== 4 || parts.some((part) => part.trim() === "")) return null;
  const [startLat, startLon, endLat, endLon] = parts.map(Number);
  const values = [startLat, startLon, endLat, endLon];
  if (
    values.some((coordinate) => !Number.isFinite(coordinate)) ||
    startLat < -90 ||
    startLat > 90 ||
    endLat < -90 ||
    endLat > 90 ||
    startLon < -180 ||
    startLon > 180 ||
    endLon < -180 ||
    endLon > 180
  ) {
    return null;
  }
  const line = {
    start: { lat: startLat, lon: startLon },
    end: { lat: endLat, lon: endLon },
  };
  return distanceMeters(line.start, line.end) >= 1 ? line : null;
}

function readShareState(manifest) {
  const params = new URLSearchParams(window.location.search);
  const warnings = [];
  let sharedMode = DEFAULT_MODE;
  if (viewSelection?.kind !== "racer" && params.has("mode")) {
    const requestedMode = params.get("mode");
    if (requestedMode === "absolute" || requestedMode === "relative") sharedMode = requestedMode;
    else warnings.push("Ignored invalid time mode in the URL.");
  } else if (viewSelection?.kind === "racer" && params.has("mode")) {
    warnings.push("Relative time is required when comparing racers across events.");
  }

  let sharedSyncLine = manifest.syncLine;
  if (params.has("sync")) {
    const parsedLine = parseSyncLineParameter(params.get("sync"));
    if (parsedLine) sharedSyncLine = parsedLine;
    else warnings.push("Ignored invalid sync points in the URL.");
  }

  let participantNames = null;
  if (params.has("participants")) {
    const requestedNames = params.get("participants").split(",").filter(Boolean);
    const availableNames = new Set(manifest.tracks.map((track) => track.name));
    const unknownNames = requestedNames.filter((name) => !availableNames.has(name));
    participantNames = new Set(requestedNames.filter((name) => availableNames.has(name)));
    if (unknownNames.length > 0) {
      warnings.push(`Ignored unknown participant${unknownNames.length === 1 ? "" : "s"}: ${unknownNames.join(", ")}.`);
    }
  }

  return {
    mode: sharedMode,
    syncLine: sharedSyncLine,
    participantNames,
    warning: warnings.join(" "),
  };
}

function syncLinesMatch(first, second) {
  return ["start", "end"].every(
    (endpoint) =>
      Math.abs(first[endpoint].lat - second[endpoint].lat) < 1e-10 &&
      Math.abs(first[endpoint].lon - second[endpoint].lon) < 1e-10,
  );
}

function updateShareUrl() {
  if (!shareStateReady) return;
  const url = new URL(window.location.href);
  const params = url.searchParams;

  params.delete("mode");
  if (!isAllDaysMode() && viewSelection?.kind !== "racer" && mode !== DEFAULT_MODE) {
    params.set("mode", mode);
  }

  params.delete("sync");
  if (!syncLinesMatch(syncLine, defaultSyncLine)) {
    params.set(
      "sync",
      [
        syncLine.start.lat,
        syncLine.start.lon,
        syncLine.end.lat,
        syncLine.end.lon,
      ].join(","),
    );
  }

  params.delete("participants");
  if (!tracks.every((track) => track.visible)) {
    params.set(
      "participants",
      tracks.filter((track) => track.visible).map((track) => track.name).join(","),
    );
  }

  params.delete("date");
  params.delete("racer");
  if (urlSpecifiesView && viewSelection) {
    if (viewSelection.kind === "date") params.set("date", viewSelection.id);
    else if (viewSelection.kind === "all") params.set("date", "all");
    else params.set("racer", viewSelection.id);
  }

  window.history.replaceState(window.history.state, "", url.href);
}

function estimatePointTimes(track, startEpoch, durationSeconds) {
  const cumulative = [0];
  for (let index = 1; index < track.points.length; index += 1) {
    cumulative.push(cumulative[index - 1] + distanceMeters(track.points[index - 1], track.points[index]));
  }
  const totalDistance = cumulative[cumulative.length - 1];
  const rawHoldDuration = track.gpsHolds.reduce((total, hold) => total + hold.durationSeconds, 0);
  const heldDuration = Math.min(rawHoldDuration, durationSeconds * 0.25);
  const holdScale = rawHoldDuration > 0 ? heldDuration / rawHoldDuration : 1;
  const holds = track.gpsHolds.map((hold) => ({
    ...hold,
    durationSeconds: hold.durationSeconds * holdScale,
  }));
  let holdIndex = 0;
  let completedHoldDuration = 0;
  const movingDuration = durationSeconds - heldDuration;
  track.points.forEach((point, index) => {
    const fraction = totalDistance > 0 ? cumulative[index] / totalDistance : index / (track.points.length - 1);
    while (holdIndex < holds.length && index > holds[holdIndex].endIndex) {
      completedHoldDuration += holds[holdIndex].durationSeconds;
      holdIndex += 1;
    }
    const activeHold = holds[holdIndex];
    const withinHoldDuration =
      activeHold && index > activeHold.startIndex && index <= activeHold.endIndex
        ? activeHold.durationSeconds *
          ((index - activeHold.startIndex) / (activeHold.endIndex - activeHold.startIndex))
        : 0;
    point.elapsed = movingDuration * fraction + completedHoldDuration + withinHoldDuration;
    point.timestamp = startEpoch + point.elapsed;
  });
  track.approximate = true;
}

function projectToSyncLine(point, origin, latitudeScale) {
  return {
    x: (point.lon - origin.lon) * latitudeScale,
    y: (point.lat - origin.lat) * 111_132,
  };
}

function crossProduct(first, second) {
  return first.x * second.y - first.y * second.x;
}

function findSegmentIntersectionFraction(trackStart, trackEnd, lineStart, lineEnd, origin, latitudeScale) {
  const p = projectToSyncLine(trackStart, origin, latitudeScale);
  const p2 = projectToSyncLine(trackEnd, origin, latitudeScale);
  const q = projectToSyncLine(lineStart, origin, latitudeScale);
  const q2 = projectToSyncLine(lineEnd, origin, latitudeScale);
  const r = { x: p2.x - p.x, y: p2.y - p.y };
  const s = { x: q2.x - q.x, y: q2.y - q.y };
  const qMinusP = { x: q.x - p.x, y: q.y - p.y };
  const denominator = crossProduct(r, s);
  if (Math.abs(denominator) < 1e-8) return null;

  const trackFraction = crossProduct(qMinusP, s) / denominator;
  const lineFraction = crossProduct(qMinusP, r) / denominator;
  if (trackFraction < -1e-8 || trackFraction > 1 + 1e-8 || lineFraction < -1e-8 || lineFraction > 1 + 1e-8) {
    return null;
  }
  return Math.max(0, Math.min(1, trackFraction));
}

function findNearestPointToSyncLine(points, line, origin, latitudeScale) {
  const lineStart = projectToSyncLine(line.start, origin, latitudeScale);
  const lineEnd = projectToSyncLine(line.end, origin, latitudeScale);
  const lineVector = { x: lineEnd.x - lineStart.x, y: lineEnd.y - lineStart.y };
  const lineLengthSquared = lineVector.x ** 2 + lineVector.y ** 2;
  let nearestIndex = 0;
  let nearestDistance = Number.POSITIVE_INFINITY;

  points.forEach((point, index) => {
    const projected = projectToSyncLine(point, origin, latitudeScale);
    const fromStart = { x: projected.x - lineStart.x, y: projected.y - lineStart.y };
    const fraction = Math.max(
      0,
      Math.min(1, (fromStart.x * lineVector.x + fromStart.y * lineVector.y) / lineLengthSquared),
    );
    const closest = {
      x: lineStart.x + fraction * lineVector.x,
      y: lineStart.y + fraction * lineVector.y,
    };
    const distance = Math.hypot(projected.x - closest.x, projected.y - closest.y);
    if (distance < nearestDistance) {
      nearestIndex = index;
      nearestDistance = distance;
    }
  });

  return nearestIndex;
}

function getTrackSyncElapsed(track, line) {
  let syncElapsed = null;
  if (track.startTime && defaultSyncLine && syncLinesMatch(line, defaultSyncLine)) {
    syncElapsed = Date.parse(track.startTime) / 1000 - track.absoluteStart;
  } else {
    const origin = {
      lat: (line.start.lat + line.end.lat) / 2,
      lon: (line.start.lon + line.end.lon) / 2,
    };
    const latitudeScale = 111_320 * Math.cos((origin.lat * Math.PI) / 180);
    for (let index = 0; index < track.points.length - 1; index += 1) {
      const fraction = findSegmentIntersectionFraction(
        track.points[index],
        track.points[index + 1],
        line.start,
        line.end,
        origin,
        latitudeScale,
      );
      if (fraction === null) continue;

      const first = track.points[index];
      const second = track.points[index + 1];
      syncElapsed = first.elapsed + (second.elapsed - first.elapsed) * fraction;
      break;
    }

    if (syncElapsed === null) {
      const nearestIndex = findNearestPointToSyncLine(track.points, line, origin, latitudeScale);
      syncElapsed = track.points[nearestIndex].elapsed;
    }
  }

  return syncElapsed;
}

function setTrackSyncPoint(track, line) {
  if (!track.timingReady || track.error) return;
  track.syncElapsed = getTrackSyncElapsed(track, line);
}

function calculateTrackCompletion(track, line) {
  if (track.completionCalculated || !track.timingReady || track.error) return;
  const startElapsed = getTrackSyncElapsed(track, line);
  const origin = {
    lat: (line.start.lat + line.end.lat) / 2,
    lon: (line.start.lon + line.end.lon) / 2,
  };
  const latitudeScale = 111_320 * Math.cos((origin.lat * Math.PI) / 180);
  let finishElapsed = null;
  for (let index = 0; index < track.points.length - 1; index += 1) {
    const fraction = findSegmentIntersectionFraction(
      track.points[index],
      track.points[index + 1],
      line.start,
      line.end,
      origin,
      latitudeScale,
    );
    if (fraction === null) continue;

    const first = track.points[index];
    const second = track.points[index + 1];
    const crossingElapsed = first.elapsed + (second.elapsed - first.elapsed) * fraction;
    if (crossingElapsed - startElapsed < MIN_FINISH_AFTER_SYNC_SECONDS) continue;
    finishElapsed = crossingElapsed;
    break;
  }

  track.completionCalculated = true;
  track.finishElapsed = finishElapsed;
  track.completionStartTime = track.absoluteStart + startElapsed;
  track.completionTime =
    finishElapsed === null ? track.absoluteEnd : track.absoluteStart + finishElapsed;
  track.completionDuration = Math.max(0, track.completionTime - track.completionStartTime);
  if (track.card) setTrackTimes(track);
}

function updateSyncLineLayer(line = syncLine) {
  syncLineLayer.setLatLngs([
    [line.start.lat, line.start.lon],
    [line.end.lat, line.end.lon],
  ]);
}

function isDefaultSyncLine(line) {
  return Boolean(line && defaultSyncLine && syncLinesMatch(line, defaultSyncLine));
}

function syncLineHandleIcon(line) {
  return L.divIcon({
    className: `sync-line-handle${isDefaultSyncLine(line) ? " sync-line-handle-default" : ""}`,
    html: "",
    iconSize: [18, 18],
    iconAnchor: [9, 9],
  });
}

function updateSyncLineHandleAppearance(line = syncLine) {
  const isDefault = isDefaultSyncLine(line);
  for (const handle of syncLineHandles) {
    const element = handle.getElement();
    if (!element) continue;
    element.classList.toggle("sync-line-handle-default", isDefault);
    element.style.backgroundImage = isDefault ? "" : "none";
  }
}

function updateSyncLineHandleIcons(line = syncLine) {
  for (const handle of syncLineHandles) handle.setIcon(syncLineHandleIcon(line));
}

function createSyncLineHandle(endpoint) {
  const marker = L.marker([0, 0], {
    draggable: true,
    icon: syncLineHandleIcon(syncLine),
    title: `Drag to move the sync-line ${endpoint} point`,
  }).addTo(map);
  marker.dragging?.disable();
  marker.on("drag", () => {
    const position = marker.getLatLng();
    const point = { lat: position.lat, lon: position.lng };
    const line = { ...syncLine, [endpoint]: point };
    updateSyncLineLayer(line);
    updateSyncLineHandleAppearance(line);
  });
  marker.on("dragend", () => {
    const position = marker.getLatLng();
    const point = { lat: position.lat, lon: position.lng };
    const line = { ...syncLine, [endpoint]: point };
    if (distanceMeters(line.start, line.end) < 1) {
      marker.setLatLng([syncLine[endpoint].lat, syncLine[endpoint].lon]);
      updateSyncLineLayer();
      ui.status.textContent = "Sync-line endpoints must stay at least one meter apart.";
      return;
    }
    setSyncLine(line, true);
  });
  return marker;
}

function updateSyncLineVisibility() {
  const advancedOpen = ui.advancedSettings.open;
  const showHandles = advancedOpen && !drawingSyncLine && !isAllDaysMode();
  for (const handle of syncLineHandles) {
    if (!showHandles) {
      handle.dragging?.disable();
      setLayerVisibility(handle, false);
      continue;
    }

    setLayerVisibility(handle, true);
    if (mode === "relative") handle.dragging?.enable();
    else handle.dragging?.disable();
  }
  updateSyncLineHandleAppearance();
  if (syncLineLayer) setLayerVisibility(syncLineLayer, !isAllDaysMode());
}

function setSyncLine(line, resetRelativeTimeline = false) {
  syncLine = line;
  updateSyncLineLayer();
  for (const track of tracks) setTrackSyncPoint(track, syncLine);
  if (syncLineHandles.length === 0) {
    syncLineHandles.push(createSyncLineHandle("start"), createSyncLineHandle("end"));
  }
  syncLineHandles[0].setLatLng([syncLine.start.lat, syncLine.start.lon]);
  syncLineHandles[1].setLatLng([syncLine.end.lat, syncLine.end.lon]);
  updateSyncLineHandleIcons();
  updateSyncLineHandleAppearance();
  ui.resetSyncLine.disabled = !syncLineLayer || isDefaultSyncLine(syncLine);
  updateSyncLineVisibility();

  if (resetRelativeTimeline && mode === "relative") {
    pause();
    currentTime = 0;
    refreshTimeline();
  }
  updateShareUrl();
}

function finishSyncLineDrawing() {
  drawingSyncLine = false;
  pendingSyncLinePoints = [];
  pendingSyncLinePreviewPoint = null;
  ui.drawSyncLine.textContent = "Draw sync line";
  map.getContainer().style.cursor = "";
  if (syncLineStartMarker && map.hasLayer(syncLineStartMarker)) map.removeLayer(syncLineStartMarker);
  if (syncLinePreviewMarker && map.hasLayer(syncLinePreviewMarker)) map.removeLayer(syncLinePreviewMarker);
  syncLineStartMarker = null;
  syncLinePreviewMarker = null;
  updateSyncLineVisibility();
}

function cancelSyncLineDrawing() {
  if (!drawingSyncLine) return;
  finishSyncLineDrawing();
  updateSyncLineLayer();
  updateSyncLineVisibility();
}

function updateSyncLineControls() {
  const showControls = mode === "relative" && !isAllDaysMode();
  ui.syncLineControls.hidden = !showControls;
  ui.drawSyncLine.disabled = !syncLineLayer;
  ui.resetSyncLine.disabled = !syncLineLayer || isDefaultSyncLine(syncLine);
  if (!showControls) cancelSyncLineDrawing();
  updateSyncLineVisibility();
}

function updateSyncLinePreview(point) {
  pendingSyncLinePreviewPoint = point;
  syncLineLayer.setLatLngs([
    [pendingSyncLinePoints[0].lat, pendingSyncLinePoints[0].lon],
    [point.lat, point.lon],
  ]);
  if (syncLinePreviewMarker) syncLinePreviewMarker.setLatLng([point.lat, point.lon]);
}

function handleSyncLineMapMove(event) {
  if (!drawingSyncLine || pendingSyncLinePoints.length === 0) return;
  updateSyncLinePreview({ lat: event.latlng.lat, lon: event.latlng.lng });
}

function handleSyncLineMapClick(event) {
  if (!drawingSyncLine) return;
  const point = { lat: event.latlng.lat, lon: event.latlng.lng };
  if (pendingSyncLinePoints.length === 0) {
    pendingSyncLinePoints.push(point);
    updateSyncLinePreview(point);
    setLayerVisibility(syncLineLayer, true);
    syncLineStartMarker = L.marker([point.lat, point.lon], {
      draggable: true,
      icon: L.divIcon({
        className: "sync-line-handle",
        html: "",
        iconSize: [18, 18],
        iconAnchor: [9, 9],
      }),
      title: "Drag to move the first sync-line endpoint",
    }).addTo(map);
    syncLineStartMarker.on("drag", (dragEvent) => {
      const start = dragEvent.target.getLatLng();
      pendingSyncLinePoints[0] = { lat: start.lat, lon: start.lng };
      if (pendingSyncLinePreviewPoint) updateSyncLinePreview(pendingSyncLinePreviewPoint);
    });
    syncLinePreviewMarker = L.circleMarker([point.lat, point.lon], {
      pane: "markerPane",
      radius: 4,
      color: "#ffffff",
      weight: 2,
      fillColor: "#73d5b1",
      fillOpacity: 1,
      renderer: markerRenderer,
    }).addTo(map);
    return;
  }

  const line = { start: pendingSyncLinePoints[0], end: point };
  if (distanceMeters(line.start, line.end) < 1) {
    ui.status.textContent = "Choose a sync-line endpoint at least one meter from the first point.";
    return;
  }

  finishSyncLineDrawing();
  setSyncLine(line, true);
}

function toggleSyncLineDrawing() {
  if (drawingSyncLine) {
    cancelSyncLineDrawing();
    return;
  }
  drawingSyncLine = true;
  pendingSyncLinePoints = [];
  updateSyncLineVisibility();
  ui.drawSyncLine.textContent = "Cancel drawing";
  map.getContainer().style.cursor = "crosshair";
}

function trackCard(track) {
  const card = document.createElement("article");
  card.className = "track-card";
  card.innerHTML = `
    <div class="track-name">
      <input class="track-visibility" type="checkbox" checked>
      <span class="swatch participant-color-dot"></span>
      <span class="track-label"></span>
      <span class="track-discipline-badge"></span>
      <span class="track-completion" title="Completion duration"></span>
    </div>
    <div class="track-detail" hidden>
      <p class="track-gear"></p>
      <p class="track-times"></p>
      <p class="track-metadata"></p>
    </div>
  `;
  const swatch = card.querySelector(".swatch");
  swatch.style.background = participantDotBackground(track);
  swatch.style.borderColor = participantDotBorderColor(track);
  card.querySelector(".track-label").textContent = track.name;
  const disciplineBadge = card.querySelector(".track-discipline-badge");
  disciplineBadge.textContent = track.discipline;
  disciplineBadge.dataset.discipline = track.discipline;
  disciplineBadge.setAttribute("aria-label", `Discipline: ${track.discipline}`);
  track.cardCompletion = card.querySelector(".track-completion");
  track.cardGear = card.querySelector(".track-gear");
  track.cardTimes = card.querySelector(".track-times");
  track.cardDetail = card.querySelector(".track-metadata");
  const visibility = card.querySelector(".track-visibility");
  visibility.setAttribute("aria-label", `Show ${track.name} on map`);
  visibility.addEventListener("change", () => {
    track.visible = visibility.checked;
    syncTrackVisibility(track);
    updateDisciplineFilterButtons();
    fitVisibleTracks();
    refreshTimeline();
    updateShareUrl();
  });
  track.card = card;
  return card;
}

function setTrackDetailsExpanded(expanded) {
  ui.toggleTrackDetails.setAttribute("aria-expanded", String(expanded));
  ui.toggleTrackDetails.textContent = expanded ? "Hide all details" : "Show all details";
  for (const track of tracks) {
    const details = track.card.querySelector(".track-detail");
    details.hidden = !expanded;
    track.card.classList.toggle("track-card-expanded", expanded);
  }
}

function setTrackError(track, message) {
  track.error = message;
  if (track.cardDetail) {
    track.cardCompletion.textContent = "Unavailable";
    track.cardCompletion.title = "Completion duration unavailable";
    track.cardGear.textContent = track.gear ? `Gear: ${track.gear}` : "Gear: not provided";
    track.cardTimes.textContent = "Start and finish times unavailable";
    track.cardDetail.textContent = message;
    track.cardDetail.classList.add("track-error");
  }
}

function gpsHoldNote(track) {
  if (track.gpsHolds.length === 0) return "";
  const count = track.gpsHolds.length;
  const rawDuration = track.gpsHolds.reduce((total, hold) => total + hold.durationSeconds, 0);
  const heldDuration = Math.min(rawDuration, (track.durationSeconds || rawDuration) * 0.25);
  const estimatedDuration = track.hasTimestamps
    ? ""
    : ` (~${formatDuration(Math.ceil(heldDuration))})`;
  return ` · ${count} GPS jump${count === 1 ? "" : "s"} held at prior position${estimatedDuration}`;
}

function setTrackTimes(track) {
  if (track.error) return;
  track.card.classList.toggle("track-card-estimated", Boolean(track.approximate));
  if (track.hasTimestamps) {
    if (track.timing) {
      setTrackError(track, `${track.name} timing is only for tracks without GPX timestamps.`);
      return;
    }
    track.absoluteStart = track.points[0].timestamp;
    track.absoluteEnd = track.points[track.points.length - 1].timestamp;
    track.points.forEach((point) => {
      point.elapsed = point.timestamp - track.absoluteStart;
    });
    track.timingReady = true;
  } else if (track.timing) {
    const startEpoch = Date.parse(track.timing.start) / 1000;
    track.durationSeconds = track.timing.durationSeconds;
    estimatePointTimes(track, startEpoch, track.durationSeconds);
    track.absoluteStart = startEpoch;
    track.absoluteEnd = startEpoch + track.durationSeconds;
    track.timingReady = true;
  }
  if (track.startTime) {
    const syncTimestamp = Date.parse(track.startTime) / 1000;
    if (syncTimestamp < track.absoluteStart || syncTimestamp > track.absoluteEnd) {
      setTrackError(
        track,
        `${track.name} startTime must be within its recorded GPX timestamps or supplied timing overrides.`,
      );
      return;
    }
  }
  track.cardGear.textContent = track.gear ? `Gear: ${track.gear}` : "Gear: not provided";
  if (track.timingReady) {
    const completionStartTime = Number.isFinite(track.completionStartTime)
      ? track.completionStartTime
      : track.absoluteStart;
    const completionTime = Number.isFinite(track.completionTime)
      ? track.completionTime
      : track.absoluteEnd;
    const completionDuration = Number.isFinite(track.completionDuration)
      ? track.completionDuration
      : track.absoluteEnd - track.absoluteStart;
    const finishMethod = Number.isFinite(track.finishElapsed)
      ? "finish-line crossing"
      : "end of recorded track";
    track.cardCompletion.textContent = `${track.approximate ? "* " : ""}${formatDuration(completionDuration)}`;
    track.cardCompletion.title = `${track.approximate ? "Estimated " : ""}duration from sync start to ${finishMethod}.`;
    track.cardTimes.textContent =
      `Start: ${formatClock(completionStartTime)} · Finish: ${formatClock(completionTime)}`;
    track.cardDetail.textContent =
      `${track.points.length.toLocaleString()} points · ${
        track.approximate ? "Estimated timing" : "Recorded GPX timestamps"
      }${gpsHoldNote(track)}${track.startTime ? " · Default-gate sync uses startTime" : ""} · ${
        Number.isFinite(track.finishElapsed) ? "Finish-line crossing used" : "Track end used"
      }`;
  } else {
    track.cardCompletion.textContent = "Unavailable";
    track.cardCompletion.title = "Completion duration unavailable";
    track.cardTimes.textContent = "Start and finish times unavailable";
    track.cardDetail.textContent =
      `${track.points.length.toLocaleString()} points · missing timing.start and timing.durationSeconds in the track manifest`;
  }
}

function configureGpsSpikeCorrection(track, enabled) {
  if (!track.sourcePoints) return;
  track.points = track.sourcePoints.map((point) => ({ ...point }));
  track.hasTimestamps = track.sourceHasTimestamps;
  const nominalSampleSeconds =
    track.hasTimestamps || !track.durationSeconds
      ? null
      : track.durationSeconds / (track.points.length - 1);
  track.gpsHolds = enabled ? detectGpsDropouts(track.points, nominalSampleSeconds) : [];
  track.fullLine.setLatLngs(trackCoordinates(track));
  setLayerVisibility(
    track.fullLine,
    track.visible && isTrackInCurrentDay(track) && ui.showFullTrack.checked,
  );
  track.lastIndex = -1;
  if (track.card) setTrackTimes(track);
}

function pointTime(track, index, activeMode) {
  if (isAllDaysMode()) return track.timelineOffset + track.points[index].elapsed;
  return activeMode === "absolute"
    ? track.points[index].timestamp
    : track.points[index].elapsed - track.syncElapsed;
}

function getTimelineBounds() {
  const readyTracks = tracks.filter((track) => track.visible && track.timingReady && !track.error);
  if (readyTracks.length === 0) return null;
  if (isAllDaysMode()) {
    return {
      start: allDaysTimelineEvents[0].timelineStart,
      end: allDaysTimelineEvents[allDaysTimelineEvents.length - 1].timelineEnd,
    };
  }
  if (mode === "relative") {
    const start = Math.min(
      ...readyTracks.map((track) => track.points[0].elapsed - track.syncElapsed),
    );
    const end = Math.max(
      ...readyTracks.map(
        (track) => track.points[track.points.length - 1].elapsed - track.syncElapsed,
      ),
    );
    return { start, end };
  }
  return {
    start: Math.min(...readyTracks.map((track) => track.absoluteStart)),
    end: Math.max(...readyTracks.map((track) => track.absoluteEnd)),
  };
}

function rebuildTrackPolyline(track, index, position) {
  const coordinates = track.points.slice(0, index + 1).map((point) => [point.lat, point.lon]);
  if (position && (coordinates.length === 0 || coordinates[coordinates.length - 1][0] !== position.lat || coordinates[coordinates.length - 1][1] !== position.lon)) {
    coordinates.push([position.lat, position.lon]);
  }
  track.progressLine.setLatLngs(coordinates);
}

function setMarkerVisible(track, visible) {
  track.marker.setOpacity(visible ? 1 : 0);
}

function setLayerVisibility(layer, visible) {
  const isVisible = map.hasLayer(layer);
  if (visible && !isVisible) layer.addTo(map);
  else if (!visible && isVisible) map.removeLayer(layer);
}

function syncTrackVisibility(track) {
  const currentDay = isTrackInCurrentDay(track);
  setLayerVisibility(track.marker, track.visible && currentDay);
  setLayerVisibility(track.progressLine, track.visible && currentDay);
  setLayerVisibility(
    track.fullLine,
    track.visible && currentDay && ui.showFullTrack.checked,
  );
  if (track.visible) updateMap(true);
}

function setTrackNamePinned(track, pinned, label = track.tooltipLabel ?? track.name) {
  if (track.tooltipLabel === label && track.tooltipPinned === pinned) return;
  track.marker.unbindTooltip();
  track.marker.bindTooltip(label, {
    className: "participant-name-tooltip",
    direction: "top",
    offset: [0, -8],
    opacity: 0.95,
    permanent: pinned && !track.error && track.points?.length > 0,
  });
  track.tooltipLabel = label;
  track.tooltipPinned = pinned;
}

function findPosition(track, time) {
  const firstTime = pointTime(track, 0, mode);
  const lastTime = pointTime(track, track.points.length - 1, mode);
  if (time < firstTime) {
    return { index: 0, position: track.points[0], started: false };
  }
  if (time >= lastTime) {
    const last = track.points.length - 1;
    return { index: last, position: track.points[last], started: true };
  }

  let low = 0;
  let high = track.points.length - 1;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (pointTime(track, middle, mode) <= time) low = middle;
    else high = middle;
  }

  const first = track.points[low];
  const second = track.points[high];
  const firstTimeAt = pointTime(track, low, mode);
  const secondTimeAt = pointTime(track, high, mode);
  const fraction = secondTimeAt > firstTimeAt ? (time - firstTimeAt) / (secondTimeAt - firstTimeAt) : 0;
  return {
    index: low,
    started: true,
    position: {
      lat: first.lat + (second.lat - first.lat) * fraction,
      lon: first.lon + (second.lon - first.lon) * fraction,
    },
  };
}

function createLeaderboardRow(track) {
  const row = document.createElement("li");
  row.className = "leaderboard-row";
  row.dataset.participant = track.name;
  const place = document.createElement("span");
  place.className = "leaderboard-place";
  const name = document.createElement("span");
  name.className = "leaderboard-name";
  name.textContent = track.name;
  const completion = document.createElement("span");
  completion.className = "leaderboard-time";
  const color = document.createElement("span");
  color.className = "participant-color-dot leaderboard-color";
  color.setAttribute("aria-hidden", "true");
  color.style.background = participantDotBackground(track);
  color.style.borderColor = participantDotBorderColor(track);
  row.append(place, name, completion, color);
  return row;
}

function animateLeaderboardRows(rows, previousPositions) {
  if (
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
  ) {
    return;
  }

  for (const row of rows) {
    const previousTop = previousPositions.get(row);
    if (previousTop === undefined || typeof row.animate !== "function") continue;
    const offset = previousTop - row.getBoundingClientRect().top;
    if (Math.abs(offset) < 1) continue;
    row.animate(
      [{ transform: `translateY(${offset}px)` }, { transform: "translateY(0)" }],
      { duration: 220, easing: "ease-out" },
    );
  }
}

function setLeaderboardCollapsed(collapsed) {
  ui.leaderboardContent.hidden = collapsed;
  ui.leaderboardCollapse.setAttribute("aria-expanded", String(!collapsed));
  ui.leaderboardCollapse.setAttribute(
    "aria-label",
    `${collapsed ? "Expand" : "Collapse"} leaderboard`,
  );
  ui.leaderboardCollapse.textContent = collapsed ? "+" : "-";
}

function updateLeaderboard(positionStates) {
  const entries = positionStates
    .map(({ track, state }) => {
      let finishTime = track.completionTime;
      let raceStartTime = track.completionStartTime;
      if (isAllDaysMode()) {
        finishTime = track.timelineOffset + track.completionTime - track.absoluteStart;
        raceStartTime = track.timelineOffset;
      } else if (mode === "relative") {
        finishTime = track.completionTime - track.absoluteStart - track.syncElapsed;
        raceStartTime = 0;
      }
      return {
        track,
        progress:
          currentTime < raceStartTime
            ? 0
            : getTwoCenterProgress(state.position, triangulationContext),
        finished: currentTime >= finishTime,
      };
    });

  const compareFinishers = (first, second) =>
    first.track.completionDuration - second.track.completionDuration ||
    first.track.order - second.track.order;
  const compareProgress = (first, second) => {
    if (first.finished !== second.finished) return first.finished ? -1 : 1;
    if (first.finished) return compareFinishers(first, second);
    return second.progress - first.progress || first.track.order - second.track.order;
  };
  const ranking = [...entries].sort(
    mode === "absolute"
      ? compareFinishers
      : compareProgress,
  );

  const wasHidden = ui.leaderboard.hidden;
  ui.leaderboard.hidden = false;
  const signature = JSON.stringify(
    ranking.map(({ track, finished }) => [track.name, finished]),
  );
  if (signature === lastLeaderboardSignature) return;
  lastLeaderboardSignature = signature;

  const existingRows = new Map(
    Array.from(ui.leaderboardList.children, (row) => [row.dataset.participant, row]),
  );
  const previousPositions = new Map();
  if (!wasHidden && !ui.leaderboardContent.hidden) {
    for (const row of existingRows.values()) {
      previousPositions.set(row, row.getBoundingClientRect().top);
    }
  }
  for (const row of existingRows.values()) {
    for (const animation of row.getAnimations?.() ?? []) animation.cancel();
  }

  const rows = ranking.map(({ track, finished }, index) => {
    const row = existingRows.get(track.name) ?? createLeaderboardRow(track);
    const place = row.querySelector(".leaderboard-place");
    place.textContent = String(index + 1);
    place.setAttribute(
      "aria-label",
      `${mode === "absolute" ? "Completion result" : "Two-center angle"} rank ${index + 1}`,
    );
    const completion = row.querySelector(".leaderboard-time");
    completion.textContent = finished
      ? `${track.approximate ? "* " : ""}${formatDuration(track.completionDuration)}`
      : "";
    completion.title = finished
      ? `${track.approximate ? "Estimated " : ""}elapsed time to ${
          Number.isFinite(track.finishElapsed) ? "finish-line crossing" : "end of recorded track"
        }.`
      : "";
    return row;
  });
  ui.leaderboardList.replaceChildren(...rows);
  ui.leaderboardEmpty.hidden = ranking.length > 0;
  animateLeaderboardRows(rows, previousPositions);
}

function keepVisibleMarkersInView(positionStates) {
  const locations = positionStates
    .filter(
      ({ track }) =>
        currentTime < pointTime(track, track.points.length - 1, mode),
    )
    .map(({ state }) => [state.position.lat, state.position.lon]);
  if (locations.length === 0) return;

  const bounds = L.latLngBounds(locations);
  if (!bounds.isValid() || cameraFitInProgress) return;

  const size = map.getSize();
  const marginX = size.x * ALL_DAYS_CAMERA_MARGIN;
  const marginY = size.y * ALL_DAYS_CAMERA_MARGIN;
  const allMarkersFit = locations.every(([latitude, longitude]) => {
    const point = map.latLngToContainerPoint([latitude, longitude]);
    return (
      point.x >= marginX &&
      point.x <= size.x - marginX &&
      point.y >= marginY &&
      point.y <= size.y - marginY
    );
  });
  const paddedBounds = bounds.pad(ALL_DAYS_CAMERA_MARGIN);
  const currentZoom = map.getZoom();
  const fittingZoom = Math.min(
    ALL_DAYS_CAMERA_MAX_ZOOM,
    map.getBoundsZoom(paddedBounds),
  );
  const zoomingIn = allMarkersFit && fittingZoom > currentZoom;
  if (allMarkersFit && !zoomingIn) return;

  const targetZoom = zoomingIn
    ? Math.min(fittingZoom, currentZoom + 1)
    : Math.min(fittingZoom, currentZoom);
  updateTilePrefetchMap(bounds.getCenter(), targetZoom);
  cameraFitInProgress = true;
  map.once("moveend", () => {
    cameraFitInProgress = false;
  });
  map.fitBounds(paddedBounds, {
    maxZoom: targetZoom,
    animate: true,
    duration: 1.3,
  });
}

function updateMap(force = false) {
  const positionStates = [];
  const currentEvent = isAllDaysMode() ? getCurrentAllDaysEvent() : null;
  for (const track of tracks) {
    const currentDay = !isAllDaysMode() || currentEvent?.id === track.eventId;
    const pastDay =
      isAllDaysMode() &&
      currentEvent &&
      track.timelineEventEnd <= currentTime;
    if (isAllDaysMode()) {
      const showTrack =
        track.visible &&
        track.timingReady &&
        !track.error &&
        (currentDay || pastDay);
      setLayerVisibility(track.marker, showTrack);
      setLayerVisibility(track.progressLine, showTrack);
      setLayerVisibility(track.fullLine, showTrack && ui.showFullTrack.checked);
    }
    if (!track.visible || !track.timingReady || track.error) {
      setMarkerVisible(track, false);
      track.progressLine.setLatLngs([]);
      track.lastIndex = -1;
      if (isAllDaysMode()) setLayerVisibility(track.fullLine, false);
      continue;
    }
    const trackFinished =
      isAllDaysMode() &&
      currentTime >= pointTime(track, track.points.length - 1, mode);
    setTrackNamePinned(
      track,
      ui.pinNames.checked,
      isAllDaysMode() && !trackFinished
        ? track.participantName ?? track.name
        : track.name,
    );
    if (isAllDaysMode() && !currentDay) {
      if (pastDay) {
        const lastIndex = track.points.length - 1;
        const lastPoint = track.points[lastIndex];
        track.marker.setLatLng([lastPoint.lat, lastPoint.lon]);
        setMarkerVisible(track, true);
        if (track.lastIndex !== track.points.length) {
          track.progressLine.setLatLngs(trackCoordinates(track));
          track.lastIndex = track.points.length;
        }
      } else {
        setMarkerVisible(track, false);
        track.progressLine.setLatLngs([]);
        track.lastIndex = -1;
      }
      continue;
    }
    const state = findPosition(track, currentTime);
    if (!state) {
      setMarkerVisible(track, false);
      track.progressLine.setLatLngs([]);
      continue;
    }
    positionStates.push({ track, state });
    track.marker.setLatLng([state.position.lat, state.position.lon]);
    setMarkerVisible(track, true);
    if (!state.started) {
      track.progressLine.setLatLngs([]);
      track.lastIndex = -1;
      continue;
    }
    if (force || state.index !== track.lastIndex) {
      rebuildTrackPolyline(track, state.index, state.position);
      track.lastIndex = state.index;
    }
  }
  updateLeaderboard(positionStates);
  if (isAllDaysMode()) keepVisibleMarkersInView(positionStates);
}

function updateClock(force = false) {
  const second = Math.floor(currentTime);
  if (!force && second === lastClockSecond && mode === lastClockMode) return;
  lastClockSecond = second;
  lastClockMode = mode;
  const playbackTime = isAllDaysMode()
    ? formatDuration(currentTime)
    : mode === "absolute"
      ? formatClock(currentTime)
      : formatRelativeTime(currentTime);
  ui.elapsed.textContent = playbackTime;
  ui.clock.textContent = playbackTime;
  ui.seek.value = String(Math.round(currentTime - rangeStart));
}

function refreshTimeline(resetPosition = false) {
  const visibleTracks = tracks.filter((track) => track.visible);
  const bounds = getTimelineBounds();
  if (!bounds || !Number.isFinite(bounds.end) || bounds.end <= bounds.start) {
    pause();
    ui.syncPositionMarker.hidden = true;
    ui.play.disabled = true;
    ui.reset.disabled = true;
    ui.seek.disabled = true;
    ui.seek.max = "0";
    ui.clock.textContent = "--:--:--";
    ui.elapsed.textContent = "00:00:00";
    ui.status.textContent =
      visibleTracks.length === 0
        ? "Select at least one participant to enable playback."
        : visibleTracks.some((track) => track.error)
          ? "One or more selected tracks could not be loaded. See participant details."
          : "Add timing.start and timing.durationSeconds for untimed tracks in the track manifest to enable playback.";
    updateMap(true);
    return;
  }

  rangeStart = bounds.start;
  rangeEnd = bounds.end;
  ui.seek.max = String(Math.ceil(rangeEnd - rangeStart));
  ui.syncPositionMarker.hidden = mode !== "relative";
  if (mode === "relative") {
    ui.syncPositionMarker.style.left = `${(-rangeStart / Number(ui.seek.max)) * 100}%`;
  }
  ui.seek.disabled = false;
  ui.play.disabled = false;
  ui.reset.disabled = false;
  if (resetPosition || currentTime < rangeStart || currentTime > rangeEnd) {
    currentTime = mode === "relative" ? 0 : rangeStart;
  }
  ui.status.textContent = visibleTracks.some((track) => track.error)
    ? "One or more tracks could not be loaded. See participant details."
    : visibleTracks.some((track) => !track.timingReady)
      ? "All routes are shown. Add timing.start and timing.durationSeconds in the track manifest to include untimed tracks in playback."
      : "";
  updateClock(true);
  updateMap(true);
}

function pause() {
  playing = false;
  if (frameId) cancelAnimationFrame(frameId);
  frameId = 0;
  lastFrameAt = null;
  ui.play.textContent = "Play";
}

function animate(now) {
  if (!playing) return;
  const deltaSeconds = lastFrameAt === null ? 0 : (now - lastFrameAt) / 1000;
  lastFrameAt = now;
  currentTime = Math.min(rangeEnd, currentTime + deltaSeconds * getPlaybackSpeed());
  updateClock();
  updateMap();
  if (currentTime >= rangeEnd) {
    pause();
    return;
  }
  frameId = requestAnimationFrame(animate);
}

function startPause() {
  if (playing) {
    pause();
    return;
  }
  if (currentTime >= rangeEnd) currentTime = rangeStart;
  playing = true;
  lastFrameAt = null;
  ui.play.textContent = "Pause";
  frameId = requestAnimationFrame(animate);
}

function setSpeedLabel() {
  const speed = Number(getPlaybackSpeed().toPrecision(3));
  const label = speed === MIN_PLAYBACK_SPEED ? "1× · real time" : `${speed}×`;
  ui.speedValue.textContent = label;
  ui.speed.setAttribute("aria-valuetext", label);
}

function getPlaybackSpeed() {
  const sliderPosition = Number(ui.speed.value) / PLAYBACK_SPEED_SLIDER_STEPS;
  const logPosition = 1 - (1 - sliderPosition) ** PLAYBACK_SPEED_SLIDER_EASING;
  return MIN_PLAYBACK_SPEED * (playbackSpeedMax / MIN_PLAYBACK_SPEED) ** logPosition;
}

function setDefaultPlaybackSpeed() {
  const durations = tracks
    .filter((track) => track.timingReady && !track.error)
    .map((track) => track.completionDuration)
    .sort((first, second) => first - second);
  if (durations.length === 0) return;

  const middle = Math.floor(durations.length / 2);
  const medianDuration =
    durations.length % 2 === 0 ? (durations[middle - 1] + durations[middle]) / 2 : durations[middle];
  const defaultSpeed = Math.max(
    MIN_PLAYBACK_SPEED,
    Math.round((medianDuration / 60) / PLAYBACK_SPEED_DEFAULT_STEP) *
      PLAYBACK_SPEED_DEFAULT_STEP,
  );
  playbackSpeedMax = Math.max(
    5000,
    Math.ceil((defaultSpeed * 1.5) / PLAYBACK_SPEED_DEFAULT_STEP) *
      PLAYBACK_SPEED_DEFAULT_STEP,
  );
  const defaultLogPosition =
    Math.log(defaultSpeed / MIN_PLAYBACK_SPEED) /
    Math.log(playbackSpeedMax / MIN_PLAYBACK_SPEED);
  const defaultSliderPosition =
    (1 -
      (1 - defaultLogPosition) ** (1 / PLAYBACK_SPEED_SLIDER_EASING)) *
    PLAYBACK_SPEED_SLIDER_STEPS;

  ui.speed.value = String(Math.round(defaultSliderPosition));
  ui.speedMax.textContent = `${playbackSpeedMax}×`;
  setSpeedLabel();
}

function trackCoordinates(track) {
  return track.points.map((point) => [point.lat, point.lon]);
}

async function loadTrack(definition) {
  const track = {
    ...definition,
    durationSeconds: definition.timing?.durationSeconds ?? null,
    order: tracks.length,
    hasTimestamps: true,
    timingReady: false,
    visible: true,
    error: null,
    lastIndex: -1,
    gpsHolds: [],
    sourcePoints: null,
    sourceHasTimestamps: false,
  };
  tracks.push(track);
  track.fullLine = L.polyline([], {
    color: track.color,
    opacity: 0.28,
    weight: 1.0,
    renderer: L.canvas(),
  });
  track.progressLine = L.polyline([], {
    color: track.color,
    opacity: 0.95,
    weight: 1.5,
    renderer: L.canvas(),
  }).addTo(map);
  track.marker = L.marker([0, 0], {
    pane: "markerPane",
    icon: participantMarkerIcon(track),
    opacity: 0,
    keyboard: false,
  }).addTo(map);
  try {
    const response = await fetch(
      new URL(definition.file, definition.manifestUrl ?? trackManifestUrl),
    );
    if (!response.ok) throw new Error(`Could not load GPX (${response.status} ${response.statusText}).`);
    const parsed = parseGpx(await response.text());
    track.name = definition.name;
    track.sourcePoints = parsed.points;
    track.sourceHasTimestamps = parsed.hasTimestamps;
    configureGpsSpikeCorrection(track, ui.gpsSpikeCorrection.checked);
  } catch (error) {
    track.error = error instanceof Error ? error.message : "Could not load this GPX file.";
    track.points = [];
  }
  setTrackNamePinned(track, ui.pinNames.checked);
  track.card = trackCard(track);
  if (track.error) setTrackError(track, track.error);
  else setTrackTimes(track);
}

function sortParticipantList() {
  const sortedTracks = [...tracks].sort((first, second) => {
    if (first.timingReady !== second.timingReady) return first.timingReady ? -1 : 1;
    if (first.timingReady) {
      const firstDuration = first.completionDuration ?? first.absoluteEnd - first.absoluteStart;
      const secondDuration = second.completionDuration ?? second.absoluteEnd - second.absoluteStart;
      const durationDifference = firstDuration - secondDuration;
      if (durationDifference !== 0) return durationDifference;
    }
    return first.order - second.order;
  });
  ui.trackList.replaceChildren(...sortedTracks.map((track) => track.card));
}

function stitchAllDaysTimeline(events) {
  let timelineOffset = 0;
  allDaysTimelineEvents = [];
  for (const event of events) {
    const eventTracks = tracks.filter(
      (track) => track.eventId === event.id && track.timingReady && !track.error,
    );
    if (eventTracks.length === 0) continue;

    const eventStart = Math.min(...eventTracks.map((track) => track.absoluteStart));
    const eventEnd = Math.max(...eventTracks.map((track) => track.absoluteEnd));
    event.timelineStart = timelineOffset;
    event.timelineEnd = timelineOffset + eventEnd - eventStart;
    for (const track of eventTracks) {
      track.timelineOffset = timelineOffset + track.absoluteStart - eventStart;
      track.timelineEventEnd = event.timelineEnd;
    }
    allDaysTimelineEvents.push(event);
    timelineOffset += eventEnd - eventStart;
  }
}

function updateDisciplineFilterButtons() {
  for (const button of ui.disciplineFilters.querySelectorAll("[data-discipline]")) {
    const discipline = button.dataset.discipline;
    const disciplineTracks = tracks.filter((track) => track.discipline === discipline);
    const allVisible =
      disciplineTracks.length > 0 && disciplineTracks.every((track) => track.visible);
    button.disabled = disciplineTracks.length === 0;
    button.setAttribute("aria-pressed", String(allVisible));
    button.title = allVisible
      ? `Hide all ${discipline} participants`
      : `Show all ${discipline} participants`;
  }
}

function toggleDisciplineVisibility(discipline) {
  const disciplineTracks = tracks.filter((track) => (track.discipline === discipline || (track.discipline == "Formula" && discipline == "Windsurf")));
  if (disciplineTracks.length === 0) return;

  const visible = !disciplineTracks.every((track) => track.visible);
  for (const track of disciplineTracks) {
    track.visible = visible;
    track.card.querySelector(".track-visibility").checked = visible;
    syncTrackVisibility(track);
  }
  updateDisciplineFilterButtons();
  fitVisibleTracks();
  refreshTimeline();
  updateShareUrl();
}

function fitVisibleTracks() {
  if (isAllDaysMode()) {
    const hasVisibleTracks = (event) =>
      tracks.some(
        (track) =>
          track.eventId === event.id && track.visible && track.timingReady && !track.error,
      );
    const activeEvent = getCurrentAllDaysEvent();
    const currentEvent =
      (activeEvent && hasVisibleTracks(activeEvent) && activeEvent) ||
      allDaysTimelineEvents.find(hasVisibleTracks);
    if (!currentEvent) return false;
    const locations = tracks
      .filter(
        (track) =>
          track.eventId === currentEvent.id &&
          track.visible &&
          track.timingReady &&
          !track.error,
      )
      .flatMap((track) => {
        const state = findPosition(track, currentTime);
        return state ? [[state.position.lat, state.position.lon]] : [];
      });
    if (locations.length === 0) return false;
    const bounds = L.latLngBounds(locations);
    if (!bounds.isValid()) return false;
    map.fitBounds(bounds.pad(ALL_DAYS_CAMERA_MARGIN), {
      maxZoom: ALL_DAYS_CAMERA_MAX_ZOOM,
      animate: false,
    });
    map.invalidateSize({ pan: false });
    updateTilePrefetchMap();
    ui.mapArea.classList.add("map-ready");
    return true;
  }

  const visiblePoints = tracks
    .filter((track) => track.visible && !track.error)
    .flatMap((track) => track.points || []);
  const boundsPoints = visiblePoints.map((point) => [point.lat, point.lon]);
  if (syncLine) {
    boundsPoints.push([syncLine.start.lat, syncLine.start.lon]);
    boundsPoints.push([syncLine.end.lat, syncLine.end.lon]);
  }
  if (boundsPoints.length === 0) return false;
  const bounds = L.latLngBounds(boundsPoints);
  if (bounds.isValid()) {
    map.fitBounds(bounds.pad(0.08), { maxZoom: 15, animate: false });
    map.invalidateSize({ pan: false });
    ui.mapArea.classList.add("map-ready");
    return true;
  }
  return false;
}

ui.play.addEventListener("click", startPause);
ui.drawSyncLine.addEventListener("click", toggleSyncLineDrawing);
ui.disciplineFilters.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-discipline]");
  const discipline = button?.dataset.discipline;
  if (DISCIPLINES.includes(discipline)) toggleDisciplineVisibility(discipline);
});
ui.resetSyncLine.addEventListener("click", () => {
  if (!defaultSyncLine || isDefaultSyncLine(syncLine)) return;
  setSyncLine(copySyncLine(defaultSyncLine), true);
});
ui.toggleTrackDetails.addEventListener("click", () => {
  const expanded = ui.toggleTrackDetails.getAttribute("aria-expanded") !== "true";
  setTrackDetailsExpanded(expanded);
});
ui.advancedSettings.addEventListener("toggle", updateSyncLineVisibility);
map.on("click", handleSyncLineMapClick);
map.on("mousemove", handleSyncLineMapMove);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") cancelSyncLineDrawing();
});
ui.showFullTrack.addEventListener("change", () => {
  for (const track of tracks) {
    setLayerVisibility(
      track.fullLine,
      track.visible && isTrackInCurrentDay(track) && ui.showFullTrack.checked,
    );
  }
});
ui.pinNames.addEventListener("change", () => {
  for (const track of tracks) setTrackNamePinned(track, ui.pinNames.checked);
});
ui.leaderboardCollapse.addEventListener("click", () => {
  setLeaderboardCollapsed(ui.leaderboardCollapse.getAttribute("aria-expanded") === "true");
});
ui.gpsSpikeCorrection.addEventListener("change", () => {
  pause();
  for (const track of tracks) {
    configureGpsSpikeCorrection(track, ui.gpsSpikeCorrection.checked);
    setTrackSyncPoint(track, syncLine);
  }
  refreshTimeline(mode === "relative");
});
ui.reset.addEventListener("click", () => {
  pause();
  currentTime = mode === "relative" ? 0 : rangeStart;
  updateClock(true);
  updateMap(true);
});
ui.seek.addEventListener("input", () => {
  currentTime = rangeStart + Number(ui.seek.value);
  updateClock();
  updateMap(true);
});
ui.speed.addEventListener("input", setSpeedLabel);
ui.mode.addEventListener("change", () => {
  if (isAllDaysMode()) return;
  const progress = rangeEnd > rangeStart ? (currentTime - rangeStart) / (rangeEnd - rangeStart) : 0;
  mode = ui.mode.value;
  updateSyncLineControls();
  const bounds = getTimelineBounds();
  if (bounds) currentTime = bounds.start + progress * (bounds.end - bounds.start);
  refreshTimeline();
  updateShareUrl();
});

setSpeedLabel();
async function initialize() {
  try {
    const catalog = await loadCatalog();
    const viewState = resolveViewSelection(catalog);
    populateViewControls(catalog);
    bindViewControls();
    const manifest = isAllDaysMode()
      ? await loadAllDaysManifest(catalog)
      : await loadTrackManifest();
    const shareState = readShareState(manifest);
    if (viewSelection.kind === "racer") {
      mode = DEFAULT_MODE;
      ui.mode.value = DEFAULT_MODE;
      ui.mode.disabled = true;
    } else if (isAllDaysMode()) {
      mode = "absolute";
      ui.mode.value = mode;
      ui.mode.disabled = true;
    } else {
      mode = shareState.mode;
      ui.mode.value = mode;
      ui.mode.disabled = false;
    }
    ui.modeControl.hidden = isAllDaysMode();
    defaultSyncLine = copySyncLine(manifest.syncLine);
    const definitions = manifest.tracks;
    ui.trackCount.textContent = String(definitions.length);
    await Promise.all(definitions.map((definition) => loadTrack(definition)));
    const coursePoints = tracks
      .filter((track) => !track.error && track.points.length > 0)
      .flatMap((track) => track.points);
    if (coursePoints.length > 0) {
      triangulationContext = createTwoCenterContext(coursePoints, defaultSyncLine);
    }
    for (const track of tracks) {
      calculateTrackCompletion(track, track.eventSyncLine ?? defaultSyncLine);
    }
    if (isAllDaysMode()) stitchAllDaysTimeline(manifest.events);
    sortParticipantList();
    ui.toggleTrackDetails.disabled = false;
    if (shareState.participantNames) {
      for (const track of tracks) {
        track.visible = shareState.participantNames.has(track.name);
        track.card.querySelector(".track-visibility").checked = track.visible;
      }
    }
    updateDisciplineFilterButtons();
    syncLineLayer = L.polyline([], {
      color: "#ffffff",
      opacity: 0.95,
      weight: 3,
      dashArray: "8 6",
      renderer: markerRenderer,
    });
    setSyncLine(shareState.syncLine);
    for (const track of tracks) {
      if (!track.visible) syncTrackVisibility(track);
    }
    updateSyncLineControls();
    setDefaultPlaybackSpeed();
    fitVisibleTracks();
    shareStateReady = true;
    refreshTimeline(true);
    updateShareUrl();
    const warnings = [viewState.warning, shareState.warning].filter(Boolean).join(" ");
    if (warnings) {
      ui.status.textContent = [ui.status.textContent, warnings].filter(Boolean).join(" ");
    }
    ui.gpsSpikeCorrection.disabled = false;
  } catch (error) {
    ui.trackCount.textContent = "0";
    ui.status.textContent = error instanceof Error ? error.message : "Could not load the track manifest.";
  }
}

initialize();
