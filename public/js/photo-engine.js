/**
 * Pure Salish 100 trip photo bucketing, camp-to-day-card pairing, and playback trigger engine.
 *
 * - Underway (on-water) photos close in time (<= 5 min) are grouped into time buckets;
 *   when playback arrives at a bucket, a single representative photo is randomly picked
 *   and displayed for a few real-time seconds.
 * - Camp / launch photos taken between voyage days are grouped onto the corresponding
 *   Day Title Card (Day N-1 evening camp + Day N morning launch) so they pop up around
 *   the Day Title Card one by one.
 */

import { distanceMeters } from "./track-codec.js";

export const PHOTO_BUCKET_GAP_SECONDS = 300; // 5-minute underway clustering window
export const FINISH_GRACE_SECONDS = 600; // Treat final-day finish celebration shots <=10m after finish as underway/finish
export const PHOTO_TRIGGER_RADIUS_METERS = 450; // Trigger underway photo as soon as the first sailor comes within 450 m of marker

/**
 * Resolve a photo's public relative image URL from its compiled filename.
 */
export function resolvePhotoUrl(file, basePath = "./photos/") {
  const cleanBase = basePath.endsWith("/") ? basePath : `${basePath}/`;
  return `${cleanBase}${file}`;
}

/**
 * Build underway time buckets per day and camp photo sets per Day Title Card.
 */
export function buildPhotoTimeline(
  rawBundle,
  catalogDays = [],
  { bucketGapSeconds = PHOTO_BUCKET_GAP_SECONDS, photoBasePath = "./photos/" } = {},
) {
  const rawPhotos = Array.isArray(rawBundle?.photos) ? rawBundle.photos : [];
  if (rawPhotos.length === 0) {
    return {
      allPhotos: [],
      underwayBucketsByDay: new Map(),
      campPhotosByDay: new Map(),
      dayPhotosById: new Map(),
    };
  }

  const daysById = new Map(catalogDays.map((d) => [d.id, d]));
  const lastDay = catalogDays[catalogDays.length - 1] ?? null;

  const allPhotos = rawPhotos
    .map((p) => {
      const dayMeta = daysById.get(p.dayId) ?? null;
      let effectivePhase = p.phase || "water";
      let triggerEpoch = Number(p.triggerEpoch ?? p.epoch);
      // Treat final-day post-finish celebration shots taken right at Port Townsend arrival as finish/underway
      if (
        lastDay &&
        p.dayId === lastDay.id &&
        effectivePhase === "camp" &&
        Number(p.epoch) - lastDay.endEpoch <= FINISH_GRACE_SECONDS
      ) {
        effectivePhase = "water";
        triggerEpoch = lastDay.endEpoch;
      }
      return {
        id: p.id,
        file: p.file,
        url: resolvePhotoUrl(p.file, photoBasePath),
        dayId: p.dayId,
        dayNumber: Number(p.dayNumber ?? dayMeta?.dayNumber ?? 0),
        epoch: Number(p.epoch),
        triggerEpoch,
        phase: effectivePhase,
        lat: Number(p.lat),
        lon: Number(p.lon),
        width: Number(p.width) || 1080,
        height: Number(p.height) || 810,
      };
    })
    .sort((a, b) => a.epoch - b.epoch || a.id.localeCompare(b.id));

  // 1. Group underway (on-water) photos into time buckets per day
  const underwayBucketsByDay = new Map();
  const underwayByDay = new Map();
  for (const photo of allPhotos) {
    if (photo.phase !== "water") continue;
    if (!underwayByDay.has(photo.dayId)) underwayByDay.set(photo.dayId, []);
    underwayByDay.get(photo.dayId).push(photo);
  }

  for (const [dayId, photos] of underwayByDay.entries()) {
    const buckets = [];
    for (const photo of photos) {
      const prev = buckets[buckets.length - 1];
      if (!prev || photo.triggerEpoch - prev.endEpoch > bucketGapSeconds) {
        buckets.push({
          id: `b-${dayId}-${buckets.length + 1}`,
          dayId,
          dayNumber: photo.dayNumber,
          startEpoch: photo.triggerEpoch,
          endEpoch: photo.triggerEpoch,
          triggerEpoch: photo.triggerEpoch,
          lat: photo.lat,
          lon: photo.lon,
          photos: [photo],
        });
      } else {
        prev.photos.push(photo);
        prev.endEpoch = photo.triggerEpoch;
        prev.triggerEpoch = Math.round((prev.startEpoch + prev.endEpoch) / 2);
        prev.lat = prev.photos.reduce((s, x) => s + x.lat, 0) / prev.photos.length;
        prev.lon = prev.photos.reduce((s, x) => s + x.lon, 0) / prev.photos.length;
      }
    }
    underwayBucketsByDay.set(dayId, buckets);
  }

  // 2. Group overnight camp & morning launch photos onto the Day Title Card they introduce:
  //    Day 1 card -> Day 1 morning launch photos
  //    Day N (N>=2) card -> Day N-1 evening camp photos + Day N morning launch photos
  const campPhotosByDay = new Map();
  for (let i = 0; i < catalogDays.length; i += 1) {
    const curDay = catalogDays[i];
    const prevDay = i > 0 ? catalogDays[i - 1] : null;
    const cardPhotos = [];
    if (prevDay) {
      for (const p of allPhotos) {
        if (p.dayId === prevDay.id && p.phase === "camp") cardPhotos.push(p);
      }
    }
    for (const p of allPhotos) {
      if (p.dayId === curDay.id && p.phase === "launch") cardPhotos.push(p);
    }
    cardPhotos.sort((a, b) => a.epoch - b.epoch);
    campPhotosByDay.set(curDay.id, cardPhotos);
  }

  const dayPhotosById = new Map();
  for (const p of allPhotos) {
    if (!dayPhotosById.has(p.dayId)) dayPhotosById.set(p.dayId, []);
    dayPhotosById.get(p.dayId).push(p);
  }

  return {
    allPhotos,
    underwayBucketsByDay,
    campPhotosByDay,
    dayPhotosById,
  };
}

/**
 * Randomly pick a single representative photo from an underway time bucket.
 */
export function pickRandomPhotoFromBucket(bucket, rng = Math.random) {
  if (!bucket || !Array.isArray(bucket.photos) || bucket.photos.length === 0) return null;
  const idx = Math.min(
    bucket.photos.length - 1,
    Math.max(0, Math.floor((typeof rng === "function" ? rng() : Math.random()) * bucket.photos.length)),
  );
  return {
    photo: bucket.photos[idx],
    bucketIndex: idx,
    bucketSize: bucket.photos.length,
  };
}

/**
 * Detect when forward playback crosses an underway photo bucket's trigger timestamp.
 */
export function findCrossedPhotoBucket(buckets, prevEpoch, nextEpoch, shownBucketIds = null) {
  if (!Array.isArray(buckets) || buckets.length === 0) return null;
  if (!Number.isFinite(prevEpoch) || !Number.isFinite(nextEpoch) || nextEpoch <= prevEpoch) {
    return null;
  }
  for (const bucket of buckets) {
    if (shownBucketIds?.has(bucket.id)) continue;
    if (bucket.triggerEpoch > prevEpoch && bucket.triggerEpoch <= nextEpoch) {
      return bucket;
    }
  }
  return null;
}

/**
 * Trigger an unshown underway photo bucket as soon as the FIRST active sailor comes within
 * `triggerRadiusMeters` of the camera marker, with forward timestamp crossing as fallback
 * (in case the fleet sailed on a wider tack > 450 m away from the photographer).
 */
export function findTriggeredPhotoBucket(
  buckets,
  {
    activePositions = [],
    prevEpoch = null,
    nextEpoch = null,
    shownBucketIds = null,
    triggerRadiusMeters = PHOTO_TRIGGER_RADIUS_METERS,
  } = {},
) {
  if (!Array.isArray(buckets) || buckets.length === 0) return null;

  if (Array.isArray(activePositions) && activePositions.length > 0 && triggerRadiusMeters > 0) {
    let bestBucket = null;
    let bestDist = Number.POSITIVE_INFINITY;
    for (const bucket of buckets) {
      if (shownBucketIds?.has(bucket.id)) continue;
      if (!Number.isFinite(bucket.lat) || !Number.isFinite(bucket.lon)) continue;
      for (const pos of activePositions) {
        if (!Array.isArray(pos) || !Number.isFinite(pos[0]) || !Number.isFinite(pos[1])) continue;
        const d = distanceMeters(pos[0], pos[1], bucket.lat, bucket.lon);
        if (d <= triggerRadiusMeters && d < bestDist) {
          bestDist = d;
          bestBucket = bucket;
        }
      }
    }
    if (bestBucket) return bestBucket;
  }

  return findCrossedPhotoBucket(buckets, prevEpoch, nextEpoch, shownBucketIds);
}

/**
 * Return up to `limit` upcoming underway buckets ahead of currentEpoch for silent image preloading.
 */
export function findUpcomingPhotoBuckets(buckets, currentEpoch, limit = 2) {
  if (!Array.isArray(buckets) || !Number.isFinite(currentEpoch)) return [];
  const upcoming = [];
  for (const bucket of buckets) {
    if (bucket.triggerEpoch >= currentEpoch) {
      upcoming.push(bucket);
      if (upcoming.length >= limit) break;
    }
  }
  return upcoming;
}
