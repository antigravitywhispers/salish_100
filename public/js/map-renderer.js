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

import { computeLabelOffsets } from "./label-layout.js";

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

const FOLLOW_MAX_ZOOM = 13.5;
const FOLLOW_MIN_SPAN_LAT = 0.02; // ~2.2 km floor prevents jarring zoom-15 snap on solo rider
const FOLLOW_MIN_SPAN_LON = 0.028;
const FOLLOW_EDGE_MARGIN = 0.2;
const FOLLOW_COOLDOWN_MS = 450;
const FOLLOW_ZOOM_DEADBAND = 0.75;

export function createMapRenderer(containerId, { initialBounds, initialBasemap = "satellite-labels", onUserCameraMove, onSelectDay } = {}) {
  const map = L.map(containerId, {
    preferCanvas: true,
    zoomControl: true,
    zoomSnap: 0.25,
    zoomDelta: 0.5,
  });

  // Single shared canvas renderer for every track polyline across all 7 days
  const sharedCanvas = L.canvas({ padding: 0.5 });

  const tileLayers = {
    esriImagery: L.tileLayer(ESRI_IMAGERY_URL, {
      attribution: ESRI_ATTRIBUTION,
      maxZoom: 19,
      keepBuffer: 4,
      updateWhenIdle: false,
      updateWhenZooming: true,
    }),
    esriLabels: L.tileLayer(ESRI_LABELS_URL, {
      maxZoom: 19,
      keepBuffer: 4,
      opacity: 0.78,
      pane: "overlayPane",
    }),
    osm: L.tileLayer(OSM_URL, {
      attribution: OSM_ATTRIBUTION,
      maxZoom: 18,
      keepBuffer: 4,
    }),
    seamark: L.tileLayer(OPENSEAMAP_URL, {
      maxZoom: 18,
      keepBuffer: 3,
      opacity: 0.9,
      pane: "overlayPane",
    }),
  };

  let currentBasemap = null;
  function setBasemap(mode) {
    const target = mode === "satellite" || mode === "nautical" ? mode : "satellite-labels";
    if (currentBasemap === target) return;
    currentBasemap = target;

    for (const layer of Object.values(tileLayers)) {
      if (map.hasLayer(layer)) map.removeLayer(layer);
    }
    if (target === "nautical") {
      tileLayers.osm.addTo(map);
      tileLayers.seamark.addTo(map);
    } else if (target === "satellite") {
      tileLayers.esriImagery.addTo(map);
    } else {
      tileLayers.esriImagery.addTo(map);
      tileLayers.esriLabels.addTo(map);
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
  const markerGroup = L.layerGroup().addTo(map);

  /** @type {Map<string, { full: L.Polyline, progress: L.Polyline, tip: L.Polyline, builtCoords: Array, lastIndex: number, decoded: object | null }>} */
  const activeTracks = new Map();

  /** @type {Map<string, Map<string, L.Polyline>>} dayId -> (riderId -> polyline) */
  const dayTrackLayers = new Map();

  /** @type {Map<string, { marker: L.Marker, pillEl: HTMLElement | null, visible: boolean, lastLatLng: [number, number] | null }>} */
  const riderMarkers = new Map();

  let showFullRoutes = false;
  let pinNames = true;
  let followInProgress = false;
  let followGuardTimer = 0;
  let lastFollowAt = 0;
  let pendingFollow = null;

  // Detect strictly user-initiated pan/zoom so programmatic fitBounds animations never
  // falsely trigger user-override and disengage Follow mode.
  const mapEl = map.getContainer();
  map.on("dragstart", () => {
    pendingFollow = null;
    onUserCameraMove?.();
  });
  mapEl.addEventListener("wheel", () => {
    pendingFollow = null;
    onUserCameraMove?.();
  }, { passive: true });
  mapEl.addEventListener("dblclick", () => {
    pendingFollow = null;
    onUserCameraMove?.();
  }, { passive: true });
  mapEl.addEventListener(
    "touchstart",
    (e) => {
      if (e.touches.length >= 2) {
        pendingFollow = null;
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
        pendingFollow = null;
        onUserCameraMove?.();
      }
    },
    { capture: true },
  );

  // Keep open harbor popups unobstructed by temporarily tucking the HUD overlay
  const mapStageEl = mapEl.closest(".map-stage");
  map.on("popupopen", () => {
    mapStageEl?.classList.add("has-open-popup");
  });
  map.on("popupclose", () => {
    mapStageEl?.classList.remove("has-open-popup");
  });

  map.on("moveend zoomend", () => {
    if (followInProgress) {
      followInProgress = false;
      if (followGuardTimer) {
        clearTimeout(followGuardTimer);
        followGuardTimer = 0;
      }
    }
    if (pendingFollow && !map._animatingZoom) {
      const next = pendingFollow;
      pendingFollow = null;
      map.fitBounds(next.padded, {
        maxZoom: next.nextZoom,
        animate: false,
        padding: [28, 28],
      });
    }
    deoverlapRiderLabels();
  });

  function createRiderMarkerIcon(rider) {
    const html = `
      <div class="rider-pin">
        <span class="rider-pin-label${pinNames ? "" : " is-hidden"}">${escapeHtml(rider.name)}</span>
        <span class="rider-pin-dot" style="background:${rider.color}"></span>
      </div>
    `;
    return L.divIcon({
      className: "rider-marker-icon",
      html,
      iconSize: [16, 16],
      iconAnchor: [8, 8],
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
      ? { color: rider.color, weight: 2.2, opacity: 0.72 }
      : { color: rider.color, weight: 1.5, opacity: 0.24 };

    if (!line) {
      line = L.polyline(coords, {
        ...style,
        renderer: sharedCanvas,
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
        renderer: sharedCanvas,
        interactive: false,
      });
      const casing = L.polyline([], {
        color: "#061219",
        weight: 5.5,
        opacity: 0.65,
        renderer: sharedCanvas,
        interactive: false,
      });
      const progress = L.polyline([], {
        color: rider.color,
        weight: 3.1,
        opacity: 0.98,
        renderer: sharedCanvas,
        interactive: false,
      });
      const tipCasing = L.polyline([], {
        color: "#061219",
        weight: 5.5,
        opacity: 0.65,
        renderer: sharedCanvas,
        interactive: false,
      });
      const tip = L.polyline([], {
        color: rider.color,
        weight: 3.1,
        opacity: 0.98,
        renderer: sharedCanvas,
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
  function updateActiveRiderFrame(rider, decoded, state, { visible = true } = {}) {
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

    // Update marker position
    markerRec.lastLatLng = [state.lat, state.lon];
    markerRec.marker.setLatLng(markerRec.lastLatLng);
    if (!markerRec.visible) {
      markerGroup.addLayer(markerRec.marker);
      markerRec.visible = true;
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

  /**
   * Smooth, hysteresis-guarded camera follow for active riders.
   * Never zooms closer than ~2.2 km span, ignores micro-jitter, and cleans up safely even on no-op moves.
   */
  function followPositions(latLngs, { force = false, immediate = false } = {}) {
    if (!latLngs || latLngs.length === 0) return;
    const now = performance.now();

    const size = map.getSize();
    if (size.x <= 0 || size.y <= 0) return;

    const marginX = size.x * FOLLOW_EDGE_MARGIN;
    const marginY = size.y * FOLLOW_EDGE_MARGIN;
    const allInsideSafeBox = latLngs.every(([lat, lon]) => {
      const pt = map.latLngToContainerPoint([lat, lon]);
      return (
        pt.x >= marginX &&
        pt.x <= size.x - marginX &&
        pt.y >= marginY &&
        pt.y <= size.y - marginY
      );
    });

    if (!force && !immediate) {
      if (followInProgress) return;
      // Allow urgent edge-exit refits sooner so active riders never drift offscreen
      const effectiveCooldown = allInsideSafeBox ? FOLLOW_COOLDOWN_MS : 180;
      if (now - lastFollowAt < effectiveCooldown) return;
    }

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

    // Enforce minimum span around centroid so a single active rider never snaps to zoom 15
    const midLat = (minLat + maxLat) * 0.5;
    const midLon = (minLon + maxLon) * 0.5;
    const halfLat = Math.max((maxLat - minLat) * 0.5, FOLLOW_MIN_SPAN_LAT * 0.5);
    const halfLon = Math.max((maxLon - minLon) * 0.5, FOLLOW_MIN_SPAN_LON * 0.5);
    const targetBounds = L.latLngBounds(
      [midLat - halfLat, midLon - halfLon],
      [midLat + halfLat, midLon + halfLon],
    );

    const padded = targetBounds.pad(0.25);
    const currentZoom = map.getZoom();
    const desiredZoom = Math.min(FOLLOW_MAX_ZOOM, map.getBoundsZoom(padded));
    const zoomDelta = Math.abs(desiredZoom - currentZoom);

    if (!force && allInsideSafeBox && zoomDelta < FOLLOW_ZOOM_DEADBAND) {
      return;
    }

    const nextZoom =
      force || immediate
        ? desiredZoom
        : desiredZoom > currentZoom
          ? Math.min(desiredZoom, currentZoom + 1)
          : desiredZoom;

    lastFollowAt = now;

    // Leaflet 1.9.4 _onZoomTransitionEnd overwrites any fitBounds called mid-zoom-transition;
    // defer until zoomend completes so scrubbed targets never teleport back to an older location.
    if (map._animatingZoom) {
      pendingFollow = { padded, nextZoom };
      return;
    }

    pendingFollow = null;
    const shouldAnimate = !force && !immediate;
    if (shouldAnimate) {
      followInProgress = true;
      if (followGuardTimer) clearTimeout(followGuardTimer);
      followGuardTimer = setTimeout(() => {
        if (followInProgress) {
          followInProgress = false;
          followGuardTimer = 0;
        }
      }, 1200);
    } else {
      followInProgress = false;
      if (followGuardTimer) {
        clearTimeout(followGuardTimer);
        followGuardTimer = 0;
      }
      map.stop();
    }

    map.fitBounds(padded, {
      maxZoom: nextZoom,
      animate: shouldAnimate,
      duration: 0.6,
      padding: [28, 28],
    });
    if (!shouldAnimate) {
      deoverlapRiderLabels();
    }
  }

  function fitBounds(bounds, { animate = true, maxZoom = 14, padding = [28, 28] } = {}) {
    if (!bounds) return;
    const leafletBounds = L.latLngBounds(bounds);
    if (!leafletBounds.isValid()) return;
    map.fitBounds(leafletBounds, { animate, maxZoom, padding });
  }

  function invalidateSize() {
    map.invalidateSize({ pan: false });
    deoverlapRiderLabels();
  }

  return {
    map,
    sharedCanvas,
    setBasemap,
    renderHarborStops,
    clearActiveDayTracks,
    clearPastDays,
    setDayBackgroundRoute,
    updateActiveRiderFrame,
    hideRider,
    setShowFullRoutes,
    setPinNames,
    deoverlapRiderLabels,
    followPositions,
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
