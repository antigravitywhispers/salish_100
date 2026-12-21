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

const ESRI_IMAGERY_URL =
  "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";
const ESRI_ATTRIBUTION =
  "Tiles &copy; Esri &mdash; Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community";

export function createMapRenderer(containerId, { initialBounds, onUserCameraMove } = {}) {
  const map = L.map(containerId, {
    preferCanvas: true,
    zoomControl: true,
    zoomSnap: 0.25,
    zoomDelta: 0.5,
  });

  // Single shared canvas renderer for every track polyline across all 7 days
  const sharedCanvas = L.canvas({ padding: 0.5 });

  const baseLayer = L.tileLayer(ESRI_IMAGERY_URL, {
    attribution: ESRI_ATTRIBUTION,
    maxZoom: 19,
    keepBuffer: 4,
    updateWhenIdle: false,
    updateWhenZooming: true,
  }).addTo(map);

  if (initialBounds) {
    map.fitBounds(initialBounds, { padding: [24, 24], animate: false });
  } else {
    map.setView([47.55, -122.65], 9, { animate: false });
  }

  // Layer groups for clean separation and fast visibility toggling
  const fullRouteGroup = L.layerGroup().addTo(map);
  const pastDaysGroup = L.layerGroup().addTo(map);
  const activeRouteGroup = L.layerGroup().addTo(map);
  const markerGroup = L.layerGroup().addTo(map);

  /** @type {Map<string, { full: L.Polyline, progress: L.Polyline, tip: L.Polyline, builtCoords: Array, lastIndex: number, decoded: object | null }>} */
  const activeTracks = new Map();

  /** @type {Map<string, Map<string, L.Polyline>>} dayId -> (riderId -> polyline) */
  const dayTrackLayers = new Map();

  /** @type {Map<string, { marker: L.Marker, pillEl: HTMLElement | null, visible: boolean, lastLatLng: [number, number] | null }>} */
  const riderMarkers = new Map();

  let showFullRoutes = false;
  let pinNames = true;

  map.on("dragstart zoomstart", (evt) => {
    // Only notify on real user interaction (Leaflet marks programmatic animations differently)
    if (evt.originalEvent || map._animatingZoom === false) {
      onUserCameraMove?.();
    }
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
      activeRouteGroup.removeLayer(entry.progress);
      activeRouteGroup.removeLayer(entry.tip);
    }
    activeTracks.clear();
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
        weight: 1.5,
        opacity: 0.3,
        renderer: sharedCanvas,
        interactive: false,
      });
      const progress = L.polyline([], {
        color: rider.color,
        weight: 2.8,
        opacity: 0.96,
        renderer: sharedCanvas,
        interactive: false,
      });
      const tip = L.polyline([], {
        color: rider.color,
        weight: 2.8,
        opacity: 0.96,
        renderer: sharedCanvas,
        interactive: false,
      });
      entry = {
        rider,
        full,
        progress,
        tip,
        builtCoords: [],
        lastIndex: -1,
        decoded,
      };
      activeTracks.set(rider.id, entry);
      activeRouteGroup.addLayer(progress);
      activeRouteGroup.addLayer(tip);
      if (showFullRoutes) fullRouteGroup.addLayer(full);
    } else if (entry.decoded !== decoded) {
      entry.decoded = decoded;
      entry.full.setLatLngs(decoded.coords);
      entry.builtCoords = [];
      entry.lastIndex = -1;
      entry.progress.setLatLngs([]);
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
      if (activeRouteGroup.hasLayer(entry.progress)) activeRouteGroup.removeLayer(entry.progress);
      if (activeRouteGroup.hasLayer(entry.tip)) activeRouteGroup.removeLayer(entry.tip);
      if (fullRouteGroup.hasLayer(entry.full)) fullRouteGroup.removeLayer(entry.full);
      if (markerRec.visible) {
        markerGroup.removeLayer(markerRec.marker);
        markerRec.visible = false;
      }
      return;
    }

    if (!activeRouteGroup.hasLayer(entry.progress)) activeRouteGroup.addLayer(entry.progress);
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
        entry.progress.setLatLngs([]);
      }
      entry.tip.setLatLngs([]);
      return;
    }

    // Incremental forward append vs. clean rebuild on backward scrub or large jump
    if (state.index > entry.lastIndex && entry.lastIndex >= 0 && state.index - entry.lastIndex <= 64) {
      for (let i = entry.lastIndex + 1; i <= state.index; i += 1) {
        const pt = decoded.coords[i];
        entry.builtCoords.push(pt);
        entry.progress.addLatLng(pt);
      }
      entry.lastIndex = state.index;
    } else if (state.index !== entry.lastIndex) {
      entry.builtCoords = decoded.coords.slice(0, state.index + 1);
      entry.progress.setLatLngs(entry.builtCoords);
      entry.lastIndex = state.index;
    }

    // Live 2-point tip segment keeps the trail seamlessly attached to the moving marker
    const anchor = decoded.coords[state.index];
    if (anchor && (anchor[0] !== state.lat || anchor[1] !== state.lon)) {
      entry.tip.setLatLngs([anchor, [state.lat, state.lon]]);
    } else {
      entry.tip.setLatLngs([]);
    }
  }

  function hideRider(riderId) {
    const entry = activeTracks.get(riderId);
    if (entry) {
      activeRouteGroup.removeLayer(entry.progress);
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
    for (const rec of riderMarkers.values()) {
      const el = rec.marker.getElement();
      const label = el?.querySelector(".rider-pin-label");
      if (label) label.classList.toggle("is-hidden", !pinNames);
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
  }

  return {
    map,
    sharedCanvas,
    baseLayer,
    clearActiveDayTracks,
    clearPastDays,
    setDayBackgroundRoute,
    updateActiveRiderFrame,
    hideRider,
    setShowFullRoutes,
    setPinNames,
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
