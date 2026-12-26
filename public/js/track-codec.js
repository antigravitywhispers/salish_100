/**
 * Pure track decoding, geodesic math, and speed/distance helpers.
 * Decodes compact delta-encoded integer bundles produced by scripts/build_tracks.py.
 */

export const EARTH_RADIUS_METERS = 6_371_000;
export const METERS_PER_NM = 1852;
export const MPS_TO_KNOTS = 1.9438444924406;
export const GAP_THRESHOLD_SECONDS = 120;
const ROLLING_SPEED_WINDOW_SECONDS = 40;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

/**
 * Classify heart rate (beats per minute) into an endurance intensity zone for the HR gauge.
 */
export function classifyHeartRateZone(bpm) {
  if (!Number.isFinite(bpm) || bpm <= 0) return { zone: "none", label: "--" };
  if (bpm < 110) return { zone: "easy", label: "Easy" };
  if (bpm < 130) return { zone: "aerobic", label: "Aerobic" };
  if (bpm < 148) return { zone: "tempo", label: "Tempo" };
  if (bpm < 164) return { zone: "threshold", label: "Threshold" };
  return { zone: "peak", label: "Peak" };
}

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
  const avgSpeedsKt = new Float32Array(count);
  const blockStartIdx = new Int32Array(count);
  const blockEndIdx = new Int32Array(count);
  const coords = new Array(count);
  const hasRawHr = Array.isArray(raw.hr) && raw.hr.length === count;
  const heartRates = hasRawHr ? new Uint8Array(count) : null;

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
    if (heartRates) {
      const hrVal = Number(raw.hr[i]) || 0;
      heartRates[i] = hrVal >= 30 && hrVal <= 230 ? hrVal : 0;
    }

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

  // Index contiguous non-gap blocks so dynamic rolling speed windows never span across GPS breaks
  let blkStart = 0;
  for (let i = 0; i < count; i += 1) {
    if (i > 0 && times[i] - times[i - 1] > GAP_THRESHOLD_SECONDS) {
      for (let k = blkStart; k < i; k += 1) blockEndIdx[k] = i - 1;
      blkStart = i;
    }
    blockStartIdx[i] = blkStart;
  }
  for (let k = blkStart; k < count; k += 1) blockEndIdx[k] = count - 1;

  // Compute a ~40-second centered rolling average speed (respecting GPS gaps) as the default fallback
  let winLeft = 0;
  let winRight = 0;
  const halfWin = ROLLING_SPEED_WINDOW_SECONDS * 0.5;
  for (let i = 0; i < count; i += 1) {
    const t = times[i];
    while (winLeft < i && t - times[winLeft] > halfWin) winLeft += 1;
    while (winRight < count - 1 && times[winRight + 1] - t <= halfWin) winRight += 1;
    // Clamp window to never span across a recording gap
    let l = winLeft;
    while (l < i) {
      if (times[l + 1] - times[l] > GAP_THRESHOLD_SECONDS) {
        l += 1;
        winLeft = l;
      } else {
        break;
      }
    }
    let r = i;
    while (r < winRight && times[r + 1] - times[r] <= GAP_THRESHOLD_SECONDS) {
      r += 1;
    }
    const spanDt = times[r] - times[l];
    if (spanDt > 1) {
      const spanDist = cumDistM[r] - cumDistM[l];
      avgSpeedsKt[i] = Math.min(45, (spanDist / spanDt) * MPS_TO_KNOTS);
    } else {
      avgSpeedsKt[i] = speedsKt[i];
    }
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
    avgSpeedsKt,
    blockStartIdx,
    blockEndIdx,
    heartRates,
    hasHr: Boolean(heartRates),
    coords,
    startEpoch: times[0],
    endEpoch: times[count - 1],
    durationSeconds: Math.max(0, times[count - 1] - times[0]),
    totalDistanceNm: cumDistM[count - 1] / METERS_PER_NM,
  };
}
