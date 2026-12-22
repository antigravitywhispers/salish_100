/**
 * Historical Puget Sound wind sensor decoder and spatiotemporal vector interpolator.
 *
 * Uses circular (u, v) vector interpolation so wind direction smoothly crosses 360/0 deg North
 * without wrapping backward through South, and selects the nearest active marine/airport sensor
 * to the fleet's current coordinates.
 */

import { METERS_PER_NM, distanceMeters } from "./track-codec.js";

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const CARDINALS_16 = [
  "N", "NNE", "NE", "ENE",
  "E", "ESE", "SE", "SSE",
  "S", "SSW", "SW", "WSW",
  "W", "WNW", "NW", "NNW",
];

const DEFAULT_MAX_GAP_SECONDS = 5400; // 90 min bracketing limit
export const WIND_LOCAL_MAX_NM = 4.0;
export const WIND_NEARBY_MAX_NM = 9.0;

/**
 * Classify how representative a wind sensor reading is based on distance from the sailors.
 * Puget Sound winds vary sharply across channels and headlands, so distant sensors are flagged.
 */
export function classifySensorReliability(distanceNm) {
  if (!Number.isFinite(distanceNm) || distanceNm <= WIND_LOCAL_MAX_NM) {
    return { reliability: "local", reliabilityLabel: "Local" };
  }
  if (distanceNm <= WIND_NEARBY_MAX_NM) {
    return { reliability: "nearby", reliabilityLabel: "Nearby" };
  }
  return { reliability: "distant", reliabilityLabel: "Far" };
}

export function degreesToCardinal(deg) {
  if (!Number.isFinite(deg) || deg < 0) return "Calm";
  const norm = ((deg % 360) + 360) % 360;
  return CARDINALS_16[Math.round(norm / 22.5) % 16];
}

export function classifyWindTier(speedKt) {
  if (!Number.isFinite(speedKt) || speedKt < 1.0) return "calm";
  if (speedKt < 7.0) return "light";
  if (speedKt < 12.0) return "moderate";
  if (speedKt < 17.0) return "fresh";
  return "strong";
}

/**
 * Decode a compiled public/data/wind.<hash>.json payload into flat typed arrays per station.
 */
export function decodeWindBundle(raw) {
  if (!raw || !Array.isArray(raw.stations)) {
    return { stations: [] };
  }
  const stations = raw.stations
    .map((st) => {
      const dt = st.dt || [];
      const n = dt.length;
      if (n === 0) return null;
      const times = new Float64Array(n);
      const speedsKt = new Float32Array(n);
      const gustsKt = new Float32Array(n);
      const dirsDeg = new Int16Array(n);
      let accT = Number(st.t0) || 0;
      for (let i = 0; i < n; i += 1) {
        accT += Number(dt[i]) || 0;
        times[i] = accT;
        speedsKt[i] = (Number(st.s10?.[i]) || 0) / 10;
        gustsKt[i] = (Number(st.g10?.[i]) || 0) / 10;
        dirsDeg[i] = Number.isFinite(st.d?.[i]) ? st.d[i] : -1;
      }
      return {
        id: st.id,
        name: st.name,
        shortName: st.shortName || st.name,
        source: st.source || "",
        kind: st.kind || "marine",
        lat: Number(st.lat),
        lon: Number(st.lon),
        times,
        speedsKt,
        gustsKt,
        dirsDeg,
      };
    })
    .filter(Boolean);
  return { stations };
}

/**
 * Sample a single decoded station at epochSeconds using circular (u, v) vector interpolation.
 */
export function sampleStationWind(
  station,
  epochSeconds,
  { maxGapSeconds = DEFAULT_MAX_GAP_SECONDS } = {},
) {
  if (!station || !station.times || station.times.length === 0 || !Number.isFinite(epochSeconds)) {
    return null;
  }
  const { times, speedsKt, gustsKt, dirsDeg } = station;
  const n = times.length;

  // Reject timestamps far outside station coverage
  if (epochSeconds < times[0] - maxGapSeconds || epochSeconds > times[n - 1] + maxGapSeconds) {
    return null;
  }

  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (times[mid] <= epochSeconds) lo = mid;
    else hi = mid - 1;
  }

  const i0 = lo;
  const i1 = Math.min(n - 1, lo + 1);
  const t0 = times[i0];
  const t1 = times[i1];

  // If timestamp is before first sample or after last sample (within maxGapSeconds), clamp to boundary
  if (epochSeconds <= t0 || i0 === i1) {
    const speedKt = speedsKt[i0];
    const gustKt = gustsKt[i0] > speedKt ? gustsKt[i0] : 0;
    const fromDeg = dirsDeg[i0] >= 0 ? dirsDeg[i0] : -1;
    return finalizeReading(station, speedKt, gustKt, fromDeg, Math.abs(epochSeconds - t0));
  }

  const span = t1 - t0;
  if (span > maxGapSeconds) {
    // Choose nearest sample only if it is within half maxGapSeconds
    const dist0 = Math.abs(epochSeconds - t0);
    const dist1 = Math.abs(t1 - epochSeconds);
    if (Math.min(dist0, dist1) > maxGapSeconds * 0.5) return null;
    const idx = dist0 <= dist1 ? i0 : i1;
    const speedKt = speedsKt[idx];
    const gustKt = gustsKt[idx] > speedKt ? gustsKt[idx] : 0;
    const fromDeg = dirsDeg[idx] >= 0 ? dirsDeg[idx] : -1;
    return finalizeReading(station, speedKt, gustKt, fromDeg, Math.min(dist0, dist1));
  }

  const alpha = Math.max(0, Math.min(1, (epochSeconds - t0) / span));
  const s0 = speedsKt[i0];
  const s1 = speedsKt[i1];
  const d0 = dirsDeg[i0];
  const d1 = dirsDeg[i1];
  const g0 = gustsKt[i0] > s0 ? gustsKt[i0] : s0;
  const g1 = gustsKt[i1] > s1 ? gustsKt[i1] : s1;
  const hasGust = gustsKt[i0] > 0 || gustsKt[i1] > 0;

  // Interpolate speed linearly so opposing gusts don't artificially cancel scalar wind speed to zero,
  // while interpolating direction along the shortest circular arc via unit-vector slerp.
  const speedKt = s0 + (s1 - s0) * alpha;
  const rawGust = hasGust ? g0 + (g1 - g0) * alpha : 0;
  const gustKt = rawGust > speedKt + 0.5 ? rawGust : 0;

  let fromDeg = -1;
  if (d0 >= 0 && d1 >= 0) {
    const r0 = d0 * DEG_TO_RAD;
    const r1 = d1 * DEG_TO_RAD;
    // Weight unit direction vectors by speed (min 0.25) so near-calm readings don't jerk direction
    const w0 = (1 - alpha) * Math.max(0.25, s0);
    const w1 = alpha * Math.max(0.25, s1);
    const vx = w0 * Math.sin(r0) + w1 * Math.sin(r1);
    const vy = w0 * Math.cos(r0) + w1 * Math.cos(r1);
    if (Math.hypot(vx, vy) > 1e-5) {
      fromDeg = (((Math.atan2(vx, vy) * RAD_TO_DEG) % 360) + 360) % 360;
    } else {
      fromDeg = d0;
    }
  } else if (d0 >= 0) {
    fromDeg = d0;
  } else if (d1 >= 0) {
    fromDeg = d1;
  }

  return finalizeReading(
    station,
    speedKt,
    gustKt,
    fromDeg,
    Math.min(Math.abs(epochSeconds - t0), Math.abs(t1 - epochSeconds)),
  );
}

function finalizeReading(station, speedKt, gustKt, fromDeg, nearestDeltaSec) {
  const calm = speedKt < 0.8;
  const variable = !calm && fromDeg < 0;
  const hasDirection = !calm && !variable;
  const normFrom = hasDirection ? ((Math.round(fromDeg) % 360) + 360) % 360 : -1;
  // Wind flow vector points downwind (direction the wind pushes the sail across a north-up map)
  const flowDeg = hasDirection ? (normFrom + 180) % 360 : 0;
  return {
    speedKt: Math.round(speedKt * 10) / 10,
    gustKt: gustKt > speedKt + 1.0 ? Math.round(gustKt * 10) / 10 : 0,
    fromDeg: normFrom,
    flowDeg,
    cardinal: calm ? "Calm" : variable ? "VRB" : degreesToCardinal(normFrom),
    calm,
    variable,
    hasDirection,
    tier: calm ? "calm" : classifyWindTier(speedKt),
    stationId: station.id,
    stationName: station.shortName || station.name,
    stationSource: station.source,
    stationKind: station.kind,
    nearestDeltaSec: Math.round(nearestDeltaSec),
  };
}

/**
 * Sample wind for the fleet's current geographic coordinates by always selecting the strictly
 * closest active sensor and tagging its proximity reliability (local / nearby / distant).
 */
export function sampleFleetWind(windBundle, epochSeconds, lat, lon) {
  if (!windBundle || !Array.isArray(windBundle.stations) || windBundle.stations.length === 0) {
    return null;
  }
  const hasCoords = Number.isFinite(lat) && Number.isFinite(lon);
  let best = null;
  let bestDistNm = Number.POSITIVE_INFINITY;

  for (const station of windBundle.stations) {
    const reading = sampleStationWind(station, epochSeconds);
    if (!reading) continue;
    const distMeters = hasCoords ? distanceMeters(lat, lon, station.lat, station.lon) : 0;
    const distNm = distMeters / METERS_PER_NM;
    if (distNm < bestDistNm) {
      bestDistNm = distNm;
      const roundedDist = Math.round(distNm * 10) / 10;
      const rel = classifySensorReliability(roundedDist);
      best = {
        ...reading,
        distanceNm: roundedDist,
        reliability: rel.reliability,
        reliabilityLabel: rel.reliabilityLabel,
      };
    }
  }
  return best;
}
