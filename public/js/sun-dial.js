/**
 * Pure solar-position & Majora's Mask-inspired time-of-day dial math for Puget Sound.
 * Computes astronomical solar altitude/azimuth using NOAA/USNO low-precision ephemeris
 * equations (accurate within ~0.5 deg) and maps local Pacific time onto a 180-deg celestial arch.
 */

export const DEFAULT_SOLAR_LAT = 47.6; // Central Puget Sound (Seattle / Bainbridge)
export const DEFAULT_SOLAR_LON = -122.6;
export const DIAL_START_HOUR = 5; // 5:00 AM PDT (near July sunrise, -82 deg East)
export const DIAL_END_HOUR = 21; // 9:00 PM PDT (near July sunset, +82 deg West)
export const DIAL_HALF_ARC_DEG = 82;
export const DIAL_CENTER_X = 100;
export const DIAL_CENTER_Y = 82;
export const DIAL_TRACK_RADIUS = 64;

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

const pacificPartsFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  year: "numeric",
  month: "long",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

const pacificShortTimeFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

const dateOnlyFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  month: "long",
  day: "numeric",
  year: "numeric",
});

/**
 * Format an ISO YYYY-MM-DD voyage day id into a readable title-card date (e.g. "July 21, 2026").
 */
export function formatDayTitleDate(dayId) {
  if (!dayId || typeof dayId !== "string") return "";
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayId.trim());
  if (!match) return "";
  const dt = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return dateOnlyFormatter.format(dt);
}

/**
 * Extract local Pacific time components for an epoch timestamp.
 */
export function getPacificTimeParts(epochSeconds) {
  const date = new Date(epochSeconds * 1000);
  const parts = pacificPartsFormatter.formatToParts(date);
  const map = {};
  for (const p of parts) {
    if (p.type !== "literal") map[p.type] = p.value;
  }
  const rawHour = Number(map.hour ?? 0);
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(map.minute ?? 0);
  const second = Number(map.second ?? 0);
  const decimalHour = hour + minute / 60 + second / 3600;

  return {
    year: Number(map.year ?? 2026),
    month: map.month ?? "July",
    day: Number(map.day ?? 17),
    hour,
    minute,
    second,
    decimalHour,
    shortTime: pacificShortTimeFormatter.format(date),
    dateText: `${map.month ?? "July"} ${map.day ?? "17"}, ${map.year ?? "2026"}`,
  };
}

/**
 * Compute real astronomical solar altitude & compass azimuth (degrees) for a given UTC epoch
 * and observer coordinates (default: central Puget Sound).
 */
export function computeSolarElevation(
  epochSeconds,
  lat = DEFAULT_SOLAR_LAT,
  lon = DEFAULT_SOLAR_LON,
) {
  // Days since J2000.0 (2000-01-01T12:00:00Z = Unix 946728000)
  const n = (epochSeconds - 946728000) / 86400;

  // Mean longitude & mean anomaly of the Sun (degrees)
  const L = (((280.46 + 0.9856474 * n) % 360) + 360) % 360;
  const g = (((357.528 + 0.9856003 * n) % 360) + 360) % 360;
  const gRad = g * DEG_TO_RAD;

  // Ecliptic longitude & obliquity of the ecliptic
  const lambdaRad = (L + 1.915 * Math.sin(gRad) + 0.02 * Math.sin(2 * gRad)) * DEG_TO_RAD;
  const epsilonRad = (23.439 - 0.0000004 * n) * DEG_TO_RAD;

  // Right ascension (hours) and declination (radians)
  const sinDecl = Math.sin(epsilonRad) * Math.sin(lambdaRad);
  const declRad = Math.asin(Math.max(-1, Math.min(1, sinDecl)));
  const raRad = Math.atan2(
    Math.cos(epsilonRad) * Math.sin(lambdaRad),
    Math.cos(lambdaRad),
  );

  // Greenwich Mean Sidereal Time (radians) + Local Hour Angle
  const gmstDeg = (((280.46061837 + 360.98564736629 * n) % 360) + 360) % 360;
  const lstRad = (gmstDeg + lon) * DEG_TO_RAD;
  const hourAngleRad = lstRad - raRad;

  const latRad = lat * DEG_TO_RAD;
  const sinAlt =
    Math.sin(latRad) * Math.sin(declRad) +
    Math.cos(latRad) * Math.cos(declRad) * Math.cos(hourAngleRad);
  const altRad = Math.asin(Math.max(-1, Math.min(1, sinAlt)));

  // Azimuth measured clockwise from North (0 = N, 90 = E, 180 = S, 270 = W)
  const cosAlt = Math.max(1e-6, Math.cos(altRad));
  const sinAz = (-Math.sin(hourAngleRad) * Math.cos(declRad)) / cosAlt;
  const cosAz =
    (Math.sin(declRad) - Math.sin(latRad) * Math.sin(altRad)) /
    (Math.max(1e-6, Math.cos(latRad)) * cosAlt);
  const azDeg = (((Math.atan2(sinAz, cosAz) * RAD_TO_DEG) % 360) + 360) % 360;

  return {
    altitudeDeg: altRad * RAD_TO_DEG,
    azimuthDeg: azDeg,
    declinationDeg: declRad * RAD_TO_DEG,
  };
}

/**
 * Convert a dial angle (-90 deg = East/left, 0 deg = Zenith/top, +90 deg = West/right)
 * into SVG coordinates on the semicircular celestial track.
 */
export function dialAngleToPoint(
  angleDeg,
  radius = DIAL_TRACK_RADIUS,
  cx = DIAL_CENTER_X,
  cy = DIAL_CENTER_Y,
) {
  const rad = angleDeg * DEG_TO_RAD;
  return {
    x: cx + Math.sin(rad) * radius,
    y: cy - Math.cos(rad) * radius,
  };
}

/**
 * Map a local Pacific decimal hour [5..21] onto the Majora-style semicircular arch [-82..+82 deg].
 */
export function hourToDialAngle(decimalHour) {
  const span = DIAL_END_HOUR - DIAL_START_HOUR;
  const frac = (decimalHour - DIAL_START_HOUR) / span;
  const clamped = Math.max(0, Math.min(1, frac));
  return -DIAL_HALF_ARC_DEG + clamped * (DIAL_HALF_ARC_DEG * 2);
}

/**
 * Classify sky lighting phase from real solar elevation and Pacific time of day.
 */
export function classifySolarPhase(altitudeDeg, decimalHour) {
  if (altitudeDeg <= -6) return { phase: "night", phaseLabel: "Night" };
  if (altitudeDeg <= 0) {
    return decimalHour < 12
      ? { phase: "dawn", phaseLabel: "Dawn" }
      : { phase: "dusk", phaseLabel: "Dusk" };
  }
  if (altitudeDeg <= 14) {
    return decimalHour < 12
      ? { phase: "dawn", phaseLabel: "Sunrise" }
      : { phase: "golden", phaseLabel: "Golden hr" };
  }
  if (decimalHour < 11.25) return { phase: "morning", phaseLabel: "Morning" };
  if (decimalHour < 15.25) return { phase: "midday", phaseLabel: "Midday" };
  return { phase: "afternoon", phaseLabel: "Afternoon" };
}

/**
 * Compute complete visual state for the Majora's Mask-inspired Sun Dial overlay.
 */
export function computeSunDialState(
  epochSeconds,
  { lat = DEFAULT_SOLAR_LAT, lon = DEFAULT_SOLAR_LON, dayNumber = null } = {},
) {
  if (!Number.isFinite(epochSeconds)) return null;
  const parts = getPacificTimeParts(epochSeconds);
  const solar = computeSolarElevation(epochSeconds, lat, lon);
  const { phase, phaseLabel } = classifySolarPhase(solar.altitudeDeg, parts.decimalHour);

  const dialAngleDeg = hourToDialAngle(parts.decimalHour);
  const sunPt = dialAngleToPoint(dialAngleDeg, DIAL_TRACK_RADIUS);
  const sunVisible = solar.altitudeDeg > -2.5;

  // Crescent moon glides subtly opposite the sun across twilight & night hours
  const nightHours = parts.decimalHour >= 21 ? parts.decimalHour - 21 : parts.decimalHour + 3;
  const moonFrac = Math.max(0, Math.min(1, nightHours / 8));
  const moonAngleDeg = -DIAL_HALF_ARC_DEG + moonFrac * (DIAL_HALF_ARC_DEG * 2);
  const moonPt = dialAngleToPoint(moonAngleDeg, DIAL_TRACK_RADIUS - 3);
  const moonVisible = solar.altitudeDeg < 5;

  return {
    ...parts,
    altitudeDeg: solar.altitudeDeg,
    azimuthDeg: solar.azimuthDeg,
    phase,
    phaseLabel,
    dialAngleDeg,
    sunX: Number(sunPt.x.toFixed(2)),
    sunY: Number(sunPt.y.toFixed(2)),
    sunVisible,
    moonX: Number(moonPt.x.toFixed(2)),
    moonY: Number(moonPt.y.toFixed(2)),
    moonVisible,
    dayBadge: Number.isFinite(dayNumber) ? `DAY ${dayNumber}` : "S100",
  };
}
