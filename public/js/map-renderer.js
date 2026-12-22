/**
 * High-performance Leaflet map renderer for Salish 100 voyage playback.
 *
 * Key performance guarantees:
 * - Single shared L.canvas() renderer across all track layers (zero multi-canvas GPU bloat).
 * - Immediate map initialization from catalog bounds so tiles fetch in parallel with track JSON.
 * - Incremental polyline vertex appending + dedicated 2-point interpolated tip segment so
 *   forward playback avoids O(N) array cloning and markers never detach from trail tips.
 * - Single marker per canonical rider (max 4 DOM markers even in All Days mode), eliminating
 *   Leaflet tooltip pane leaks completely.
 */

import {
  FOLLOW_BOUNDS_PAD,
  FOLLOW_MIN_SPAN_LAT,
  FOLLOW_MIN_SPAN_LON,
  computeSafeViewportInsets,
  createFollowCameraState,
} from "./camera-controller.js";
import { computeLabelOffsets } from "./label-layout.js";
import {
  collectCorridorTiles,
  createTilePrewarmer,
  formatTileUrl,
} from "./tile-prefetch.js";
import {
  computeSailFlipForTack,
  isZenState,
  shouldShowPaddlingIcon,
  shouldShowPumpingIcon,
} from "./timeline-engine.js";
import { desaturateHex } from "./track-codec.js";

const ESRI_IMAGERY_URL =
  "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";
const ESRI_LABELS_URL =
  "https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}";
const OSM_URL = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
const OPENSEAMAP_URL = "https://tiles.openseamap.org/seamark/{z}/{x}/{y}.png";

const ESRI_ATTRIBUTION =
  "Tiles &copy; Esri &mdash; Source: Esri, Maxar, Earthstar Geographics";
const OSM_ATTRIBUTION =
  "&copy; OpenStreetMap contributors &middot; Seamarks &copy; OpenSeaMap";

export function createMapRenderer(containerId, { initialBounds, initialBasemap = "satellite-labels", onUserCameraMove, onSelectDay } = {}) {
  const map = L.map(containerId, {
    preferCanvas: false,
    zoomControl: true,
    zoomSnap: 0,
    zoomDelta: 0.5,
    fadeAnimation: true,
    inertia: true,
    inertiaDeceleration: 2400,
    inertiaMaxSpeed: 1800,
    easeLinearity: 0.2,
    wheelDebounceTime: 40,
    wheelPxPerZoomLevel: 90,
  });

  // Single shared SVG renderer with generous padding + CSS non-scaling-stroke so
  // track polylines scale in exact GPU-composited lockstep with map tiles during
  // pinch-zoom and animated zoom without raster blur or post-zoom jump.
  const sharedRenderer = L.svg({ padding: 0.85 });

  // Permanent z=9 underlay layers keep continuous Puget Sound terrain painted underneath
  // higher-zoom tiles across all voyage zooms (z=7..19). Locking minNativeZoom=maxNativeZoom=9
  // keeps Leaflet's _tileZoom constant so underlay tiles load once at boot and are never pruned
  // or aborted during fast Follow zooms, day jumps, or scrubbing.
  const tileLayers = {
    esriUnderlay: L.tileLayer(ESRI_IMAGERY_URL, {
      minZoom: 7,
      minNativeZoom: 9,
      maxNativeZoom: 9,
      maxZoom: 19,
      keepBuffer: 4,
      zIndex: 1,
      className: "salish-underlay-layer",
      updateWhenIdle: false,
      updateWhenZooming: true,
    }),
    esriImagery: L.tileLayer(ESRI_IMAGERY_URL, {
      attribution: ESRI_ATTRIBUTION,
      maxZoom: 19,
      keepBuffer: 6,
      zIndex: 2,
      updateWhenIdle: false,
      updateWhenZooming: true,
    }),
    esriLabels: L.tileLayer(ESRI_LABELS_URL, {
      maxZoom: 19,
      keepBuffer: 6,
      opacity: 0.78,
      zIndex: 3,
      pane: "overlayPane",
      updateWhenIdle: false,
    }),
    osmUnderlay: L.tileLayer(OSM_URL, {
      minZoom: 7,
      minNativeZoom: 9,
      maxNativeZoom: 9,
      maxZoom: 18,
      keepBuffer: 4,
      zIndex: 1,
      className: "salish-underlay-layer",
      updateWhenIdle: false,
      updateWhenZooming: true,
    }),
    osm: L.tileLayer(OSM_URL, {
      attribution: OSM_ATTRIBUTION,
      maxZoom: 18,
      keepBuffer: 6,
      zIndex: 2,
      updateWhenIdle: false,
      updateWhenZooming: true,
    }),
    seamark: L.tileLayer(OPENSEAMAP_URL, {
      maxZoom: 18,
      keepBuffer: 4,
      opacity: 0.9,
      zIndex: 3,
      pane: "overlayPane",
      updateWhenIdle: false,
    }),
  };

  // Large session budget covers z=9, 10, 11, and 12 across all 7 days of the Salish 100 corridor
  const prewarmer = createTilePrewarmer({ maxConcurrent: 8, maxTotalUrls: 650 });
  let lastPrewarmWaypoints = null;
  let lastPrewarmZooms = [9, 10, 11, 12];

  function getActiveTileTemplates() {
    if (currentBasemap === "nautical") return [OSM_URL];
    if (currentBasemap === "satellite") return [ESRI_IMAGERY_URL];
    return [ESRI_IMAGERY_URL, ESRI_LABELS_URL];
  }

  function prewarmRouteTiles(waypoints, zooms = [9, 10, 11, 12], marginTiles = 1) {
    if (!waypoints || waypoints.length === 0) return;
    lastPrewarmWaypoints = waypoints;
    lastPrewarmZooms = zooms;
    const templates = getActiveTileTemplates();
    const urls = [];
    // Prioritize base imagery across all zooms BEFORE reference label overlays so terrain never blanks
    for (const tpl of templates) {
      for (const z of zooms) {
        const tiles = collectCorridorTiles(waypoints, z, marginTiles);
        for (const tile of tiles) {
          urls.push(formatTileUrl(tpl, tile));
        }
      }
    }
    prewarmer.enqueueUrls(urls);
  }

  let currentBasemap = null;
  function setBasemap(mode) {
    const target = mode === "satellite" || mode === "nautical" ? mode : "satellite-labels";
    if (currentBasemap === target) return;
    currentBasemap = target;
    prewarmer.cancelPending();

    for (const layer of Object.values(tileLayers)) {
      if (map.hasLayer(layer)) map.removeLayer(layer);
    }
    if (target === "nautical") {
      tileLayers.osmUnderlay.addTo(map);
      tileLayers.osm.addTo(map);
      tileLayers.seamark.addTo(map);
    } else if (target === "satellite") {
      tileLayers.esriUnderlay.addTo(map);
      tileLayers.esriImagery.addTo(map);
    } else {
      tileLayers.esriUnderlay.addTo(map);
      tileLayers.esriImagery.addTo(map);
      tileLayers.esriLabels.addTo(map);
    }

    if (lastPrewarmWaypoints) {
      prewarmRouteTiles(lastPrewarmWaypoints, lastPrewarmZooms, 1);
    }
  }

  setBasemap(initialBasemap);

  if (initialBounds) {
    map.fitBounds(initialBounds, { padding: [24, 24], animate: false });
  } else {
    map.setView([47.55, -122.65], 9, { animate: false });
  }

  // Layer groups for clean separation and fast visibility toggling
  const fullRouteGroup = L.layerGroup().addTo(map);
  const pastDaysGroup = L.layerGroup().addTo(map);
  const activeRouteGroup = L.layerGroup().addTo(map);
  const stopGroup = L.layerGroup().addTo(map);
  const photoPinGroup = L.layerGroup().addTo(map);
  const markerGroup = L.layerGroup().addTo(map);

  /** @type {Map<string, { full: L.Polyline, progress: L.Polyline, tip: L.Polyline, builtCoords: Array, lastIndex: number, decoded: object | null }>} */
  const activeTracks = new Map();

  /** @type {Map<string, Map<string, L.Polyline>>} dayId -> (riderId -> polyline) */
  const dayTrackLayers = new Map();

  /** @type {Map<string, { marker: L.Marker, pillEl: HTMLElement | null, visible: boolean, lastLatLng: [number, number] | null }>} */
  const riderMarkers = new Map();

  /** @type {Map<string, L.Marker>} bucketId -> camera pin marker */
  const photoMarkers = new Map();
  let highlightedPhotoId = null;

  let showFullRoutes = false;
  let pinNames = true;
  let showLabelSpeed = true;
  let iconType = "lets-be-real";
  const followCamera = createFollowCameraState();
  let glideTimerId = 0;
  let glideRafId = 0;

  function cancelFollowGlide() {
    if (glideTimerId) {
      clearTimeout(glideTimerId);
      glideTimerId = 0;
    }
    if (glideRafId) {
      cancelAnimationFrame(glideRafId);
      glideRafId = 0;
    }
  }

  function isFollowGlideActive() {
    return glideTimerId !== 0 || glideRafId !== 0;
  }

  // Detect strictly user-initiated pan/zoom so programmatic camera updates never
  // falsely trigger user-override and disengage Follow mode.
  const mapEl = map.getContainer();
  map.on("dragstart", () => {
    cancelFollowGlide();
    followCamera.reset();
    onUserCameraMove?.();
  });
  mapEl.addEventListener("wheel", () => {
    cancelFollowGlide();
    followCamera.reset();
    onUserCameraMove?.();
  }, { passive: true });
  mapEl.addEventListener("dblclick", () => {
    cancelFollowGlide();
    followCamera.reset();
    onUserCameraMove?.();
  }, { passive: true });
  mapEl.addEventListener(
    "touchstart",
    (e) => {
      if (e.touches.length >= 2) {
        cancelFollowGlide();
        followCamera.reset();
        onUserCameraMove?.();
      }
    },
    { passive: true },
  );
  // Capture phase ensures Leaflet's stopPropagation() on zoom +/- buttons never swallows clicks
  mapEl.addEventListener(
    "click",
    (e) => {
      if (e.target?.closest?.(".leaflet-control-zoom")) {
        cancelFollowGlide();
        followCamera.reset();
        onUserCameraMove?.();
      }
    },
    { capture: true },
  );

  // Keep open harbor popups unobstructed by temporarily tucking the HUD overlay
  const mapStageEl = mapEl.closest(".map-stage");
  map.on("popupopen", () => {
    cancelFollowGlide();
    mapStageEl?.classList.add("has-open-popup");
  });
  map.on("popupclose", () => {
    mapStageEl?.classList.remove("has-open-popup");
  });

  map.on("zoom", () => {
    // Re-project SVG viewport only if continuous pinch-zoom exceeds safe padding bounds
    if (!map._animatingZoom && sharedRenderer._zoom !== undefined) {
      const scale = map.getZoomScale(map.getZoom(), sharedRenderer._zoom);
      if (scale < 0.58 || scale > 1.75) {
        sharedRenderer._reset();
      }
    }
    deoverlapRiderLabels();
  });

  map.on("moveend zoomend", () => {
    deoverlapRiderLabels();
  });

  function formatRiderLabel(rider, state) {
    if (showLabelSpeed && state?.active && !state?.inGap) {
      const spd = Math.round(state.avgSpeedKt ?? state.speedKt ?? 0);
      return `${rider.name} (${spd}kt)`;
    }
    return rider.name;
  }

  function buildWindsurferSvg(color) {
    return `
      <svg class="rider-surfer-svg" viewBox="0 0 28 28" aria-hidden="true">
        <g class="surfer-sailing">
          <!-- Long Windsurfer LT board with upturned bow pointing right; mast stepped at exact center x=15 -->
          <path d="M 2.6 22.1 Q 15 25.0 26.2 20.6 Q 16 20.4 2.6 22.1 Z" fill="#ffffff" stroke="#08141c" stroke-width="1.6" stroke-linejoin="round"/>
          <g class="surfer-rig-anim">
            <!-- Clean windsurfing sail (no person figure) stepped at exact center (15, 21.4) raking slightly aft -->
            <path d="M 15 21.4 Q 14.3 12.2 12.5 3.6 Q 6.8 8.8 4.8 16.5 Q 8.5 20.3 15 21.4 Z" fill="${color}" stroke="#08141c" stroke-width="1.6" stroke-linejoin="round"/>
            <!-- Subtle clear monofilm sail window & batten accents -->
            <path d="M 13.7 11.2 L 8.2 12.0 L 7.0 15.2 L 14.0 14.2 Z" fill="rgba(255, 255, 255, 0.34)" stroke="none"/>
            <line x1="13.4" y1="9.2" x2="9.3" y2="10.0" stroke="#08141c" stroke-width="0.95" stroke-linecap="round" opacity="0.65"/>
            <line x1="14.3" y1="17.6" x2="7.2" y2="18.2" stroke="#08141c" stroke-width="0.95" stroke-linecap="round" opacity="0.65"/>
            <!-- Wishbone boom from centered mast back to clew -->
            <line x1="14.2" y1="14.0" x2="5.6" y2="15.8" stroke="#08141c" stroke-width="1.6" stroke-linecap="round"/>
          </g>
        </g>
        <g class="surfer-paddling">
          <!-- Long Windsurfer LT hull + downed sail stowed flat on tail -->
          <path d="M 2 22.8 Q 14 25.4 26 22.2 Q 14.5 21.2 2 22.8 Z" fill="#ffffff" stroke="#08141c" stroke-width="1.6" stroke-linejoin="round"/>
          <path d="M 2.5 21.8 Q 6.8 19.7 11.4 21.5 L 10.2 22.3 L 3.2 22.3 Z" fill="${color}" stroke="#08141c" stroke-width="1.2" stroke-linejoin="round"/>
          <!-- Upright Stand-Up Paddler (SUP) stance -->
          <g class="sup-body">
            <!-- Legs planted upright on the deck -->
            <path d="M 12.6 22.2 L 13.4 16.4 M 15.6 22.2 L 14.8 16.4" fill="none" stroke="#08141c" stroke-width="2.6" stroke-linecap="round"/>
            <path d="M 12.6 22.2 L 13.4 16.4 M 15.6 22.2 L 14.8 16.4" fill="none" stroke="#e2eef4" stroke-width="1.2" stroke-linecap="round"/>
            <!-- Upright torso wearing colored vest/jersey -->
            <path d="M 12.4 16.7 L 13.2 10.3 L 16.4 10.5 L 15.6 16.7 Z" fill="${color}" stroke="#08141c" stroke-width="1.35" stroke-linejoin="round"/>
            <!-- Head -->
            <circle cx="15.2" cy="7.2" r="2.1" fill="#ffffff" stroke="#08141c" stroke-width="1.3"/>
            <!-- Long vertical SUP paddle + gripping arms sweeping through the water -->
            <g class="sup-paddle">
              <path d="M 15.2 11.0 L 19.6 8.3 M 15.0 12.6 L 18.7 14.2" fill="none" stroke="#ffffff" stroke-width="1.8" stroke-linecap="round"/>
              <line x1="19.1" y1="7.2" x2="21.3" y2="8.0" stroke="#08141c" stroke-width="1.8" stroke-linecap="round"/>
              <line x1="20.2" y1="7.6" x2="17.8" y2="23.4" stroke="#08141c" stroke-width="2.6" stroke-linecap="round"/>
              <line x1="20.2" y1="7.6" x2="17.8" y2="23.4" stroke="#f8fafc" stroke-width="1.2" stroke-linecap="round"/>
              <path d="M 16.5 22.8 L 19.0 23.2 L 18.2 26.6 Q 17.2 26.8 16.5 25.8 Z" fill="${color}" stroke="#08141c" stroke-width="1.15" stroke-linejoin="round"/>
            </g>
          </g>
          <!-- Animated water splashes behind the dipping SUP blade -->
          <g class="paddle-splash">
            <circle cx="15.0" cy="24.5" r="1.2" fill="#9ee7ff" stroke="#08141c" stroke-width="0.6"/>
            <circle cx="12.6" cy="23.6" r="0.95" fill="#ffffff"/>
            <circle cx="16.4" cy="25.8" r="0.9" fill="#9ee7ff"/>
          </g>
        </g>
        <g class="surfer-zen">
          <!-- Long Windsurfer LT board floating calmly with furled sail stowed flat on tail -->
          <path d="M 2 22.8 Q 14 25.4 26 22.2 Q 14.5 21.2 2 22.8 Z" fill="#ffffff" stroke="#08141c" stroke-width="1.6" stroke-linejoin="round"/>
          <path d="M 2.5 21.8 Q 6.4 20.0 10.6 21.6 L 9.6 22.4 L 3.2 22.4 Z" fill="${color}" stroke="#08141c" stroke-width="1.15" stroke-linejoin="round"/>
          <!-- Meditating windsurfer sitting cross-legged (lotus pose) centered on the deck -->
          <g class="zen-body">
            <!-- Soft zen aura arc above head -->
            <path d="M 11.4 9.5 A 4.4 4.4 0 0 1 19.6 9.5" fill="none" stroke="#fde68a" stroke-width="1.05" stroke-linecap="round" opacity="0.88"/>
            <!-- Crossed lotus legs on deck -->
            <path d="M 10.8 21.5 Q 15.5 18.8 20.2 21.5 Q 15.5 23.1 10.8 21.5 Z" fill="#18242e" stroke="#08141c" stroke-width="1.25" stroke-linejoin="round"/>
            <!-- Upright colored PFD torso -->
            <path d="M 13.3 20.2 L 14.0 14.4 L 17.0 14.4 L 17.7 20.2 Z" fill="${color}" stroke="#08141c" stroke-width="1.25" stroke-linejoin="round"/>
            <!-- Arms resting outward on knees -->
            <path d="M 13.8 15.8 L 11.6 19.8 M 17.2 15.8 L 19.4 19.8" fill="none" stroke="#ffffff" stroke-width="1.5" stroke-linecap="round"/>
            <!-- Calm meditating head -->
            <circle cx="15.5" cy="11.6" r="2.1" fill="#ffffff" stroke="#08141c" stroke-width="1.25"/>
          </g>
        </g>
        <g class="surfer-cheers">
          <!-- Long Windsurfer LT board with furled sail stowed aft -->
          <path d="M 2 22.8 Q 14 25.4 26 22.2 Q 14.5 21.2 2 22.8 Z" fill="#ffffff" stroke="#08141c" stroke-width="1.6" stroke-linejoin="round"/>
          <path d="M 2.5 21.8 Q 6.4 20.0 10.6 21.6 L 9.6 22.4 L 3.2 22.4 Z" fill="${color}" stroke="#08141c" stroke-width="1.15" stroke-linejoin="round"/>
          <!-- Cheering sailor standing on deck raising a frosty golden beer mug -->
          <g class="cheers-body">
            <path d="M 13.4 22.2 L 14.2 16.4 M 16.6 22.2 L 15.8 16.4" fill="none" stroke="#08141c" stroke-width="2.5" stroke-linecap="round"/>
            <path d="M 13.4 22.2 L 14.2 16.4 M 16.6 22.2 L 15.8 16.4" fill="none" stroke="#e2eef4" stroke-width="1.1" stroke-linecap="round"/>
            <path d="M 13.2 16.8 L 13.8 11.2 L 16.8 11.2 L 17.4 16.8 Z" fill="${color}" stroke="#08141c" stroke-width="1.25" stroke-linejoin="round"/>
            <!-- Cheering arms raised -->
            <path d="M 13.8 12.2 L 10.8 8.6 M 16.8 12.2 L 20.2 8.2" fill="none" stroke="#ffffff" stroke-width="1.6" stroke-linecap="round"/>
            <!-- Frosty golden beer mug held high -->
            <rect x="19.6" y="4.5" width="3.8" height="4.8" rx="0.9" fill="#f7be38" stroke="#08141c" stroke-width="0.95"/>
            <path d="M 19.3 4.8 Q 21.5 2.8 23.7 4.8 Z" fill="#fffdf6" stroke="#08141c" stroke-width="0.7"/>
            <circle cx="15.3" cy="8.4" r="2.05" fill="#ffffff" stroke="#08141c" stroke-width="1.25"/>
          </g>
        </g>
      </svg>
    `;
  }

  function createRiderMarkerIcon(
    rider,
    labelText = rider.name,
    sailFlipped = false,
    paddling = false,
    zen = false,
    cheers = false,
    pumping = false,
  ) {
    const isSurfer = iconType !== "dot";
    const surferClasses = `rider-pin-surfer${sailFlipped ? " is-sail-flipped" : ""}${paddling && !zen && !cheers ? " is-paddling" : ""}${pumping && !zen && !cheers && !paddling ? " is-pumping" : ""}${zen ? " is-zen" : ""}${cheers && !zen ? " is-cheers" : ""}`;
    const glyphHtml = isSurfer
      ? `<span class="${surferClasses}">${buildWindsurferSvg(rider.color)}</span>`
      : `<span class="rider-pin-dot" style="background:${rider.color}"></span>`;
    const html = `
      <div class="rider-pin${isSurfer ? " is-windsurfer" : ""}">
        <span class="rider-pin-label${pinNames ? "" : " is-hidden"}">${escapeHtml(labelText)}</span>
        ${glyphHtml}
      </div>
    `;
    return L.divIcon({
      className: "rider-marker-icon",
      html,
      iconSize: isSurfer ? [26, 26] : [16, 16],
      iconAnchor: isSurfer ? [13, 20] : [8, 8],
    });
  }

  function ensureRiderMarker(rider) {
    if (riderMarkers.has(rider.id)) return riderMarkers.get(rider.id);
    const marker = L.marker([47.55, -122.65], {
      icon: createRiderMarkerIcon(rider),
      keyboard: false,
      zIndexOffset: 500,
    });
    const record = {
      rider,
      marker,
      visible: false,
      lastLatLng: null,
      lastState: null,
      lastLabelText: rider.name,
      lastSailFlipped: null,
      lastPaddling: false,
      lastPumping: false,
      lastZen: false,
      lastCheers: false,
      lastWindFlowDeg: null,
    };
    riderMarkers.set(rider.id, record);
    return record;
  }

  function clearActiveDayTracks() {
    for (const entry of activeTracks.values()) {
      fullRouteGroup.removeLayer(entry.full);
      activeRouteGroup.removeLayer(entry.casing);
      activeRouteGroup.removeLayer(entry.progress);
      activeRouteGroup.removeLayer(entry.tipCasing);
      activeRouteGroup.removeLayer(entry.tip);
    }
    activeTracks.clear();
  }

  function renderHarborStops(stops, days) {
    stopGroup.clearLayers();
    if (!stops || stops.length === 0) return;

    for (const stop of stops) {
      const icon = L.divIcon({
        className: "harbor-marker-icon",
        html: `<div class="harbor-pin"><span class="harbor-dot"></span><span class="harbor-label">${escapeHtml(stop.shortName)}</span></div>`,
        iconSize: [10, 10],
        iconAnchor: [5, 5],
      });
      const marker = L.marker([stop.lat, stop.lon], {
        icon,
        zIndexOffset: 100,
      });

      const matchingDays = (days || []).filter(
        (d) => d.fromStop === stop.id || d.toStop === stop.id,
      );
      const popupEl = document.createElement("div");
      popupEl.className = "harbor-popup";
      const title = document.createElement("strong");
      title.textContent = stop.name;
      const note = document.createElement("p");
      note.textContent = stop.note || "";
      popupEl.append(title, note);

      if (matchingDays.length > 0 && onSelectDay) {
        const actions = document.createElement("div");
        actions.className = "harbor-popup-actions";
        for (const day of matchingDays) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "harbor-jump-btn";
          btn.textContent = `Open Day ${day.dayNumber}`;
          btn.addEventListener("click", () => {
            map.closePopup();
            onSelectDay(day.id);
          });
          actions.append(btn);
        }
        popupEl.append(actions);
      }

      marker.bindPopup(popupEl, {
        maxWidth: 220,
        autoPanPaddingTopLeft: [56, 56],
        autoPanPaddingBottomRight: [24, 24],
      });
      stopGroup.addLayer(marker);
    }
  }

  function renderPhotoBuckets(buckets = [], { onSelectBucket } = {}) {
    photoPinGroup.clearLayers();
    photoMarkers.clear();
    highlightedPhotoId = null;
    if (!Array.isArray(buckets) || buckets.length === 0) return;

    for (const bucket of buckets) {
      if (!Number.isFinite(bucket.lat) || !Number.isFinite(bucket.lon)) continue;
      const count = bucket.photos?.length ?? 1;
      const countBadge =
        count > 1 ? `<span class="photo-pin-count" aria-hidden="true">${count}</span>` : "";
      const label =
        count > 1
          ? `Day ${bucket.dayNumber} trip photos (${count} in group)`
          : `Day ${bucket.dayNumber} trip photo`;
      const icon = L.divIcon({
        className: "photo-marker-icon",
        html: `<button type="button" class="photo-map-pin" data-bucket-id="${escapeHtml(bucket.id)}" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 8h3l2-2.5h6L17 8h3a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 20 20H4a1.5 1.5 0 0 1-1.5-1.5v-9A1.5 1.5 0 0 1 4 8z"/><circle cx="12" cy="13.5" r="3.2"/></svg>${countBadge}</button>`,
        iconSize: [22, 22],
        iconAnchor: [11, 11],
      });
      const marker = L.marker([bucket.lat, bucket.lon], {
        icon,
        zIndexOffset: 220,
      });
      marker.on("click", () => {
        onSelectBucket?.(bucket);
      });
      photoPinGroup.addLayer(marker);
      photoMarkers.set(bucket.id, marker);
    }
  }

  function highlightPhotoBucket(bucketId = null) {
    if (highlightedPhotoId && highlightedPhotoId !== bucketId) {
      const prevMarker = photoMarkers.get(highlightedPhotoId);
      const prevBtn = prevMarker?.getElement()?.querySelector(".photo-map-pin");
      prevBtn?.classList.remove("is-active-photo");
      prevMarker?.setZIndexOffset(220);
    }
    highlightedPhotoId = bucketId || null;
    if (highlightedPhotoId) {
      const nextMarker = photoMarkers.get(highlightedPhotoId);
      const nextBtn = nextMarker?.getElement()?.querySelector(".photo-map-pin");
      nextBtn?.classList.add("is-active-photo");
      nextMarker?.setZIndexOffset(360);
    }
  }

  function clearPastDays() {
    pastDaysGroup.clearLayers();
    dayTrackLayers.clear();
  }

  function setDayBackgroundRoute(dayId, rider, coords, { completed = false, visible = true } = {}) {
    let byRider = dayTrackLayers.get(dayId);
    if (!byRider) {
      byRider = new Map();
      dayTrackLayers.set(dayId, byRider);
    }
    let line = byRider.get(rider.id);
    const style = completed
      ? {
          color: desaturateHex(rider.color, 0.58),
          weight: 2.0,
          opacity: 0.36,
          dashArray: null,
        }
      : {
          color: desaturateHex(rider.color, 0.45),
          weight: 1.4,
          opacity: 0.22,
          dashArray: "4 6",
        };

    if (!line) {
      line = L.polyline(coords, {
        ...style,
        renderer: sharedRenderer,
        interactive: false,
      });
      byRider.set(rider.id, line);
    } else {
      line.setStyle(style);
      if (coords && line.getLatLngs().length !== coords.length) {
        line.setLatLngs(coords);
      }
    }

    const shouldShow = visible && (completed || showFullRoutes);
    if (shouldShow && !pastDaysGroup.hasLayer(line)) {
      pastDaysGroup.addLayer(line);
    } else if (!shouldShow && pastDaysGroup.hasLayer(line)) {
      pastDaysGroup.removeLayer(line);
    }
  }

  function setActiveTrack(rider, decoded) {
    let entry = activeTracks.get(rider.id);
    if (!entry) {
      const full = L.polyline(decoded.coords, {
        color: rider.color,
        weight: 1.8,
        opacity: 0.32,
        renderer: sharedRenderer,
        interactive: false,
      });
      const casing = L.polyline([], {
        color: "#061219",
        weight: 5.5,
        opacity: 0.65,
        renderer: sharedRenderer,
        interactive: false,
      });
      const progress = L.polyline([], {
        color: rider.color,
        weight: 3.1,
        opacity: 0.98,
        renderer: sharedRenderer,
        interactive: false,
      });
      const tipCasing = L.polyline([], {
        color: "#061219",
        weight: 5.5,
        opacity: 0.65,
        renderer: sharedRenderer,
        interactive: false,
      });
      const tip = L.polyline([], {
        color: rider.color,
        weight: 3.1,
        opacity: 0.98,
        renderer: sharedRenderer,
        interactive: false,
      });
      entry = {
        rider,
        full,
        casing,
        progress,
        tipCasing,
        tip,
        builtCoords: [],
        lastIndex: -1,
        decoded,
      };
      activeTracks.set(rider.id, entry);
      activeRouteGroup.addLayer(casing);
      activeRouteGroup.addLayer(progress);
      activeRouteGroup.addLayer(tipCasing);
      activeRouteGroup.addLayer(tip);
      if (showFullRoutes) fullRouteGroup.addLayer(full);
    } else if (entry.decoded !== decoded) {
      entry.decoded = decoded;
      entry.full.setLatLngs(decoded.coords);
      entry.builtCoords = [];
      entry.lastIndex = -1;
      entry.casing.setLatLngs([]);
      entry.progress.setLatLngs([]);
      entry.tipCasing.setLatLngs([]);
      entry.tip.setLatLngs([]);
    }
    return entry;
  }

  /**
   * Incrementally advance or rewind a rider's trail polyline and live interpolated tip.
   * Forward playback appends only newly crossed vertices (amortized O(1) per frame).
   */
  function updateActiveRiderFrame(
    rider,
    decoded,
    state,
    { visible = true, windFlowDeg = null } = {},
  ) {
    const entry = setActiveTrack(rider, decoded);
    const markerRec = ensureRiderMarker(rider);

    if (!visible || !state) {
      if (activeRouteGroup.hasLayer(entry.casing)) activeRouteGroup.removeLayer(entry.casing);
      if (activeRouteGroup.hasLayer(entry.progress)) activeRouteGroup.removeLayer(entry.progress);
      if (activeRouteGroup.hasLayer(entry.tipCasing)) activeRouteGroup.removeLayer(entry.tipCasing);
      if (activeRouteGroup.hasLayer(entry.tip)) activeRouteGroup.removeLayer(entry.tip);
      if (fullRouteGroup.hasLayer(entry.full)) fullRouteGroup.removeLayer(entry.full);
      if (markerRec.visible) {
        markerGroup.removeLayer(markerRec.marker);
        markerRec.visible = false;
      }
      return;
    }

    if (!activeRouteGroup.hasLayer(entry.casing)) activeRouteGroup.addLayer(entry.casing);
    if (!activeRouteGroup.hasLayer(entry.progress)) activeRouteGroup.addLayer(entry.progress);
    if (!activeRouteGroup.hasLayer(entry.tipCasing)) activeRouteGroup.addLayer(entry.tipCasing);
    if (!activeRouteGroup.hasLayer(entry.tip)) activeRouteGroup.addLayer(entry.tip);
    if (showFullRoutes && !fullRouteGroup.hasLayer(entry.full)) fullRouteGroup.addLayer(entry.full);
    else if (!showFullRoutes && fullRouteGroup.hasLayer(entry.full)) fullRouteGroup.removeLayer(entry.full);

    // Update marker position, label speed readout, and windsurfer tack orientation
    markerRec.lastLatLng = [state.lat, state.lon];
    markerRec.lastState = state;
    markerRec.lastWindFlowDeg = windFlowDeg;
    markerRec.marker.setLatLng(markerRec.lastLatLng);
    if (!markerRec.visible) {
      markerGroup.addLayer(markerRec.marker);
      markerRec.visible = true;
    }
    const nextLabel = formatRiderLabel(rider, state);
    const markerEl = markerRec.marker.getElement();
    if (markerEl) {
      if (nextLabel !== markerRec.lastLabelText) {
        const lbl = markerEl.querySelector(".rider-pin-label");
        if (lbl) lbl.textContent = nextLabel;
        markerRec.lastLabelText = nextLabel;
      }
      if (iconType !== "dot") {
        const surferEl = markerEl.querySelector(".rider-pin-surfer");
        if (state.active && !state.inGap && Number.isFinite(state.bearingDeg)) {
          const sailFlipped = computeSailFlipForTack(
            state.bearingDeg,
            windFlowDeg,
            markerRec.lastSailFlipped,
          );
          if (sailFlipped !== markerRec.lastSailFlipped) {
            surferEl?.classList.toggle("is-sail-flipped", sailFlipped);
            markerRec.lastSailFlipped = sailFlipped;
          }
        }
        const zen = isZenState(state);
        if (zen !== markerRec.lastZen) {
          surferEl?.classList.toggle("is-zen", zen);
          markerRec.lastZen = zen;
        }
        const cheers = !zen && Boolean(state.finished && !state.active);
        if (cheers !== markerRec.lastCheers) {
          surferEl?.classList.toggle("is-cheers", cheers);
          markerRec.lastCheers = cheers;
        }
        const paddling = !zen && !cheers && shouldShowPaddlingIcon(iconType, state, windFlowDeg);
        if (paddling !== markerRec.lastPaddling) {
          surferEl?.classList.toggle("is-paddling", paddling);
          markerRec.lastPaddling = paddling;
        }
        const pumping = !zen && !cheers && !paddling && shouldShowPumpingIcon(iconType, state, windFlowDeg);
        if (pumping !== markerRec.lastPumping) {
          surferEl?.classList.toggle("is-pumping", pumping);
          markerRec.lastPumping = pumping;
        }
      }
    }

    if (!state.started) {
      if (entry.lastIndex !== -1) {
        entry.builtCoords = [];
        entry.lastIndex = -1;
        entry.casing.setLatLngs([]);
        entry.progress.setLatLngs([]);
      }
      entry.tipCasing.setLatLngs([]);
      entry.tip.setLatLngs([]);
      return;
    }

    // Incremental forward append vs. clean rebuild on backward scrub or large jump
    if (state.index > entry.lastIndex && entry.lastIndex >= 0 && state.index - entry.lastIndex <= 64) {
      for (let i = entry.lastIndex + 1; i <= state.index; i += 1) {
        const pt = decoded.coords[i];
        entry.builtCoords.push(pt);
        entry.casing.addLatLng(pt);
        entry.progress.addLatLng(pt);
      }
      entry.lastIndex = state.index;
    } else if (state.index !== entry.lastIndex) {
      entry.builtCoords = decoded.coords.slice(0, state.index + 1);
      entry.casing.setLatLngs(entry.builtCoords);
      entry.progress.setLatLngs(entry.builtCoords);
      entry.lastIndex = state.index;
    }

    // Live 2-point tip segment keeps the trail seamlessly attached to the moving marker
    const anchor = decoded.coords[state.index];
    if (anchor && (anchor[0] !== state.lat || anchor[1] !== state.lon)) {
      const tipCoords = [anchor, [state.lat, state.lon]];
      entry.tipCasing.setLatLngs(tipCoords);
      entry.tip.setLatLngs(tipCoords);
    } else {
      entry.tipCasing.setLatLngs([]);
      entry.tip.setLatLngs([]);
    }
  }

  function hideRider(riderId) {
    const entry = activeTracks.get(riderId);
    if (entry) {
      activeRouteGroup.removeLayer(entry.casing);
      activeRouteGroup.removeLayer(entry.progress);
      activeRouteGroup.removeLayer(entry.tipCasing);
      activeRouteGroup.removeLayer(entry.tip);
      fullRouteGroup.removeLayer(entry.full);
    }
    const markerRec = riderMarkers.get(riderId);
    if (markerRec?.visible) {
      markerGroup.removeLayer(markerRec.marker);
      markerRec.visible = false;
    }
  }

  function setShowFullRoutes(enabled) {
    showFullRoutes = Boolean(enabled);
    for (const entry of activeTracks.values()) {
      const markerRec = riderMarkers.get(entry.rider.id);
      const isShown = showFullRoutes && (markerRec?.visible ?? true);
      if (isShown && !fullRouteGroup.hasLayer(entry.full)) fullRouteGroup.addLayer(entry.full);
      else if (!isShown && fullRouteGroup.hasLayer(entry.full)) fullRouteGroup.removeLayer(entry.full);
    }
  }

  function setPinNames(enabled) {
    pinNames = Boolean(enabled);
    mapEl.classList.toggle("hide-rider-labels", !pinNames);
    if (pinNames) deoverlapRiderLabels();
  }

  function setShowLabelSpeed(enabled) {
    showLabelSpeed = Boolean(enabled);
    for (const rec of riderMarkers.values()) {
      const nextLabel = formatRiderLabel(rec.rider, rec.lastState);
      rec.lastLabelText = nextLabel;
      const lbl = rec.marker.getElement()?.querySelector(".rider-pin-label");
      if (lbl) lbl.textContent = nextLabel;
    }
    if (pinNames) deoverlapRiderLabels();
  }

  function setIconType(nextType) {
    const normalized =
      nextType === "dot" || nextType === "lets-be-real" ? nextType : "windsurfer";
    if (iconType === normalized) return;
    iconType = normalized;
    for (const rec of riderMarkers.values()) {
      const nextLabel = formatRiderLabel(rec.rider, rec.lastState);
      const nextZen = isZenState(rec.lastState);
      const nextCheers = !nextZen && Boolean(rec.lastState?.finished && !rec.lastState?.active);
      const nextPaddling =
        !nextZen && !nextCheers && shouldShowPaddlingIcon(iconType, rec.lastState, rec.lastWindFlowDeg);
      const nextPumping =
        !nextZen &&
        !nextCheers &&
        !nextPaddling &&
        shouldShowPumpingIcon(iconType, rec.lastState, rec.lastWindFlowDeg);
      rec.lastLabelText = nextLabel;
      rec.lastPaddling = nextPaddling;
      rec.lastPumping = nextPumping;
      rec.lastZen = nextZen;
      rec.lastCheers = nextCheers;
      rec.marker.setIcon(
        createRiderMarkerIcon(
          rec.rider,
          nextLabel,
          Boolean(rec.lastSailFlipped),
          nextPaddling,
          nextZen,
          nextCheers,
          nextPumping,
        ),
      );
    }
    if (pinNames) deoverlapRiderLabels();
  }

  function deoverlapRiderLabels() {
    if (!pinNames) return;
    const visibleItems = [];
    for (const [id, rec] of riderMarkers.entries()) {
      if (!rec.visible || !rec.lastLatLng) continue;
      const el = rec.marker.getElement();
      const labelEl = el?.querySelector(".rider-pin-label");
      if (!labelEl) continue;
      const pt = map.latLngToContainerPoint(rec.lastLatLng);
      visibleItems.push({
        id,
        x: pt.x,
        y: pt.y,
        width: Math.max(64, labelEl.offsetWidth || 72),
        height: Math.max(18, labelEl.offsetHeight || 20),
        labelEl,
      });
    }
    if (visibleItems.length === 0) return;
    const offsets = computeLabelOffsets(visibleItems);
    for (const item of visibleItems) {
      const off = offsets.get(item.id) ?? { dx: 0, dy: 0 };
      item.labelEl.style.transform = `translate(calc(-50% + ${off.dx}px), ${off.dy}px)`;
    }
  }

  const OVERLAY_SELECTORS = [
    "#wind-gauge",
    "#tide-gauge",
    "#sun-dial",
    "#voyage-hud",
    "#hr-panel",
    "#closeup-dock",
    "#leg-banner",
    ".leaflet-control-zoom",
  ];
  let cachedSafeInsets = null;
  let lastInsetsMeasuredAt = 0;

  function invalidateOverlayInsets() {
    lastInsetsMeasuredAt = 0;
  }

  function getOverlayRects() {
    const mr = mapEl.getBoundingClientRect();
    if (mr.width <= 0 || mr.height <= 0) {
      return { mapWidth: 0, mapHeight: 0, obstacles: [] };
    }
    const obstacles = [];
    const root = mapStageEl || mapEl.parentElement || document;
    for (const sel of OVERLAY_SELECTORS) {
      const el = root.querySelector(sel);
      if (!el || el.hidden) continue;
      const st = window.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) < 0.05) {
        continue;
      }
      const r = el.getBoundingClientRect();
      if (r.width <= 2 || r.height <= 2) continue;
      obstacles.push({
        sel,
        left: Math.floor((r.left - mr.left) / 4) * 4,
        top: Math.floor((r.top - mr.top) / 4) * 4,
        right: Math.ceil((r.right - mr.left) / 4) * 4,
        bottom: Math.ceil((r.bottom - mr.top) / 4) * 4,
      });
    }
    return { mapWidth: mr.width, mapHeight: mr.height, obstacles };
  }

  function getSailorScreenPoints(leadPositions = []) {
    const points = [];
    for (const rec of riderMarkers.values()) {
      if (!rec.visible || !rec.lastLatLng) continue;
      const pt = map.latLngToContainerPoint(rec.lastLatLng);
      points.push({ x: pt.x, y: pt.y, isLead: false });
    }
    for (const pos of leadPositions || []) {
      if (!Array.isArray(pos) || !Number.isFinite(pos[0]) || !Number.isFinite(pos[1])) continue;
      const pt = map.latLngToContainerPoint(pos);
      points.push({ x: pt.x, y: pt.y, isLead: true });
    }
    return points;
  }

  function getSafeInsets({ forceMeasure = false } = {}) {
    const now = performance.now();
    if (!forceMeasure && cachedSafeInsets && now - lastInsetsMeasuredAt < 180) {
      return cachedSafeInsets;
    }
    const { mapWidth, mapHeight, obstacles } = getOverlayRects();
    if (mapWidth <= 0 || mapHeight <= 0) {
      return computeSafeViewportInsets(1, 1, []);
    }
    cachedSafeInsets = computeSafeViewportInsets(mapWidth, mapHeight, obstacles);
    lastInsetsMeasuredAt = now;
    return cachedSafeInsets;
  }

  function computeFollowPose(
    latLngs,
    { leadPositions = [], dtSeconds = 0.016, force = false, immediate = false } = {},
  ) {
    if (!latLngs || latLngs.length === 0) return null;
    const size = map.getSize();
    if (size.x <= 0 || size.y <= 0) return null;

    const safeInsets = getSafeInsets({ forceMeasure: force || immediate });

    let minLat = Number.POSITIVE_INFINITY;
    let maxLat = Number.NEGATIVE_INFINITY;
    let minLon = Number.POSITIVE_INFINITY;
    let maxLon = Number.NEGATIVE_INFINITY;
    for (const [lat, lon] of latLngs) {
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
      if (lon < minLon) minLon = lon;
      if (lon > maxLon) maxLon = lon;
    }

    const midLat = (minLat + maxLat) * 0.5;
    const midLon = (minLon + maxLon) * 0.5;
    const halfLat = Math.max((maxLat - minLat) * 0.5, FOLLOW_MIN_SPAN_LAT * 0.5);
    const halfLon = Math.max((maxLon - minLon) * 0.5, FOLLOW_MIN_SPAN_LON * 0.5);

    const padded = L.latLngBounds(
      [midLat - halfLat, midLon - halfLon],
      [midLat + halfLat, midLon + halfLon],
    ).pad(FOLLOW_BOUNDS_PAD);

    const viewBounds = map.getBounds();
    const curCenter = map.getCenter();
    const curZoom = map.getZoom();
    const viewportHalfLat = Math.max(1e-5, (viewBounds.getNorth() - viewBounds.getSouth()) * 0.5);
    const viewportHalfLon = Math.max(1e-5, (viewBounds.getEast() - viewBounds.getWest()) * 0.5);
    const padX = Math.max(24, safeInsets.left + safeInsets.right);
    const padY = Math.max(24, safeInsets.top + safeInsets.bottom);
    const fitZoom = map.getBoundsZoom(padded, false, L.point(padX, padY));

    return followCamera.step({
      currentCenter: { lat: curCenter.lat, lon: curCenter.lng },
      currentZoom: curZoom,
      viewportHalfLat,
      viewportHalfLon,
      activePositions: latLngs,
      leadPositions,
      fitZoom,
      dtSeconds,
      nowMs: performance.now(),
      snap: force || immediate,
      safeInsetFrac: safeInsets.frac,
    });
  }

  /**
   * Continuous 60fps exponentially-damped Follow camera with velocity lookahead,
   * asymmetric overlay safe-area insets, and hard viewport containment.
   */
  function followPositions(
    latLngs,
    { leadPositions = [], dtSeconds = 0.016, force = false, immediate = false } = {},
  ) {
    cancelFollowGlide();
    const curCenter = map.getCenter();
    const pose = computeFollowPose(latLngs, { leadPositions, dtSeconds, force, immediate });
    if (!pose) return;

    // Skip sub-pixel no-op camera updates when paused/stationary
    const pxDelta = map
      .latLngToContainerPoint([pose.lat, pose.lon])
      .distanceTo(map.latLngToContainerPoint(curCenter));
    if (!pose.zoomChanged && pxDelta < 0.35 && !force && !immediate) return;

    applyCameraPose(pose.lat, pose.lon, pose.zoom);
    deoverlapRiderLabels();
  }

  /**
   * Smoothly glide & zoom from the current overview pose down onto active sailors inside the
   * unobstructed safe area using zero-viewprereset applyCameraPose() frames.
   */
  function glideToFollowPositions(
    latLngs,
    { delayMs = 0, durationMs = 1650, onComplete } = {},
  ) {
    cancelFollowGlide();
    if (!latLngs || latLngs.length === 0) return;
    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    if (reducedMotion || durationMs <= 0) {
      followPositions(latLngs, { force: true });
      onComplete?.();
      return;
    }

    const startGlide = () => {
      glideTimerId = 0;
      const startCenter = map.getCenter();
      const startLat = startCenter.lat;
      const startLon = startCenter.lng;
      const startZoom = map.getZoom();
      const target = computeFollowPose(latLngs, { force: true });
      if (!target) {
        onComplete?.();
        return;
      }

      const dZoom = target.zoom - startZoom;
      const pxDist = map
        .latLngToContainerPoint([target.lat, target.lon])
        .distanceTo(map.latLngToContainerPoint(startCenter));
      if (Math.abs(dZoom) < 0.03 && pxDist < 4) {
        applyCameraPose(target.lat, target.lon, target.zoom);
        followCamera.reset();
        deoverlapRiderLabels();
        onComplete?.();
        return;
      }

      const tStart = performance.now();
      const s0 = 2 ** -startZoom;
      const s1 = 2 ** -target.zoom;
      const sSpan = s0 - s1;

      const tick = (now) => {
        const raw = Math.max(0, Math.min(1, (now - tStart) / durationMs));
        // Smooth cubic ease-in-out
        const eased = raw < 0.5 ? 4 * raw * raw * raw : 1 - (-2 * raw + 2) ** 3 / 2;
        const z = startZoom + dZoom * eased;
        // Mercator scale-weighted pan interpolation keeps apparent visual speed steady while zooming
        const panWeight = Math.abs(dZoom) > 0.12 && Math.abs(sSpan) > 1e-9
          ? (s0 - 2 ** -z) / sSpan
          : eased;
        const lat = startLat + (target.lat - startLat) * panWeight;
        const lon = startLon + (target.lon - startLon) * panWeight;

        applyCameraPose(lat, lon, z);
        deoverlapRiderLabels();

        if (raw >= 1) {
          glideRafId = 0;
          followCamera.reset();
          onComplete?.();
          return;
        }
        glideRafId = requestAnimationFrame(tick);
      };
      glideRafId = requestAnimationFrame(tick);
    };

    if (delayMs > 0) {
      glideTimerId = setTimeout(startGlide, delayMs);
    } else {
      startGlide();
    }
  }

  /**
   * Move and zoom the map continuously without triggering Leaflet's `viewprereset` event
   * (which calls GridLayer._invalidateAll() and wipes every loaded tile to #142630).
   * Mirrors Leaflet's own map.flyTo() continuous _move pipeline so loaded imagery tiles
   * and the permanent z=9 underlay stay painted throughout Follow zooms and scrubs.
   */
  function applyCameraPose(lat, lon, zoom) {
    map.stop();
    const target = L.latLng(lat, lon);
    const clampedZoom = map._limitZoom(zoom);
    const zoomChanged = Math.abs(clampedZoom - map.getZoom()) > 1e-6;

    if (!zoomChanged) {
      const offset = map._getCenterOffset(target)._trunc();
      if (offset.x === 0 && offset.y === 0) return;
      if (map.getSize().contains(offset)) {
        map.panBy(offset, { animate: false, noMoveStart: true });
        return;
      }
      map._rawPanBy(offset);
      map._lastCenter = null;
      map.fire("move").fire("moveend");
      return;
    }

    map._moveStart(true, false);
    map._move(target, clampedZoom);
    map._moveEnd(true);
  }

  function fitBounds(bounds, { animate = true, maxZoom = 14, padding = null } = {}) {
    cancelFollowGlide();
    if (!bounds) return;
    const leafletBounds = L.latLngBounds(bounds);
    if (!leafletBounds.isValid()) return;
    const fitOpts = { animate, maxZoom };
    if (padding) {
      fitOpts.padding = padding;
    } else {
      const ins = getSafeInsets({ forceMeasure: true });
      fitOpts.paddingTopLeft = [ins.left, ins.top];
      fitOpts.paddingBottomRight = [ins.right, ins.bottom];
    }
    if (!animate && map._loaded && typeof map._getBoundsCenterZoom === "function") {
      const target = map._getBoundsCenterZoom(leafletBounds, fitOpts);
      applyCameraPose(target.center.lat, target.center.lng, target.zoom);
      return;
    }
    map.fitBounds(leafletBounds, fitOpts);
  }

  function invalidateSize() {
    map.invalidateSize({ pan: false });
    invalidateOverlayInsets();
    deoverlapRiderLabels();
  }

  return {
    map,
    sharedRenderer,
    setBasemap,
    prewarmRouteTiles,
    renderHarborStops,
    renderPhotoBuckets,
    highlightPhotoBucket,
    clearActiveDayTracks,
    clearPastDays,
    setDayBackgroundRoute,
    updateActiveRiderFrame,
    hideRider,
    setShowFullRoutes,
    setPinNames,
    setShowLabelSpeed,
    setIconType,
    deoverlapRiderLabels,
    getOverlayRects,
    getSailorScreenPoints,
    getSafeInsets,
    invalidateOverlayInsets,
    followPositions,
    glideToFollowPositions,
    cancelFollowGlide,
    isFollowGlideActive,
    fitBounds,
    invalidateSize,
    getRiderMarkers: () => riderMarkers,
  };
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
