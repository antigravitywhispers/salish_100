/**
 * Pure playback timeline math for single-leg and 7-day stitched Salish 100 voyage views.
 */

import {
  GAP_THRESHOLD_SECONDS,
  METERS_PER_NM,
  MPS_TO_KNOTS,
  bearingDegrees,
  distanceMeters,
} from "./track-codec.js";

export const SPEED_PRESETS = [1, 15, 60, 100, 180, 300, 360, 720, 1200, 2400, 3600];
export const DEFAULT_PLAYBACK_SPEED = 300;
export const MIN_PLAYBACK_SPEED = 1;
export const MAX_PLAYBACK_SPEED = 5000;
export const SPEED_SLIDER_MAX = 1000;
export const SPEED_AVG_PLAYBACK_SECONDS = 2; // Speed average spans 2 real playback seconds (e.g., 600 s at 300x)

/**
 * Convert a [0..SPEED_SLIDER_MAX] linear slider position into a smooth logarithmic speed [1..5000].
 */
export function sliderValueToSpeed(sliderValue) {
  const frac = Math.max(0, Math.min(1, Number(sliderValue) / SPEED_SLIDER_MAX));
  const raw = MIN_PLAYBACK_SPEED * (MAX_PLAYBACK_SPEED / MIN_PLAYBACK_SPEED) ** frac;
  if (raw <= 1.05) return 1;
  if (raw < 10) return Math.round(raw * 10) / 10;
  if (raw < 100) return Math.round(raw);
  if (raw < 1000) return Math.round(raw / 5) * 5;
  return Math.min(MAX_PLAYBACK_SPEED, Math.round(raw / 50) * 50);
}

/**
 * Inverse mapping from playback speed [1..5000] back to [0..SPEED_SLIDER_MAX] slider position.
 */
export function speedToSliderValue(speed) {
  const clamped = Math.max(MIN_PLAYBACK_SPEED, Math.min(MAX_PLAYBACK_SPEED, Number(speed) || 1));
  const frac =
    Math.log(clamped / MIN_PLAYBACK_SPEED) / Math.log(MAX_PLAYBACK_SPEED / MIN_PLAYBACK_SPEED);
  return Math.round(frac * SPEED_SLIDER_MAX);
}

export function formatSpeedLabel(speed, { verbose = false } = {}) {
  const val = Number(speed) || 1;
  if (val <= 1.05) return verbose ? "1× · real time" : "1×";
  return `${val}×`;
}

const pacificClockFormatter = new Intl.DateTimeFormat("en-US", {
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
  hour12: true,
  timeZone: "America/Los_Angeles",
  timeZoneName: "short",
});

const pacificShortFormatter = new Intl.DateTimeFormat("en-US", {
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
  timeZone: "America/Los_Angeles",
  timeZoneName: "short",
});

export function formatPacificClock(epochSeconds, compact = false) {
  if (!Number.isFinite(epochSeconds)) return "--:--";
  return (compact ? pacificShortFormatter : pacificClockFormatter).format(
    new Date(epochSeconds * 1000),
  );
}

export function formatDuration(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rem = total % 60;
  return [hours, minutes, rem].map((p) => String(p).padStart(2, "0")).join(":");
}

export function formatDurationShort(seconds) {
  const total = Math.max(0, Math.round(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (hours === 0) return `${minutes}m`;
  return `${hours}h ${String(minutes).padStart(2, "0")}m`;
}

export function formatSignedDuration(seconds) {
  const total = Math.floor(Math.abs(seconds));
  const sign = seconds < 0 && total > 0 ? "-" : "+";
  return `${sign}${formatDuration(total)}`;
}

/**
 * Compute single-day timeline bounds in either:
 * - "absolute": real Pacific wall-clock epoch seconds
 * - "aligned": seconds relative to each rider's launchEpoch (0 = departure from launch zone)
 */
export function computeDayTimelineBounds(riderTracks, mode = "absolute") {
  const active = riderTracks.filter((item) => item && item.decoded && item.visible !== false);
  if (active.length === 0) return null;

  if (mode === "aligned") {
    let start = Number.POSITIVE_INFINITY;
    let end = Number.NEGATIVE_INFINITY;
    for (const item of active) {
      const anchor = Number.isFinite(item.launchEpoch) ? item.launchEpoch : item.decoded.startEpoch;
      start = Math.min(start, item.decoded.startEpoch - anchor);
      end = Math.max(end, item.decoded.endEpoch - anchor);
    }
    return { start, end };
  }

  let start = Number.POSITIVE_INFINITY;
  let end = Number.NEGATIVE_INFINITY;
  for (const item of active) {
    start = Math.min(start, item.decoded.startEpoch);
    end = Math.max(end, item.decoded.endEpoch);
  }
  return { start, end };
}

/**
 * Convert a timeline cursor value to a specific track's epoch timestamp.
 */
export function timelineToTrackEpoch(timelineTime, item, mode = "absolute") {
  if (mode === "aligned") {
    const anchor = Number.isFinite(item.launchEpoch) ? item.launchEpoch : item.decoded.startEpoch;
    return anchor + timelineTime;
  }
  return timelineTime;
}

/**
 * Build chronological day chapters for All-Days stitched playback.
 */
export function buildAllDaysChapters(catalogDays) {
  return catalogDays.map((day) => ({
    id: day.id,
    dayNumber: day.dayNumber,
    label: day.label,
    shortLabel: day.shortLabel,
    fromStop: day.fromStop,
    toStop: day.toStop,
    startEpoch: day.startEpoch,
    endEpoch: day.endEpoch,
    timelineStart: day.timelineStart,
    timelineEnd: day.timelineEnd,
    spanSeconds: Math.max(1, day.timelineEnd - day.timelineStart),
  }));
}

/**
 * Locate the active day chapter and wall-clock epoch for a stitched All-Days timeline offset.
 */
export function findChapterAtTime(chapters, timelineTime) {
  if (!chapters || chapters.length === 0) return null;
  if (timelineTime <= chapters[0].timelineStart) {
    const first = chapters[0];
    return { chapter: first, index: 0, epochSeconds: first.startEpoch };
  }
  const lastIdx = chapters.length - 1;
  const last = chapters[lastIdx];
  if (timelineTime >= last.timelineEnd) {
    return { chapter: last, index: lastIdx, epochSeconds: last.endEpoch };
  }
  for (let i = 0; i < chapters.length; i += 1) {
    const ch = chapters[i];
    if (timelineTime >= ch.timelineStart && timelineTime < ch.timelineEnd) {
      return {
        chapter: ch,
        index: i,
        epochSeconds: ch.startEpoch + (timelineTime - ch.timelineStart),
      };
    }
  }
  return { chapter: last, index: lastIdx, epochSeconds: last.endEpoch };
}

/**
 * Compute the rolling average speed window (in track seconds) corresponding to
 * `SPEED_AVG_PLAYBACK_SECONDS` (2 s) of real-time playback at `playbackSpeed`
 * (e.g., 300x playback -> 600 s track-time rolling average).
 */
export function computeSpeedAverageWindowSeconds(playbackSpeed = DEFAULT_PLAYBACK_SPEED) {
  const safeSpeed =
    Number.isFinite(playbackSpeed) && playbackSpeed > 0 ? playbackSpeed : DEFAULT_PLAYBACK_SPEED;
  return SPEED_AVG_PLAYBACK_SECONDS * safeSpeed;
}

function interpolateCumDistInBlock(times, cumDistM, bStart, bEnd, targetEpoch) {
  if (targetEpoch <= times[bStart]) return cumDistM[bStart];
  if (targetEpoch >= times[bEnd]) return cumDistM[bEnd];
  let lo = bStart;
  let hi = bEnd;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= targetEpoch) lo = mid;
    else hi = mid;
  }
  const segDt = times[hi] - times[lo];
  const frac = segDt > 0 ? (targetEpoch - times[lo]) / segDt : 0;
  return cumDistM[lo] + (cumDistM[hi] - cumDistM[lo]) * frac;
}

/**
 * Compute a centered rolling average speed (in knots) over `windowSeconds` of track time
 * around `targetEpoch`, clamped cleanly to the contiguous non-gap track block.
 */
export function computeWindowAvgSpeedKt(decoded, targetEpoch, windowSeconds, anchorIndex = null) {
  if (
    !decoded ||
    !decoded.count ||
    decoded.count < 2 ||
    !Number.isFinite(targetEpoch) ||
    !Number.isFinite(windowSeconds) ||
    windowSeconds <= 0
  ) {
    return null;
  }
  const { count, times, cumDistM, speedsKt, blockStartIdx, blockEndIdx } = decoded;
  const last = count - 1;
  if (targetEpoch < times[0] || targetEpoch >= times[last]) return 0;

  let low = anchorIndex;
  if (!Number.isInteger(low) || low < 0 || low >= last) {
    low = 0;
    let high = last;
    while (low + 1 < high) {
      const mid = (low + high) >> 1;
      if (times[mid] <= targetEpoch) low = mid;
      else high = mid;
    }
  }

  if (times[low + 1] - times[low] > GAP_THRESHOLD_SECONDS) return 0;

  let bStart;
  let bEnd;
  if (blockStartIdx && blockEndIdx) {
    bStart = blockStartIdx[low];
    bEnd = blockEndIdx[low];
  } else {
    bStart = low;
    while (bStart > 0 && times[bStart] - times[bStart - 1] <= GAP_THRESHOLD_SECONDS) bStart -= 1;
    bEnd = low + 1;
    while (bEnd < last && times[bEnd + 1] - times[bEnd] <= GAP_THRESHOLD_SECONDS) bEnd += 1;
  }

  const halfWin = windowSeconds * 0.5;
  const tLo = Math.max(times[bStart], targetEpoch - halfWin);
  const tHi = Math.min(times[bEnd], targetEpoch + halfWin);
  const spanDt = tHi - tLo;
  if (spanDt <= 1e-6) return speedsKt[low] ?? 0;

  const distLo = interpolateCumDistInBlock(times, cumDistM, bStart, bEnd, tLo);
  const distHi = interpolateCumDistInBlock(times, cumDistM, bStart, bEnd, tHi);
  return Math.min(45, (Math.max(0, distHi - distLo) / spanDt) * MPS_TO_KNOTS);
}

/**
 * Binary-search a decoded track for the rider's exact interpolated state at targetEpoch.
 * When `speedWindowSeconds` is provided, `avgSpeedKt` is averaged over a centered window of
 * that duration (clamped to contiguous non-gap segments) instead of the static 40 s fallback.
 */
export function findTrackState(decoded, targetEpoch, { speedWindowSeconds = null } = {}) {
  const { count, lats, lons, times, cumDistM, speedsKt, avgSpeedsKt, heartRates } = decoded;
  if (count === 0) return null;

  if (targetEpoch < times[0]) {
    return {
      index: 0,
      lat: lats[0],
      lon: lons[0],
      speedKt: 0,
      avgSpeedKt: 0,
      hrBpm: null,
      distanceNm: 0,
      bearingDeg: count > 1 ? bearingDegrees(lats[0], lons[0], lats[1], lons[1]) : 0,
      started: false,
      finished: false,
      inGap: false,
      gapDurationSec: 0,
      active: false,
    };
  }

  const last = count - 1;
  if (targetEpoch >= times[last]) {
    return {
      index: last,
      lat: lats[last],
      lon: lons[last],
      speedKt: 0,
      avgSpeedKt: 0,
      hrBpm: null,
      distanceNm: cumDistM[last] / METERS_PER_NM,
      bearingDeg:
        last > 0 ? bearingDegrees(lats[last - 1], lons[last - 1], lats[last], lons[last]) : 0,
      started: true,
      finished: true,
      inGap: false,
      gapDurationSec: 0,
      active: false,
    };
  }

  let low = 0;
  let high = last;
  while (low + 1 < high) {
    const mid = (low + high) >> 1;
    if (times[mid] <= targetEpoch) low = mid;
    else high = mid;
  }

  const t1 = times[low];
  const t2 = times[high];
  const dt = t2 - t1;
  const frac = dt > 0 ? (targetEpoch - t1) / dt : 0;
  const inGap = dt > GAP_THRESHOLD_SECONDS;

  const lat = lats[low] + (lats[high] - lats[low]) * frac;
  const lon = lons[low] + (lons[high] - lons[low]) * frac;
  const segM = cumDistM[high] - cumDistM[low];
  const distM = cumDistM[low] + segM * frac;
  const speedKt = inGap ? 0 : speedsKt[low] + (speedsKt[high] - speedsKt[low]) * frac;
  const avgSrc = avgSpeedsKt ?? speedsKt;
  const dynamicAvg =
    !inGap && Number.isFinite(speedWindowSeconds) && speedWindowSeconds > 0
      ? computeWindowAvgSpeedKt(decoded, targetEpoch, speedWindowSeconds, low)
      : null;
  const avgSpeedKt = inGap
    ? 0
    : dynamicAvg !== null
      ? dynamicAvg
      : avgSrc[low] + (avgSrc[high] - avgSrc[low]) * frac;
  let hrBpm = null;
  if (heartRates && !inGap) {
    const hr1 = heartRates[low];
    const hr2 = heartRates[high];
    if (hr1 > 0 && hr2 > 0) hrBpm = Math.round(hr1 + (hr2 - hr1) * frac);
    else if (hr1 > 0) hrBpm = hr1;
    else if (hr2 > 0) hrBpm = hr2;
  }
  let bearingDeg = null;
  if (segM > 1) {
    bearingDeg = bearingDegrees(lats[low], lons[low], lats[high], lons[high]);
  } else if (!inGap) {
    // Look briefly across nearby non-gap points so slow GPS segments retain true heading
    let loW = low;
    let hiW = high;
    while (loW > 0 && times[low] - times[loW - 1] <= 25 && times[loW] - times[loW - 1] <= GAP_THRESHOLD_SECONDS) {
      loW -= 1;
    }
    while (hiW < last && times[hiW + 1] - times[high] <= 25 && times[hiW + 1] - times[hiW] <= GAP_THRESHOLD_SECONDS) {
      hiW += 1;
    }
    if (distanceMeters(lats[loW], lons[loW], lats[hiW], lons[hiW]) > 3) {
      bearingDeg = bearingDegrees(lats[loW], lons[loW], lats[hiW], lons[hiW]);
    }
  }

  return {
    index: low,
    lat,
    lon,
    speedKt,
    avgSpeedKt,
    hrBpm,
    distanceNm: distM / METERS_PER_NM,
    bearingDeg,
    started: true,
    finished: false,
    inGap,
    gapDurationSec: inGap ? dt : 0,
    active: true,
  };
}

/**
 * Point-to-point route progress [0, 1] projected onto the startStop -> endStop corridor.
 * Monotonic for north/south Salish 100 legs (replaces broken two-center loop angles).
 */
export function computeLegProgress(lat, lon, fromStop, toStop) {
  if (!fromStop || !toStop) return 0;
  const midLat = (fromStop.lat + toStop.lat) * 0.5;
  const lonScale = 111_320 * Math.cos((midLat * Math.PI) / 180);
  const latScale = 111_132;

  const ax = (toStop.lon - fromStop.lon) * lonScale;
  const ay = (toStop.lat - fromStop.lat) * latScale;
  const lenSq = ax * ax + ay * ay;
  if (lenSq < 1) return 0;

  const px = (lon - fromStop.lon) * lonScale;
  const py = (lat - fromStop.lat) * latScale;
  const proj = (px * ax + py * ay) / lenSq;

  // Snap to 100% if within 200 m of destination harbor
  if (distanceMeters(lat, lon, toStop.lat, toStop.lon) <= 200) return 1;
  return Math.max(0, Math.min(1, proj));
}

/**
 * Default playback speed for both single-leg and 7-day voyage views (300× real time).
 */
export function computeDefaultPlaybackSpeed() {
  return DEFAULT_PLAYBACK_SPEED;
}

/**
 * In "Let's Be Real" modes, switch to stand-up paddling whenever an active sailor
 * is moving at or below 2.5 mph (~2.172 knots) AND is not sailing downwind
 * (within a 100° total arc / ±50° on either side of straight downwind).
 */
export const MPH_PER_KNOT = 1.150779448;
export const PADDLING_SPEED_THRESHOLD_MPH = 2.5;
export const PADDLING_SPEED_THRESHOLD_KT = PADDLING_SPEED_THRESHOLD_MPH / MPH_PER_KNOT;
export const DOWNWIND_SAILING_HALF_ANGLE_DEG = 50;
export const SUSTAINED_ANIMATION_MIN_SECONDS = 300; // Require >= 5 minutes before triggering paddling or zen animations
export const TACK_HYSTERESIS_DEG = 10;

/**
 * Verified real-world segments where a sailor kept their sail rolled up and stand-up
 * paddled even when tidal assist + strong paddling pushed GPS speed slightly above 2.5 mph.
 * - Stewart_M on Day 3 (2026-07-19): paddled from Longbranch launch (08:40:01 PDT) until
 *   landing at Gibson Point, Fox Island (11:18:25 PDT) to rig his Sailworks Retro 10.0.
 */
export const FORCED_PADDLING_SEGMENTS = Object.freeze([
  Object.freeze({
    dayId: "2026-07-19",
    riderId: "Stewart_M",
    startEpoch: 1784475601, // 2026-07-19 08:40:01 PDT (start of Day 3)
    endEpoch: 1784485105, // 2026-07-19 11:18:25 PDT (landing at Fox Island beach)
  }),
]);

export function isForcedPaddling(dayId, riderId, epochSeconds) {
  if (!dayId || !riderId || !Number.isFinite(epochSeconds)) return false;
  return FORCED_PADDLING_SEGMENTS.some(
    (seg) =>
      seg.dayId === dayId &&
      seg.riderId === riderId &&
      epochSeconds >= seg.startEpoch &&
      epochSeconds <= seg.endEpoch,
  );
}

export function signedAngleDiffDeg(aDeg, bDeg) {
  if (!Number.isFinite(aDeg) || !Number.isFinite(bDeg)) return Number.NaN;
  return ((((aDeg - bDeg) % 360) + 540) % 360) - 180;
}

export function angularDifferenceDeg(aDeg, bDeg) {
  return Math.abs(signedAngleDiffDeg(aDeg, bDeg));
}

export function isSailingDownwind(
  bearingDeg,
  windFlowDeg,
  halfAngleDeg = DOWNWIND_SAILING_HALF_ANGLE_DEG,
) {
  if (!Number.isFinite(bearingDeg) || !Number.isFinite(windFlowDeg)) return false;
  return angularDifferenceDeg(bearingDeg, windFlowDeg) <= halfAngleDeg + 1e-9;
}

export function isPaddlingSpeed(speedKt) {
  return Number.isFinite(speedKt) && speedKt * MPH_PER_KNOT <= PADDLING_SPEED_THRESHOLD_MPH + 1e-9;
}

export function isZenState(trackState, minSeconds = SUSTAINED_ANIMATION_MIN_SECONDS) {
  if (!trackState || !trackState.inGap) return false;
  if (Number.isFinite(trackState.gapDurationSec)) {
    return trackState.gapDurationSec >= minSeconds;
  }
  return true;
}

export function isPaddlingState(
  trackState,
  windFlowDeg = null,
  minSeconds = SUSTAINED_ANIMATION_MIN_SECONDS,
) {
  if (!trackState || !trackState.active) return false;
  if (trackState.forcedPaddling && !isZenState(trackState, minSeconds)) return true;
  if (trackState.inGap) return false;
  const speed = Number.isFinite(trackState.avgSpeedKt) ? trackState.avgSpeedKt : trackState.speedKt;
  if (!isPaddlingSpeed(speed)) return false;
  if (isSailingDownwind(trackState.bearingDeg, windFlowDeg)) return false;
  if (Number.isFinite(trackState.paddlingDurationSec)) {
    return trackState.paddlingDurationSec >= minSeconds;
  }
  return true;
}

/**
 * Measure the contiguous duration (in seconds) of the paddling condition spanning `trackState`
 * along a decoded track, scanning backward and forward up to `maxNeedSec` (default 5 minutes).
 * Scrub-safe and playback-speed independent: returns >= 300 s if and only if paddling holds
 * continuously for at least 5 minutes across the current segment.
 */
export function computePaddlingRunSeconds(
  decoded,
  trackState,
  windFlowDeg = null,
  maxNeedSec = SUSTAINED_ANIMATION_MIN_SECONDS,
  speedWindowSeconds = null,
) {
  if (!decoded || !trackState || !trackState.active || trackState.inGap) return 0;
  const curSpeed = Number.isFinite(trackState.avgSpeedKt) ? trackState.avgSpeedKt : trackState.speedKt;
  if (!isPaddlingSpeed(curSpeed) || isSailingDownwind(trackState.bearingDeg, windFlowDeg)) {
    return 0;
  }

  const { count, lats, lons, times, cumDistM, speedsKt, avgSpeedsKt } = decoded;
  if (!count || count < 2) return 0;
  const avgSrc = avgSpeedsKt ?? speedsKt;
  const useDynamicWin = Number.isFinite(speedWindowSeconds) && speedWindowSeconds > 0;
  const baseIdx = Math.max(0, Math.min(count - 2, trackState.index ?? 0));

  const isSegPaddling = (segIdx) => {
    const dt = times[segIdx + 1] - times[segIdx];
    if (dt <= 0 || dt > GAP_THRESHOLD_SECONDS) return false;
    const segSpeed = useDynamicWin
      ? computeWindowAvgSpeedKt(
          decoded,
          0.5 * (times[segIdx] + times[segIdx + 1]),
          speedWindowSeconds,
          segIdx,
        )
      : 0.5 * (avgSrc[segIdx] + avgSrc[segIdx + 1]);
    if (!isPaddlingSpeed(segSpeed)) return false;
    if (Number.isFinite(windFlowDeg)) {
      const segM = cumDistM[segIdx + 1] - cumDistM[segIdx];
      if (segM > 1) {
        const segBearing = bearingDegrees(lats[segIdx], lons[segIdx], lats[segIdx + 1], lons[segIdx + 1]);
        if (isSailingDownwind(segBearing, windFlowDeg)) return false;
      }
    }
    return true;
  };

  let leftSeg = baseIdx;
  let rightSeg = baseIdx;
  let runStart = times[leftSeg];
  let runEnd = times[rightSeg + 1];

  while (runEnd - runStart < maxNeedSec && leftSeg > 0 && isSegPaddling(leftSeg - 1)) {
    leftSeg -= 1;
    runStart = times[leftSeg];
  }
  while (runEnd - runStart < maxNeedSec && rightSeg + 1 < count - 1 && isSegPaddling(rightSeg + 1)) {
    rightSeg += 1;
    runEnd = times[rightSeg + 1];
  }

  return Math.max(0, runEnd - runStart);
}

/**
 * Downwind (within ±50° of straight downwind) at <=2.5 mph pumps the sail rather than dropping
 * the rig to stand-up paddle.
 */
export function isPumpingState(trackState, windFlowDeg = null) {
  if (!trackState || !trackState.active || trackState.inGap || trackState.forcedPaddling) return false;
  const speed = Number.isFinite(trackState.avgSpeedKt) ? trackState.avgSpeedKt : trackState.speedKt;
  if (!isPaddlingSpeed(speed)) return false;
  return isSailingDownwind(trackState.bearingDeg, windFlowDeg);
}

export function shouldShowPaddlingIcon(iconType, trackState, windFlowDeg = null) {
  if (iconType !== "lets-be-real") return false;
  return isPaddlingState(trackState, windFlowDeg);
}

export function shouldShowPumpingIcon(iconType, trackState, windFlowDeg = null) {
  if (iconType !== "lets-be-real") return false;
  return isPumpingState(trackState, windFlowDeg);
}

/**
 * Determine horizontal sail flip (port vs. starboard tack) relative to the wind axis.
 * Only flips when the sailor turns cleanly through dead downwind (gybe, rel=0°) or
 * dead upwind (tack, rel=±180°), with a ±10° hysteresis deadband to prevent GPS jitter.
 */
export function computeSailFlipForTack(
  bearingDeg,
  windFlowDeg,
  prevFlipped = null,
  hysteresisDeg = TACK_HYSTERESIS_DEG,
) {
  const fallback = typeof prevFlipped === "boolean" ? prevFlipped : false;
  if (!Number.isFinite(bearingDeg)) return fallback;
  if (!Number.isFinite(windFlowDeg)) {
    return typeof prevFlipped === "boolean"
      ? prevFlipped
      : bearingDeg > 180 && bearingDeg < 355;
  }
  const rel = signedAngleDiffDeg(bearingDeg, windFlowDeg);
  if (!Number.isFinite(rel)) return fallback;

  const absRel = Math.abs(rel);
  // Inside deadband around dead downwind (0°) or dead upwind (±180°): preserve current tack
  if (typeof prevFlipped === "boolean" && (absRel < hysteresisDeg || absRel > 180 - hysteresisDeg)) {
    return prevFlipped;
  }
  return rel < 0;
}
