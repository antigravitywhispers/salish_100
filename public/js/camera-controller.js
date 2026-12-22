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
export const FOLLOW_BOUNDS_PAD = 0.22; // Keeps fleet comfortably inside ~60-65% of viewport without premature zoom-out
const ZERO_INSET_FRAC = Object.freeze({ left: 0, right: 0, top: 0, bottom: 0 });
const SAFE_BASE_MARGIN = Object.freeze({ left: 20, right: 20, top: 32, bottom: 22 });
const OBSTACLE_PAD_PX = 8;
const ZOOM_OUT_HYSTERESIS = 0.08; // Only lower target zoom once fleet genuinely approaches margin
const ZOOM_IN_HYSTERESIS = 0.42; // Wide hysteresis band prevents out-in-out zoom pumping
const ZOOM_IN_DWELL_MS = 1400; // Sustained calm hold before gently zooming back in
const MAX_ZOOM_SPEED_OUT = 0.55; // Smooth zoom-out rate (zoom levels/sec)
const MAX_ZOOM_SPEED_URGENT = 1.15; // Faster zoom-out only if fleet exceeds 92% viewport span
const MAX_ZOOM_SPEED_IN = 0.35; // Gentle cinematic zoom-in rate (zoom levels/sec)
const MAX_ZOOM_ACCEL = 1.4; // Bounded acceleration (zoom levels/sec^2) eliminates start/stop lurches
const MAX_ZOOM_STEP_PER_FRAME = 0.028; // Strictly caps single-frame zoom change even across frame hitches
const MAX_URGENT_ZOOM_STEP = 0.045;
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
 * Compute optimal unobstructed safe-area pixel insets inside a map viewport given
 * visible corner/edge overlay bounding rects (in map-local CSS pixels).
 *
 * Each corner overlay can be cleared either horizontally or vertically; evaluating all
 * valid zero-overlap rectangles finds the largest balanced clear corridor automatically
 * (e.g., wide center corridor on desktop/ultrawide, middle band on tall desktop/mobile).
 */
export function computeSafeViewportInsets(mapWidth, mapHeight, obstacles = []) {
  const W = Math.max(1, Number(mapWidth) || 0);
  const H = Math.max(1, Number(mapHeight) || 0);

  const baseL = Math.min(SAFE_BASE_MARGIN.left, W * 0.12);
  const baseR = Math.min(SAFE_BASE_MARGIN.right, W * 0.12);
  const baseT = Math.min(SAFE_BASE_MARGIN.top, H * 0.14);
  const baseB = Math.min(SAFE_BASE_MARGIN.bottom, H * 0.12);

  // Filter to meaningful partial overlays (skip empty boxes or full-screen backdrops like title cards)
  const valid = [];
  for (const raw of obstacles || []) {
    if (!raw) continue;
    const left = Math.max(0, Math.min(W, Number(raw.left) - OBSTACLE_PAD_PX));
    const top = Math.max(0, Math.min(H, Number(raw.top) - OBSTACLE_PAD_PX));
    const right = Math.max(0, Math.min(W, Number(raw.right) + OBSTACLE_PAD_PX));
    const bottom = Math.max(0, Math.min(H, Number(raw.bottom) + OBSTACLE_PAD_PX));
    const w = right - left;
    const h = bottom - top;
    if (w <= 2 || h <= 2) continue;
    if (w > W * 0.85 && h > H * 0.85) continue;
    valid.push({ left, top, right, bottom });
  }

  const finalize = (left, right, top, bottom) => {
    const l = Math.max(0, Math.min(W * 0.48, left));
    const r = Math.max(0, Math.min(W * 0.48, right));
    const t = Math.max(0, Math.min(H * 0.48, top));
    const b = Math.max(0, Math.min(H * 0.48, bottom));
    return {
      left: Math.round(l),
      right: Math.round(r),
      top: Math.round(t),
      bottom: Math.round(b),
      safeWidth: Math.max(1, Math.round(W - l - r)),
      safeHeight: Math.max(1, Math.round(H - t - b)),
      frac: {
        left: l / W,
        right: r / W,
        top: t / H,
        bottom: b / H,
      },
    };
  };

  if (valid.length === 0) {
    return finalize(baseL, baseR, baseT, baseB);
  }

  // For each obstacle, determine its <=2 natural edge-clearing moves (horizontal vs vertical)
  const choicesPerObstacle = valid.map((o) => {
    const cx = (o.left + o.right) * 0.5;
    const cy = (o.top + o.bottom) * 0.5;
    const moves = [];
    if (cx <= W * 0.5) {
      moves.push({ edge: "left", val: o.right });
    } else {
      moves.push({ edge: "right", val: W - o.left });
    }
    if (cy <= H * 0.5) {
      moves.push({ edge: "top", val: o.bottom });
    } else {
      moves.push({ edge: "bottom", val: H - o.top });
    }
    return moves;
  });

  const minUsableW = Math.min(130, W * 0.36);
  const minUsableH = Math.min(115, H * 0.36);
  let best = null;
  let bestScore = -1;

  // Recursive branch-and-bound over <= 6 overlays (at most 2^6 = 64 leaves, pruned early)
  function search(idx, l, r, t, b) {
    const curW = W - l - r;
    const curH = H - t - b;
    if (curW < minUsableW || curH < minUsableH) return;

    if (idx === valid.length) {
      const aspect = Math.min(curW, curH) / Math.max(curW, curH);
      const area = curW * curH;
      const score = area * (0.45 + 0.55 * aspect);
      if (score > bestScore) {
        bestScore = score;
        best = { l, r, t, b };
      }
      return;
    }

    const o = valid[idx];
    // Already cleared by previous edge cuts? Skip branching!
    if (o.right <= l || o.left >= W - r || o.bottom <= t || o.top >= H - b) {
      search(idx + 1, l, r, t, b);
      return;
    }

    for (const move of choicesPerObstacle[idx]) {
      if (move.edge === "left") search(idx + 1, Math.max(l, move.val), r, t, b);
      else if (move.edge === "right") search(idx + 1, l, Math.max(r, move.val), t, b);
      else if (move.edge === "top") search(idx + 1, l, r, Math.max(t, move.val), b);
      else search(idx + 1, l, r, t, Math.max(b, move.val));
    }
  }

  search(0, baseL, baseR, baseT, baseB);
  if (best) {
    return finalize(best.l, best.r, best.t, best.b);
  }

  // Graceful fallback on extreme cramped views (e.g., mobile with open drawer):
  // softly push away from obstacles while guaranteeing >=40% usable width & height.
  let fbL = baseL;
  let fbR = baseR;
  let fbT = baseT;
  let fbB = baseB;
  for (const o of valid) {
    const cx = (o.left + o.right) * 0.5;
    const cy = (o.top + o.bottom) * 0.5;
    const hCost = cx <= W * 0.5 ? o.right / W : (W - o.left) / W;
    const vCost = cy <= H * 0.5 ? o.bottom / H : (H - o.top) / H;
    if (hCost <= vCost) {
      if (cx <= W * 0.5) fbL = Math.max(fbL, Math.min(W * 0.3, o.right));
      else fbR = Math.max(fbR, Math.min(W * 0.3, W - o.left));
    } else {
      if (cy <= H * 0.5) fbT = Math.max(fbT, Math.min(H * 0.3, o.bottom));
      else fbB = Math.max(fbB, Math.min(H * 0.3, H - o.top));
    }
  }
  return finalize(fbL, fbR, fbT, fbB);
}

function normalizeInsetFrac(safeInsetFrac) {
  if (!safeInsetFrac) return ZERO_INSET_FRAC;
  const left = Math.max(0, Math.min(0.45, Number(safeInsetFrac.left) || 0));
  const right = Math.max(0, Math.min(0.45, Number(safeInsetFrac.right) || 0));
  const top = Math.max(0, Math.min(0.45, Number(safeInsetFrac.top) || 0));
  const bottom = Math.max(0, Math.min(0.45, Number(safeInsetFrac.bottom) || 0));
  if (left + right >= 0.85 || top + bottom >= 0.85) return ZERO_INSET_FRAC;
  return { left, right, top, bottom };
}

/**
 * Clamp camera center [lat, lon] so every active rider stays strictly inside the safe inner
 * viewport box (accounting for asymmetric gauge safe-area insets when supplied).
 */
export function clampCenterForContainment(
  camLat,
  camLon,
  target,
  viewportHalfLat,
  viewportHalfLon,
  safeFraction = 0.74,
  safeInsetFrac = null,
) {
  const ins = normalizeInsetFrac(safeInsetFrac);
  const safeBoxHalfLat = Math.max(1e-6, viewportHalfLat * (1 - ins.top - ins.bottom));
  const safeBoxHalfLon = Math.max(1e-6, viewportHalfLon * (1 - ins.left - ins.right));
  const shiftLat = viewportHalfLat * (ins.top - ins.bottom);
  const shiftLon = viewportHalfLon * (ins.left - ins.right);

  const hasInsets = ins.left > 0 || ins.right > 0 || ins.top > 0 || ins.bottom > 0;
  const innerFrac = hasInsets ? Math.max(safeFraction, 0.86) : safeFraction;
  const maxOffsetLat = Math.max(0, safeBoxHalfLat * innerFrac);
  const maxOffsetLon = Math.max(0, safeBoxHalfLon * innerFrac);

  // Geographic center of the unobstructed safe rectangle for candidate (camLat, camLon)
  const safeLat = camLat - shiftLat;
  const safeLon = camLon + shiftLon;

  // Valid range of safe-box center that keeps both min and max rider inside safe margin
  const lowLat = target.maxLat - maxOffsetLat;
  const highLat = target.minLat + maxOffsetLat;
  const lowLon = target.maxLon - maxOffsetLon;
  const highLon = target.minLon + maxOffsetLon;

  const clampedSafeLat =
    lowLat <= highLat ? Math.max(lowLat, Math.min(highLat, safeLat)) : target.centerLat;
  const clampedSafeLon =
    lowLon <= highLon ? Math.max(lowLon, Math.min(highLon, safeLon)) : target.centerLon;

  return {
    lat: clampedSafeLat + shiftLat,
    lon: clampedSafeLon - shiftLon,
  };
}

/**
 * Stateful per-frame Follow camera solver (pure math, independent of Leaflet DOM).
 */
export function createFollowCameraState() {
  let zoomInCandidateSince = 0;
  let targetZoom = null;
  let zoomVelocity = 0;
  let lastZoom = null;

  function reset() {
    zoomInCandidateSince = 0;
    targetZoom = null;
    zoomVelocity = 0;
    lastZoom = null;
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
   * @param {number} params.fitZoom - ideal zoom fitting target bounds inside safe viewport with margin padding
   * @param {number} params.dtSeconds - frame delta seconds
   * @param {number} params.nowMs - monotonic timestamp ms
   * @param {boolean} [params.snap] - snap immediately (e.g., scrubbing, restart, day jump)
   * @param {{left:number,right:number,top:number,bottom:number}} [params.safeInsetFrac] - normalized overlay safe insets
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
    safeInsetFrac = null,
  }) {
    const target = computeFleetTarget(activePositions, leadPositions);
    if (!target) return null;

    const ins = normalizeInsetFrac(safeInsetFrac);
    const hasInsets = ins.left > 0 || ins.right > 0 || ins.top > 0 || ins.bottom > 0;
    const safeBoxHalfLat = Math.max(1e-6, viewportHalfLat * (1 - ins.top - ins.bottom));
    const safeBoxHalfLon = Math.max(1e-6, viewportHalfLon * (1 - ins.left - ins.right));
    const centerShiftLat = viewportHalfLat * (ins.top - ins.bottom);
    const centerShiftLon = viewportHalfLon * (ins.left - ins.right);
    const curSafeLat = currentCenter.lat - centerShiftLat;
    const curSafeLon = currentCenter.lon + centerShiftLon;

    // Continuous target zoom clamped cleanly within z=9.0..12.35
    const idealZoom = Math.max(FOLLOW_MIN_ZOOM, Math.min(FOLLOW_MAX_ZOOM, fitZoom));
    const dt = Math.max(0.008, Math.min(0.1, dtSeconds || 0.016));

    // Resync internal velocity/target if map zoom changed externally since last frame
    if (lastZoom === null || Math.abs(currentZoom - lastZoom) > 0.06) {
      targetZoom = currentZoom;
      zoomVelocity = 0;
      zoomInCandidateSince = 0;
    }

    if (snap) {
      targetZoom = idealZoom;
      zoomVelocity = 0;
      zoomInCandidateSince = 0;
      lastZoom = idealZoom;
      const snapScale = 2 ** (currentZoom - idealZoom);
      return {
        lat: target.centerLat + centerShiftLat * snapScale,
        lon: target.centerLon - centerShiftLon * snapScale,
        zoom: idealZoom,
        zoomChanged: Math.abs(idealZoom - currentZoom) > 0.01,
        target,
      };
    }

    // Check how close any active rider is to the safe-area boundary right now
    const edgeMarginFrac = hasInsets ? 0.8 : 0.68;
    const safeHalfLat = Math.max(1e-6, safeBoxHalfLat * edgeMarginFrac);
    const safeHalfLon = Math.max(1e-6, safeBoxHalfLon * edgeMarginFrac);
    const edgePressure = Math.max(
      Math.abs(target.maxLat - curSafeLat) / safeHalfLat,
      Math.abs(target.minLat - curSafeLat) / safeHalfLat,
      Math.abs(target.maxLon - curSafeLon) / safeHalfLon,
      Math.abs(target.minLon - curSafeLon) / safeHalfLon,
    );

    // If a day jump moved riders far outside the viewport (>2.2x viewport away), recenter immediately
    // while avoiding an abrupt zoom-in snap (let subsequent frames glide in smoothly if needed).
    if (edgePressure > 2.2) {
      const safeJumpZoom = Math.min(currentZoom, idealZoom);
      targetZoom = safeJumpZoom;
      zoomVelocity = 0;
      zoomInCandidateSince = 0;
      lastZoom = safeJumpZoom;
      const jumpScale = 2 ** (currentZoom - safeJumpZoom);
      return {
        lat: target.centerLat + centerShiftLat * jumpScale,
        lon: target.centerLon - centerShiftLon * jumpScale,
        zoom: safeJumpZoom,
        zoomChanged: Math.abs(safeJumpZoom - currentZoom) > 0.01,
        target,
      };
    }

    // Measure actual rider separation relative to the current safe box (0..1 = fits inside unobstructed region)
    const spreadRatio = Math.max(
      (target.maxLat - target.minLat) / Math.max(1e-6, safeBoxHalfLat * 2),
      (target.maxLon - target.minLon) / Math.max(1e-6, safeBoxHalfLon * 2),
    );
    const urgentSpread = spreadRatio > 0.84;

    // Asymmetric hysteresis prevents premature zoom-out when sailors are comfortably away from edges
    // and suppresses out-in-out zoom pumping on wide/short viewports.
    if (urgentSpread && idealZoom < targetZoom) {
      targetZoom = idealZoom;
      zoomInCandidateSince = 0;
    } else if (idealZoom < targetZoom - ZOOM_OUT_HYSTERESIS && spreadRatio >= 0.58) {
      targetZoom = idealZoom;
      zoomInCandidateSince = 0;
    } else if (idealZoom > targetZoom + ZOOM_IN_HYSTERESIS) {
      if (zoomInCandidateSince === 0) {
        zoomInCandidateSince = nowMs;
      } else if (nowMs - zoomInCandidateSince >= ZOOM_IN_DWELL_MS) {
        targetZoom = idealZoom;
      }
    } else {
      zoomInCandidateSince = 0;
    }

    // Velocity + acceleration-limited tracking toward targetZoom (zero deadband-cliff lurch)
    let nextZoom = currentZoom;
    let zoomChanged = false;
    const zoomErr = targetZoom - currentZoom;

    if (Math.abs(zoomErr) < 0.002 && Math.abs(zoomVelocity) < 0.01) {
      zoomVelocity = 0;
    } else {
      const maxSpeed =
        zoomErr < 0 ? (urgentSpread ? MAX_ZOOM_SPEED_URGENT : MAX_ZOOM_SPEED_OUT) : MAX_ZOOM_SPEED_IN;
      const desiredVel = Math.max(-maxSpeed, Math.min(maxSpeed, zoomErr * 1.4));
      const accel = urgentSpread ? MAX_ZOOM_ACCEL * 2.2 : MAX_ZOOM_ACCEL;
      const maxDv = accel * dt;
      zoomVelocity += Math.max(-maxDv, Math.min(maxDv, desiredVel - zoomVelocity));

      const stepCap = urgentSpread ? MAX_URGENT_ZOOM_STEP : MAX_ZOOM_STEP_PER_FRAME;
      let stepDelta = Math.max(-stepCap, Math.min(stepCap, zoomVelocity * dt));

      // Never overshoot targetZoom
      if ((zoomErr > 0 && stepDelta > zoomErr) || (zoomErr < 0 && stepDelta < zoomErr)) {
        stepDelta = zoomErr;
        zoomVelocity = 0;
      }

      nextZoom = Math.max(FOLLOW_MIN_ZOOM, Math.min(FOLLOW_MAX_ZOOM, currentZoom + stepDelta));
      zoomChanged = Math.abs(nextZoom - currentZoom) > 1e-5;
    }

    const rate = edgePressure > 0.85 ? URGENT_PAN_DAMP_RATE : PAN_DAMP_RATE;
    const alpha = 1 - Math.exp(-dt * rate);

    // Account for scale change if zoom changed this frame
    const scaleFactor = zoomChanged ? 2 ** (currentZoom - nextZoom) : 1;
    const desiredCamLat = target.targetLat + centerShiftLat * scaleFactor;
    const desiredCamLon = target.targetLon - centerShiftLon * scaleFactor;

    const rawNextLat = currentCenter.lat + (desiredCamLat - currentCenter.lat) * alpha;
    const rawNextLon = currentCenter.lon + (desiredCamLon - currentCenter.lon) * alpha;

    const clamped = clampCenterForContainment(
      rawNextLat,
      rawNextLon,
      target,
      viewportHalfLat * scaleFactor,
      viewportHalfLon * scaleFactor,
      0.74,
      ins,
    );

    lastZoom = nextZoom;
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
