/**
 * Pure 60fps continuous Follow camera controller for Salish 100 voyage playback.
 *
 * Design goals:
 * - Exponentially damped continuous panning on every animation frame (zero discrete stop-jump jitter).
 * - Velocity lookahead so high-speed playback (2400x-3600x) leads the fleet instead of lagging behind.
 * - Smooth exponentially damped fractional zoom (glides out responsively when riders spread;
 *   dwells briefly then glides in gently) so tiles stay crisp and never flash or jump abruptly.
 * - Hard viewport containment clamp guaranteeing no active rider can ever exit the visible screen.
 */

export const FOLLOW_MIN_ZOOM = 9.0;
export const FOLLOW_MAX_ZOOM = 12.35; // Stays on crisp z=10..12 tile pyramid (no uncached z=13 tile bursts)
export const FOLLOW_MIN_SPAN_LAT = 0.024; // ~2.7 km minimum view height
export const FOLLOW_MIN_SPAN_LON = 0.034;
const ZOOM_IN_DWELL_MS = 900;
const ZOOM_OUT_DAMP_RATE = 2.8; // Smooth but responsive zoom-out when sailors spread
const ZOOM_IN_DAMP_RATE = 0.9; // Gentle cinematic zoom-in when sailors bunch up
const ZOOM_DEADBAND = 0.22; // Ignore tiny zoom ripples to avoid micro-pumping
const MAX_ZOOM_STEP_PER_FRAME = 0.09; // Prevents any single-frame abrupt jump
const PAN_DAMP_RATE = 7.0; // Smooth exponential glide (~140 ms time constant)
const URGENT_PAN_DAMP_RATE = 18.0; // Crisp catch-up when sailors approach screen margin

/**
 * Project riders' bounding box + optional lookahead lead positions into a target center & span.
 */
export function computeFleetTarget(activePositions, leadPositions = []) {
  if (!activePositions || activePositions.length === 0) return null;

  let minLat = Number.POSITIVE_INFINITY;
  let maxLat = Number.NEGATIVE_INFINITY;
  let minLon = Number.POSITIVE_INFINITY;
  let maxLon = Number.NEGATIVE_INFINITY;

  for (const [lat, lon] of activePositions) {
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
  }

  // Blend in velocity lookahead (capped so lookahead never pulls active riders near an edge)
  let leadLatSum = 0;
  let leadLonSum = 0;
  let leadCount = 0;
  for (const [lat, lon] of leadPositions) {
    if (Number.isFinite(lat) && Number.isFinite(lon)) {
      leadLatSum += lat;
      leadLonSum += lon;
      leadCount += 1;
    }
  }

  const rawCenterLat = (minLat + maxLat) * 0.5;
  const rawCenterLon = (minLon + maxLon) * 0.5;
  const targetLat =
    leadCount > 0 ? rawCenterLat * 0.72 + (leadLatSum / leadCount) * 0.28 : rawCenterLat;
  const targetLon =
    leadCount > 0 ? rawCenterLon * 0.72 + (leadLonSum / leadCount) * 0.28 : rawCenterLon;

  const spanLat = Math.max(maxLat - minLat, FOLLOW_MIN_SPAN_LAT);
  const spanLon = Math.max(maxLon - minLon, FOLLOW_MIN_SPAN_LON);

  return {
    minLat,
    maxLat,
    minLon,
    maxLon,
    centerLat: rawCenterLat,
    centerLon: rawCenterLon,
    targetLat,
    targetLon,
    spanLat,
    spanLon,
  };
}

/**
 * Clamp camera center [lat, lon] so every active rider stays strictly inside the inner viewport box
 * (default 76% of half-width / half-height, i.e., >=12% margin from every screen edge).
 */
export function clampCenterForContainment(
  camLat,
  camLon,
  target,
  viewportHalfLat,
  viewportHalfLon,
  safeFraction = 0.74,
) {
  const maxOffsetLat = Math.max(0, viewportHalfLat * safeFraction);
  const maxOffsetLon = Math.max(0, viewportHalfLon * safeFraction);

  // Valid range of camera center that keeps both min and max rider inside safe margin
  const lowLat = target.maxLat - maxOffsetLat;
  const highLat = target.minLat + maxOffsetLat;
  const lowLon = target.maxLon - maxOffsetLon;
  const highLon = target.minLon + maxOffsetLon;

  const clampedLat =
    lowLat <= highLat ? Math.max(lowLat, Math.min(highLat, camLat)) : target.centerLat;
  const clampedLon =
    lowLon <= highLon ? Math.max(lowLon, Math.min(highLon, camLon)) : target.centerLon;

  return { lat: clampedLat, lon: clampedLon };
}

/**
 * Stateful per-frame Follow camera solver (pure math, independent of Leaflet DOM).
 */
export function createFollowCameraState() {
  let zoomInCandidateSince = 0;

  function reset() {
    zoomInCandidateSince = 0;
  }

  /**
   * Compute next camera pose { lat, lon, zoom, zoomChanged } for this animation frame.
   *
   * @param {object} params
   * @param {{lat:number, lon:number}} params.currentCenter
   * @param {number} params.currentZoom
   * @param {number} params.viewportHalfLat - half viewport span in degrees lat at currentZoom
   * @param {number} params.viewportHalfLon - half viewport span in degrees lon at currentZoom
   * @param {Array<[number, number]>} params.activePositions
   * @param {Array<[number, number]>} [params.leadPositions]
   * @param {number} params.fitZoom - ideal zoom fitting target bounds with generous padding
   * @param {number} params.dtSeconds - frame delta seconds
   * @param {number} params.nowMs - monotonic timestamp ms
   * @param {boolean} [params.snap] - snap immediately (e.g., scrubbing, restart, day jump)
   */
  function step({
    currentCenter,
    currentZoom,
    viewportHalfLat,
    viewportHalfLon,
    activePositions,
    leadPositions = [],
    fitZoom,
    dtSeconds,
    nowMs,
    snap = false,
  }) {
    const target = computeFleetTarget(activePositions, leadPositions);
    if (!target) return null;

    // Continuous target zoom clamped cleanly within z=9.0..12.35 (never snaps full integer jumps)
    const idealZoom = Math.max(FOLLOW_MIN_ZOOM, Math.min(FOLLOW_MAX_ZOOM, fitZoom));
    const dt = Math.max(0.008, Math.min(0.1, dtSeconds || 0.016));

    let nextZoom = currentZoom;
    let zoomChanged = false;

    if (snap) {
      nextZoom = idealZoom;
      zoomChanged = Math.abs(nextZoom - currentZoom) > 0.01;
      zoomInCandidateSince = 0;
    } else if (idealZoom < currentZoom - ZOOM_DEADBAND) {
      // Smoothly glide OUT when sailors separate (fast enough to keep containment, zero snap)
      zoomInCandidateSince = 0;
      const zAlpha = 1 - Math.exp(-dt * ZOOM_OUT_DAMP_RATE);
      const stepDelta = Math.max(-MAX_ZOOM_STEP_PER_FRAME, (idealZoom - currentZoom) * zAlpha);
      nextZoom = Math.max(FOLLOW_MIN_ZOOM, currentZoom + stepDelta);
      zoomChanged = Math.abs(nextZoom - currentZoom) > 0.002;
    } else if (idealZoom > currentZoom + ZOOM_DEADBAND) {
      // Dwell briefly before gliding IN gently so zoom never pumps back and forth
      if (zoomInCandidateSince === 0) {
        zoomInCandidateSince = nowMs;
      } else if (nowMs - zoomInCandidateSince >= ZOOM_IN_DWELL_MS) {
        const zAlpha = 1 - Math.exp(-dt * ZOOM_IN_DAMP_RATE);
        const stepDelta = Math.min(MAX_ZOOM_STEP_PER_FRAME * 0.6, (idealZoom - currentZoom) * zAlpha);
        nextZoom = Math.min(FOLLOW_MAX_ZOOM, currentZoom + stepDelta);
        zoomChanged = Math.abs(nextZoom - currentZoom) > 0.002;
      }
    } else {
      zoomInCandidateSince = 0;
    }

    if (snap) {
      return {
        lat: target.centerLat,
        lon: target.centerLon,
        zoom: nextZoom,
        zoomChanged,
        target,
      };
    }

    // Check how close any active rider is to the screen edge right now
    const safeHalfLat = Math.max(1e-6, viewportHalfLat * 0.68);
    const safeHalfLon = Math.max(1e-6, viewportHalfLon * 0.68);
    const edgePressure = Math.max(
      Math.abs(target.maxLat - currentCenter.lat) / safeHalfLat,
      Math.abs(target.minLat - currentCenter.lat) / safeHalfLat,
      Math.abs(target.maxLon - currentCenter.lon) / safeHalfLon,
      Math.abs(target.minLon - currentCenter.lon) / safeHalfLon,
    );

    // If a day jump moved riders far outside the viewport (>2.2x viewport away), recenter immediately
    // while avoiding an abrupt zoom-in snap (let subsequent frames glide in smoothly if needed).
    if (edgePressure > 2.2) {
      const safeJumpZoom = Math.min(currentZoom, idealZoom);
      return {
        lat: target.centerLat,
        lon: target.centerLon,
        zoom: safeJumpZoom,
        zoomChanged: Math.abs(safeJumpZoom - currentZoom) > 0.01,
        target,
      };
    }

    // If sailors spread wider than 82% of the current viewport, step zoom out immediately to contain both
    const spreadRatio = Math.max(
      (target.maxLat - target.minLat) / Math.max(1e-6, viewportHalfLat * 1.65),
      (target.maxLon - target.minLon) / Math.max(1e-6, viewportHalfLon * 1.65),
    );
    if (spreadRatio > 1 && idealZoom < nextZoom) {
      const urgentDelta = Math.max(-0.22, idealZoom - nextZoom);
      nextZoom = Math.max(FOLLOW_MIN_ZOOM, nextZoom + urgentDelta);
      zoomChanged = true;
    }

    const rate = edgePressure > 0.85 ? URGENT_PAN_DAMP_RATE : PAN_DAMP_RATE;
    const alpha = 1 - Math.exp(-dt * rate);

    const rawNextLat = currentCenter.lat + (target.targetLat - currentCenter.lat) * alpha;
    const rawNextLon = currentCenter.lon + (target.targetLon - currentCenter.lon) * alpha;

    // Account for scale change if zoom changed this frame
    const scaleFactor = zoomChanged ? 2 ** (currentZoom - nextZoom) : 1;
    const clamped = clampCenterForContainment(
      rawNextLat,
      rawNextLon,
      target,
      viewportHalfLat * scaleFactor,
      viewportHalfLon * scaleFactor,
      0.74,
    );

    return {
      lat: clamped.lat,
      lon: clamped.lon,
      zoom: nextZoom,
      zoomChanged,
      target,
    };
  }

  return { step, reset };
}
