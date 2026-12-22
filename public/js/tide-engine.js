/**
 * Puget Sound harmonic tidal current decoder and nearest-station interpolator.
 *
 * Uses official NOAA CO-OPS ADCP-derived harmonic current predictions along the
 * Olympia -> Port Townsend Salish 100 corridor, mapping signed major-axis velocity
 * (+ = Flood / Inflow into Puget Sound, - = Ebb / Outflow) to exact compass flow
 * heading, current strength tier, and station proximity reliability.
 */

import { METERS_PER_NM, distanceMeters } from "./track-codec.js";
import { classifySensorReliability, degreesToCardinal } from "./wind-engine.js";

export const SLACK_CURRENT_THRESHOLD_KT = 0.15;

export function classifyCurrentTier(speedKt) {
  if (!Number.isFinite(speedKt) || speedKt < SLACK_CURRENT_THRESHOLD_KT) return "slack";
  if (speedKt < 0.8) return "light";
  if (speedKt < 1.8) return "moderate";
  if (speedKt < 3.0) return "strong";
  return "ripping";
}

/**
 * Decode a compiled public/data/tides.<hash>.json payload into flat Float32Arrays per station.
 */
export function decodeTideBundle(raw) {
  if (!raw || !Array.isArray(raw.stations)) {
    return { stations: [] };
  }
  const stations = raw.stations
    .map((st) => {
      const v10 = st.v10 || [];
      const n = v10.length;
      const stepSec = Number(st.stepSec) || 1800;
      if (n === 0 || stepSec <= 0) return null;
      const velocitiesKt = new Float32Array(n);
      for (let i = 0; i < n; i += 1) {
        velocitiesKt[i] = (Number(v10[i]) || 0) / 10;
      }
      const floodDir = ((Math.round(Number(st.floodDir) || 0) % 360) + 360) % 360;
      const ebbDir = ((Math.round(Number(st.ebbDir) || 0) % 360) + 360) % 360;
      return {
        id: st.id,
        name: st.name,
        shortName: st.shortName || st.name,
        source: st.source || "NOAA CO-OPS",
        lat: Number(st.lat),
        lon: Number(st.lon),
        depthFt: Number.isFinite(Number(st.depthFt)) ? Number(st.depthFt) : null,
        floodDir,
        ebbDir,
        t0: Number(st.t0) || 0,
        stepSec,
        velocitiesKt,
      };
    })
    .filter(Boolean);
  return { stations };
}

/**
 * Sample a single decoded tidal current station at epochSeconds using linear interpolation
 * along the regular 30-minute harmonic curve (O(1) direct index lookup).
 */
export function sampleStationCurrent(station, epochSeconds) {
  if (
    !station ||
    !station.velocitiesKt ||
    station.velocitiesKt.length === 0 ||
    !Number.isFinite(epochSeconds)
  ) {
    return null;
  }
  const { t0, stepSec, velocitiesKt } = station;
  const n = velocitiesKt.length;
  const tEnd = t0 + (n - 1) * stepSec;

  // Reject timestamps far outside compiled July 17-24 voyage coverage
  if (epochSeconds < t0 - stepSec || epochSeconds > tEnd + stepSec) {
    return null;
  }

  let signedKt;
  if (epochSeconds <= t0 || n === 1) {
    signedKt = velocitiesKt[0];
  } else if (epochSeconds >= tEnd) {
    signedKt = velocitiesKt[n - 1];
  } else {
    const pos = (epochSeconds - t0) / stepSec;
    const i0 = Math.floor(pos);
    const i1 = Math.min(n - 1, i0 + 1);
    const frac = pos - i0;
    signedKt = velocitiesKt[i0] + (velocitiesKt[i1] - velocitiesKt[i0]) * frac;
  }

  const speedKt = Math.abs(signedKt);
  const slack = speedKt < SLACK_CURRENT_THRESHOLD_KT;
  const phase = slack ? "slack" : signedKt > 0 ? "flood" : "ebb";
  const phaseLabel = slack ? "Slack" : phase === "flood" ? "Flood" : "Ebb";
  const flowLabel = slack ? "Slack" : phase === "flood" ? "Inflow" : "Outflow";
  const hasDirection = !slack;
  const flowDeg = phase === "flood" ? station.floodDir : phase === "ebb" ? station.ebbDir : 0;

  return {
    signedKt: Math.round(signedKt * 10) / 10,
    speedKt: Math.round(speedKt * 10) / 10,
    phase,
    phaseLabel,
    flowLabel,
    flowDeg,
    hasDirection,
    cardinal: hasDirection ? degreesToCardinal(flowDeg) : "Slack",
    tier: classifyCurrentTier(speedKt),
    stationId: station.id,
    stationName: station.shortName || station.name,
    stationSource: station.source,
    depthFt: station.depthFt,
  };
}

/**
 * Select the strictly closest NOAA tidal current station to the fleet's coordinates
 * and tag its proximity reliability (local / nearby / distant).
 */
export function sampleFleetCurrent(tideBundle, epochSeconds, lat, lon) {
  if (!tideBundle || !Array.isArray(tideBundle.stations) || tideBundle.stations.length === 0) {
    return null;
  }
  const hasCoords = Number.isFinite(lat) && Number.isFinite(lon);
  let best = null;
  let bestDistNm = Number.POSITIVE_INFINITY;

  for (const station of tideBundle.stations) {
    const reading = sampleStationCurrent(station, epochSeconds);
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
