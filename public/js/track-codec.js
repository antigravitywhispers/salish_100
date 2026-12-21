/**
 * Pure track decoding, geodesic math, and speed/distance helpers.
 * Decodes compact delta-encoded integer bundles produced by scripts/build_tracks.py.
 */

export const EARTH_RADIUS_METERS = 6_371_000;
export const METERS_PER_NM = 1852;
export const MPS_TO_KNOTS = 1.9438444924406;
export const GAP_THRESHOLD_SECONDS = 120;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

export function distanceMeters(lat1, lon1, lat2, lon2) {
  const dLat = (lat2 - lat1) * DEG_TO_RAD;
  const dLon = (lon2 - lon1) * DEG_TO_RAD;
  const rLat1 = lat1 * DEG_TO_RAD;
  const rLat2 = lat2 * DEG_TO_RAD;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rLat1) * Math.cos(rLat2) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_METERS * Math.atan2(Math.sqrt(h), Math.sqrt(Math.max(0, 1 - h)));
}

export function bearingDegrees(lat1, lon1, lat2, lon2) {
  const rLat1 = lat1 * DEG_TO_RAD;
  const rLat2 = lat2 * DEG_TO_RAD;
  const dLon = (lon2 - lon1) * DEG_TO_RAD;
  const y = Math.sin(dLon) * Math.cos(rLat2);
  const x =
    Math.cos(rLat1) * Math.sin(rLat2) -
    Math.sin(rLat1) * Math.cos(rLat2) * Math.cos(dLon);
  return ((Math.atan2(y, x) * RAD_TO_DEG) % 360 + 360) % 360;
}

/**
 * Blend a 6-digit hex color toward its perceptual luminance so completed previous-day
 * tracks stay identifiable per sailor while visibly receding behind the active leg.
 */
export function desaturateHex(hex, amount = 0.58) {
  if (typeof hex !== "string" || !/^#[\da-f]{6}$/i.test(hex)) return hex;
  const t = Math.max(0, Math.min(1, amount));
  const r = Number.parseInt(hex.slice(1, 3), 16);
  const g = Number.parseInt(hex.slice(3, 5), 16);
  const b = Number.parseInt(hex.slice(5, 7), 16);
  const luma = 0.299 * r + 0.587 * g + 0.114 * b;
  const mix = (c) => Math.max(0, Math.min(255, Math.round(c + (luma - c) * t)));
  return `#${[mix(r), mix(g), mix(b)].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

export function decodeDeltaTrack(raw) {
  if (!raw || !Array.isArray(raw.lat) || !Array.isArray(raw.lon) || !Array.isArray(raw.dt)) {
    throw new Error("Invalid track bundle: missing lat, lon, or dt arrays.");
  }
  const count = raw.lat.length;
  if (count < 2 || raw.lon.length !== count || raw.dt.length !== count) {
    throw new Error("Invalid track bundle: coordinate and time array lengths mismatch.");
  }
  const scale = Number(raw.scale) || 100_000;
  const t0 = Number(raw.t0);
  if (!Number.isFinite(t0)) {
    throw new Error("Invalid track bundle: non-finite t0.");
  }

  const lats = new Float64Array(count);
  const lons = new Float64Array(count);
  const times = new Float64Array(count);
  const cumDistM = new Float64Array(count);
  const speedsKt = new Float32Array(count);
  const coords = new Array(count);

  let accLat = 0;
  let accLon = 0;
  let accTime = t0;

  for (let i = 0; i < count; i += 1) {
    accLat += raw.lat[i];
    accLon += raw.lon[i];
    accTime += raw.dt[i];

    const lat = accLat / scale;
    const lon = accLon / scale;
    lats[i] = lat;
    lons[i] = lon;
    times[i] = accTime;
    coords[i] = [lat, lon];

    if (i > 0) {
      const segM = distanceMeters(lats[i - 1], lons[i - 1], lat, lon);
      cumDistM[i] = cumDistM[i - 1] + segM;
      const segDt = times[i] - times[i - 1];
      if (segDt > 0 && segDt <= GAP_THRESHOLD_SECONDS) {
        speedsKt[i] = Math.min(45, (segM / segDt) * MPS_TO_KNOTS);
      } else {
        speedsKt[i] = 0;
      }
    }
  }

  // Smooth instantaneous speed over a ±1 neighbor window to reduce GPS jitter while keeping stops crisp
  if (count >= 3) {
    const smoothed = new Float32Array(count);
    smoothed[0] = speedsKt[1];
    smoothed[count - 1] = speedsKt[count - 1];
    for (let i = 1; i < count - 1; i += 1) {
      const dtPrev = times[i] - times[i - 1];
      const dtNext = times[i + 1] - times[i];
      if (dtPrev > GAP_THRESHOLD_SECONDS || dtNext > GAP_THRESHOLD_SECONDS) {
        smoothed[i] = 0;
      } else {
        smoothed[i] = (speedsKt[i] + speedsKt[i + 1]) * 0.5;
      }
    }
    speedsKt.set(smoothed);
  } else {
    speedsKt[0] = speedsKt[1];
  }

  return {
    riderId: raw.riderId ?? null,
    approximate: Boolean(raw.approximate),
    count,
    lats,
    lons,
    times,
    cumDistM,
    speedsKt,
    coords,
    startEpoch: times[0],
    endEpoch: times[count - 1],
    durationSeconds: Math.max(0, times[count - 1] - times[0]),
    totalDistanceNm: cumDistM[count - 1] / METERS_PER_NM,
  };
}
