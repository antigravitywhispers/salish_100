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
import { computeLegProgress } from "./timeline-engine.js";

export const PHOTO_BUCKET_GAP_SECONDS = 900; // 15-minute underway clustering window
export const PHOTO_BUCKET_MERGE_METERS = 900; // Also merge same-day underway photos within 900 m (~0.5 nm)
export const FINISH_GRACE_SECONDS = 600; // Treat final-day finish celebration shots <=10m after finish as underway/finish
export const PHOTO_TRIGGER_RADIUS_METERS = 450; // Trigger underway photo when photographer is within 450 m of spot (or past it)
export const PHOTO_TRIGGER_TIME_WINDOW_SECONDS = 60; // Require playback time to be within ±1 minute of the photo timestamp
export const CAMP_PHOTO_CATEGORIES = Object.freeze(["participants", "gear", "camp", "other"]);

/**
 * Extract a normalized lowercase first name from a rider or Google Photos contributor name
 * (e.g., "Thomas M", "Thomas_M", "Thomas Manning" -> "thomas").
 */
export function extractFirstName(name) {
  if (typeof name !== "string") return null;
  const cleaned = name.trim();
  if (!cleaned) return null;
  const token = cleaned.split(/[\s_-]+/)[0];
  return token ? token.toLowerCase() : null;
}

/**
 * Resolve which sailor first name is responsible for triggering `photo`:
 * - Unattributed photos (`!photo.owner`) -> `null` (any sailor).
 * - If `photo.owner` matches a loaded rider (`knownRiderFirstNames`), strictly return `owner`
 *   so ONLY that sailor triggers their own photos (e.g., Thomas, Stewart, Troy).
 * - If `photo.owner` belongs to a rider whose GPX track has not been added to the app yet,
 *   return `null` so the photo is not permanently hidden.
 */
export function resolveEffectivePhotoOwner(photo, knownRiderFirstNames = null) {
  const owner = extractFirstName(photo?.owner);
  if (!owner) return null;
  if (!knownRiderFirstNames || knownRiderFirstNames.size === 0) return owner;
  if (knownRiderFirstNames.has(owner)) return owner;
  return null;
}

/**
 * Determine whether `photo` is eligible to be triggered by a sailor with `riderFirstName`.
 */
export function isPhotoEligibleForRider(photo, riderFirstName, knownRiderFirstNames = null) {
  const effectiveOwner = resolveEffectivePhotoOwner(photo, knownRiderFirstNames);
  if (!effectiveOwner) return true;
  return Boolean(riderFirstName && effectiveOwner === riderFirstName);
}

/**
 * Determine whether playback time `[prevEpoch, nextEpoch]` (or instantaneous `nextEpoch`)
 * overlaps within `±windowSeconds` (default ±60 s / 1 minute) of `photoEpoch`.
 * Checking interval overlap guarantees high playback speeds (300x-5000x) never skip a 2-minute window.
 */
export function isWithinPhotoTimeWindow(
  photoEpoch,
  prevEpoch,
  nextEpoch,
  windowSeconds = PHOTO_TRIGGER_TIME_WINDOW_SECONDS,
) {
  if (!Number.isFinite(photoEpoch) || !Number.isFinite(windowSeconds) || windowSeconds < 0) {
    return false;
  }
  const targetLo = photoEpoch - windowSeconds;
  const targetHi = photoEpoch + windowSeconds;
  if (Number.isFinite(prevEpoch) && Number.isFinite(nextEpoch)) {
    const stepLo = Math.min(prevEpoch, nextEpoch);
    const stepHi = Math.max(prevEpoch, nextEpoch);
    return stepHi >= targetLo && stepLo <= targetHi;
  }
  if (Number.isFinite(nextEpoch)) {
    return Math.abs(nextEpoch - photoEpoch) <= windowSeconds;
  }
  return false;
}

function distancePointToSegmentMeters(lat, lon, latA, lonA, latB, lonB) {
  if (!Number.isFinite(latA) || !Number.isFinite(lonA)) {
    return distanceMeters(lat, lon, latB, lonB);
  }
  const dB = distanceMeters(lat, lon, latB, lonB);
  const dA = distanceMeters(lat, lon, latA, lonA);
  if (latA === latB && lonA === lonB) return dB;
  const cosLat = Math.cos(((lat + latA + latB) / 3) * (Math.PI / 180));
  const mPerDegLat = 111_320;
  const mPerDegLon = 111_320 * cosLat;
  const ax = (lonA - lon) * mPerDegLon;
  const ay = (latA - lat) * mPerDegLat;
  const bx = (lonB - lon) * mPerDegLon;
  const by = (latB - lat) * mPerDegLat;
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-6) return Math.min(dA, dB);
  const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lenSq));
  const px = ax + t * dx;
  const py = ay + t * dy;
  return Math.min(dA, dB, Math.hypot(px, py));
}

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
  {
    bucketGapSeconds = PHOTO_BUCKET_GAP_SECONDS,
    bucketMergeMeters = PHOTO_BUCKET_MERGE_METERS,
    photoBasePath = "./photos/",
  } = {},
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
        cat: CAMP_PHOTO_CATEGORIES.includes(p.cat) ? p.cat : null,
        owner: extractFirstName(p.owner),
        ownerName: typeof p.owner === "string" && p.owner.trim() ? p.owner.trim() : null,
        lat: Number(p.lat),
        lon: Number(p.lon),
        width: Number(p.width) || 1080,
        height: Number(p.height) || 810,
      };
    })
    .sort((a, b) => a.epoch - b.epoch || a.id.localeCompare(b.id));

  // 1. Group underway (on-water) photos into time + spatial clusters per day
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
      let target = null;
      // 1. Prefer merging into any same-day cluster already within spatial merge radius
      if (bucketMergeMeters > 0) {
        let bestDist = bucketMergeMeters;
        for (const existing of buckets) {
          const d = distanceMeters(existing.lat, existing.lon, photo.lat, photo.lon);
          if (d <= bestDist) {
            bestDist = d;
            target = existing;
          }
        }
      }
      // 2. Otherwise merge into the previous cluster if close in time AND not kilometers away
      //    (never time-merge two different known photographers > bucketMergeMeters apart)
      if (!target) {
        const prev = buckets[buckets.length - 1];
        if (prev && photo.triggerEpoch - prev.endEpoch <= bucketGapSeconds) {
          const prevOwners = new Set(prev.photos.map((x) => x.owner).filter(Boolean));
          const sameOwnerOrUnowned =
            !photo.owner ||
            prevOwners.size === 0 ||
            (prevOwners.size === 1 && prevOwners.has(photo.owner));
          if (sameOwnerOrUnowned) {
            const dPrev = distanceMeters(prev.lat, prev.lon, photo.lat, photo.lon);
            if (dPrev <= Math.max(2500, bucketMergeMeters)) {
              target = prev;
            }
          }
        }
      }
      if (!target) {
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
        target.photos.push(photo);
        target.startEpoch = Math.min(target.startEpoch, photo.triggerEpoch);
        target.endEpoch = Math.max(target.endEpoch, photo.triggerEpoch);
        target.triggerEpoch = Math.round((target.startEpoch + target.endEpoch) / 2);
        target.lat = target.photos.reduce((s, x) => s + x.lat, 0) / target.photos.length;
        target.lon = target.photos.reduce((s, x) => s + x.lon, 0) / target.photos.length;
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

function shuffleInPlace(arr, rng = Math.random) {
  const rand = typeof rng === "function" ? rng : Math.random;
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.min(i, Math.max(0, Math.floor(rand() * (i + 1))));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

/**
 * Determine how many camp Polaroids comfortably fit around the Day Title Card for the
 * current map viewport without crowding or clipping. Uses 8 on standard desktop (4 left 2x2 +
 * 4 right 2x2) and tall mobile (4 top + 4 bottom) so all 4 camp categories split evenly (2 each).
 */
export function computeCampPolaroidCapacity({
  mapWidth = 980,
  mapHeight = 620,
  isMobile = mapWidth <= 760,
} = {}) {
  const H = Number(mapHeight) || 620;
  if (isMobile) {
    return H >= 520 ? 8 : 6;
  }
  if (H <= 460) {
    return 6;
  }
  return 8;
}

/**
 * Select up to `maxCount` camp/launch photos for the Day Title Card Polaroid view,
 * randomly drawing an even mix across `participants`, `gear`, `camp`, and `other` via
 * shuffled round-robin dealing whenever there are more photos than space allows.
 * The returned subset is sorted chronologically so Polaroids pop up in natural time order.
 */
export function selectBalancedCampPhotos(campPhotos, maxCount = 8, rng = Math.random) {
  if (!Array.isArray(campPhotos) || campPhotos.length === 0) return [];
  const cap = Math.max(1, Math.floor(Number(maxCount) || 8));
  if (campPhotos.length <= cap) {
    return [...campPhotos].sort((a, b) => a.epoch - b.epoch || String(a.id).localeCompare(String(b.id)));
  }

  const byCat = new Map();
  for (const cat of CAMP_PHOTO_CATEGORIES) byCat.set(cat, []);
  for (const photo of campPhotos) {
    const key = CAMP_PHOTO_CATEGORIES.includes(photo?.cat) ? photo.cat : "other";
    byCat.get(key).push(photo);
  }

  const activeCats = [];
  for (const [cat, list] of byCat.entries()) {
    if (list.length > 0) {
      shuffleInPlace(list, rng);
      activeCats.push(cat);
    }
  }
  shuffleInPlace(activeCats, rng);

  const selected = [];
  const deferredBursts = [];
  const MIN_BURST_SEP_S = 20;

  // Pass 1: Burst-free balanced round-robin across categories so 2–10s burst siblings
  // never repeat side-by-side on the Day Title Card when distinct moments exist elsewhere.
  while (selected.length < cap && activeCats.length > 0) {
    for (let i = activeCats.length - 1; i >= 0 && selected.length < cap; i -= 1) {
      const cat = activeCats[i];
      const bucket = byCat.get(cat);
      if (bucket.length === 0) {
        activeCats.splice(i, 1);
        continue;
      }
      let pickIdx = -1;
      for (let j = bucket.length - 1; j >= 0; j -= 1) {
        const cand = bucket[j];
        const tooClose = selected.some((s) => Math.abs(s.epoch - cand.epoch) < MIN_BURST_SEP_S);
        if (!tooClose) {
          pickIdx = j;
          break;
        }
      }
      if (pickIdx >= 0) {
        selected.push(bucket.splice(pickIdx, 1)[0]);
        if (bucket.length === 0) activeCats.splice(i, 1);
      } else {
        // Only burst siblings remain in this category; defer them unless needed to fill cap
        deferredBursts.push(...bucket.splice(0, bucket.length));
        activeCats.splice(i, 1);
      }
    }
  }

  // Pass 2: If fewer than `cap` distinct moments existed overall, top up with farthest-separated bursts
  while (selected.length < cap && deferredBursts.length > 0) {
    let bestIdx = 0;
    let bestSep = -1;
    for (let j = 0; j < deferredBursts.length; j += 1) {
      const cand = deferredBursts[j];
      const minSep = selected.reduce(
        (acc, s) => Math.min(acc, Math.abs(s.epoch - cand.epoch)),
        Number.POSITIVE_INFINITY,
      );
      if (minSep > bestSep) {
        bestSep = minSep;
        bestIdx = j;
      }
    }
    selected.push(deferredBursts.splice(bestIdx, 1)[0]);
  }

  selected.sort((a, b) => a.epoch - b.epoch || String(a.id).localeCompare(String(b.id)));
  return selected;
}

/**
 * Partition selected camp/launch photos chronologically into two ordered groups:
 * `earlier` (left panel on desktop / top row on mobile) and `later` (right panel on desktop /
 * bottom row on mobile), so timestamps always progress from early (left) to late (right).
 */
export function partitionCampPhotos(photos) {
  if (!Array.isArray(photos) || photos.length === 0) {
    return { earlier: [], later: [] };
  }
  const sorted = [...photos].sort(
    (a, b) => a.epoch - b.epoch || String(a.id).localeCompare(String(b.id)),
  );
  const splitIndex = Math.ceil(sorted.length / 2);
  return {
    earlier: sorted.slice(0, splitIndex),
    later: sorted.slice(splitIndex),
  };
}

/**
 * Randomly pick a single representative photo from an underway cluster, optionally excluding
 * photo IDs that have already been displayed, restricting to `eligiblePhotoIds` (e.g., those
 * matching the active ±1 min window + spatial gate), and filtering to photos owned by `riderFirstName`.
 */
export function pickRandomPhotoFromBucket(
  bucket,
  rng = Math.random,
  {
    excludePhotoIds = null,
    eligiblePhotoIds = null,
    riderFirstName = null,
    knownRiderFirstNames = null,
  } = {},
) {
  if (!bucket || !Array.isArray(bucket.photos) || bucket.photos.length === 0) return null;
  const unshown = excludePhotoIds
    ? bucket.photos.filter((p) => !excludePhotoIds.has(p.id))
    : bucket.photos;
  if (unshown.length === 0) return null;

  let available = eligiblePhotoIds
    ? unshown.filter((p) => eligiblePhotoIds.has(p.id))
    : unshown;
  if (available.length === 0) return null;

  const normRider = extractFirstName(riderFirstName);
  if (normRider || (knownRiderFirstNames && knownRiderFirstNames.size > 0)) {
    available = available.filter((p) => isPhotoEligibleForRider(p, normRider, knownRiderFirstNames));
    if (available.length === 0) return null;
    if (normRider) {
      const ownedByRider = available.filter(
        (p) => resolveEffectivePhotoOwner(p, knownRiderFirstNames) === normRider,
      );
      if (ownedByRider.length > 0) available = ownedByRider;
    }
  }

  const pickIdx = Math.min(
    available.length - 1,
    Math.max(0, Math.floor((typeof rng === "function" ? rng() : Math.random()) * available.length)),
  );
  const photo = available[pickIdx];
  return {
    photo,
    bucketIndex: bucket.photos.indexOf(photo),
    bucketSize: bucket.photos.length,
    remainingUnshown: unshown.length - 1,
  };
}

/**
 * Mark the triggering sailor and any nearby sailors within `triggerRadiusMeters` of `bucket`
 * as having witnessed this cluster trigger so side-by-side sailors do not double-fire unattributed
 * photos, while preserving unshown photos owned by a different sailor who has not yet triggered theirs.
 */
export function markBucketWitnessedByNearbyRiders(
  bucket,
  activeRiders = [],
  triggeredRiderBuckets = null,
  triggerRadiusMeters = PHOTO_TRIGGER_RADIUS_METERS,
  {
    matchedRiderId = null,
    matchedRiderFirstName = null,
    shownPhotoIds = null,
    knownRiderFirstNames = null,
  } = {},
) {
  if (!bucket || !triggeredRiderBuckets) return;
  if (matchedRiderId) {
    triggeredRiderBuckets.add(`${bucket.id}:${matchedRiderId}`);
  }
  if (!Array.isArray(activeRiders)) return;
  const normMatched = extractFirstName(matchedRiderFirstName);
  for (const r of activeRiders) {
    if (!r || !r.riderId || !Number.isFinite(r.lat) || !Number.isFinite(r.lon)) continue;
    let bestDist = distanceMeters(r.lat, r.lon, bucket.lat, bucket.lon);
    if (bestDist > triggerRadiusMeters && Array.isArray(bucket.photos)) {
      for (const p of bucket.photos) {
        if (!Number.isFinite(p.lat) || !Number.isFinite(p.lon)) continue;
        const d = distanceMeters(r.lat, r.lon, p.lat, p.lon);
        if (d < bestDist) bestDist = d;
      }
    }
    if (r.riderId !== matchedRiderId && bestDist > triggerRadiusMeters) continue;
    const riderFirst = extractFirstName(r.name || r.riderId);
    if (
      normMatched &&
      riderFirst &&
      riderFirst !== normMatched &&
      bucket.photos?.some(
        (p) =>
          resolveEffectivePhotoOwner(p, knownRiderFirstNames) === riderFirst &&
          (!shownPhotoIds || !shownPhotoIds.has(p.id)),
      )
    ) {
      // Do not swallow another nearby sailor's own attributed photos when a teammate triggers theirs
      continue;
    }
    triggeredRiderBuckets.add(`${bucket.id}:${r.riderId}`);
  }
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
 * Find the triggered underway photo bucket AND the matched photographer:
 * Every triggered photo must satisfy ALL of:
 *   1. Photographer match (first-name owner match when present; unshown photo);
 *   2. Spatial gate: the photographer has gotten within `triggerRadiusMeters` (450 m) of the
 *      photo spot (currently, during this frame step, or earlier in the leg via `reachedRiderPhotos`)
 *      OR has already passed it (finished the leg or passed its route progress along `legBounds`);
 *   3. Temporal gate: playback time is within `±timeWindowSeconds` (default ±60 s / 1 minute) of
 *      that photo's capture/trigger timestamp (`photo.triggerEpoch`).
 *
 * Pass 1 triggers untouched clusters; Pass 2 allows a second/trailing photographer with unshown
 * photos in an already-visited cluster to trigger once no photo toast is currently active.
 */
export function findTriggeredPhotoMatch(
  buckets,
  {
    activeRiders = null,
    activePositions = [],
    knownRiderNames = null,
    prevEpoch = null,
    nextEpoch = null,
    shownBucketIds = null,
    shownPhotoIds = null,
    triggeredRiderBuckets = null,
    reachedRiderPhotos = null,
    legBounds = null,
    toastActive = false,
    triggerRadiusMeters = PHOTO_TRIGGER_RADIUS_METERS,
    timeWindowSeconds = PHOTO_TRIGGER_TIME_WINDOW_SECONDS,
  } = {},
) {
  if (!Array.isArray(buckets) || buckets.length === 0) return null;

  const riders = Array.isArray(activeRiders) && activeRiders.length > 0
    ? activeRiders
        .filter((r) => r && Number.isFinite(r.lat) && Number.isFinite(r.lon))
        .map((r) => ({ ...r, firstName: extractFirstName(r.name || r.riderId) }))
    : (activePositions || [])
        .filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]))
        .map((p, idx) => ({ riderId: `pos-${idx}`, lat: p[0], lon: p[1], firstName: null }));

  if (riders.length === 0 || triggerRadiusMeters <= 0) return null;

  const knownRiderFirstNames = new Set();
  if (Array.isArray(knownRiderNames)) {
    for (const nm of knownRiderNames) {
      const f = extractFirstName(nm);
      if (f) knownRiderFirstNames.add(f);
    }
  }
  for (const r of riders) {
    if (r.firstName) knownRiderFirstNames.add(r.firstName);
  }

  const getPhotoCoords = (bucket, photo) => ({
    lat: Number.isFinite(photo.lat) ? photo.lat : bucket.lat,
    lon: Number.isFinite(photo.lon) ? photo.lon : bucket.lon,
  });

  // Record spatial arrival whenever a photographer reaches within `triggerRadiusMeters` of one
  // of their photos (even before the ±1 minute time window opens), so passing early still counts
  // as "has gotten within the right spot or past it" when the photo timestamp arrives.
  if (reachedRiderPhotos) {
    for (const bucket of buckets) {
      if (!Array.isArray(bucket.photos)) continue;
      for (const p of bucket.photos) {
        const { lat: pLat, lon: pLon } = getPhotoCoords(bucket, p);
        if (!Number.isFinite(pLat) || !Number.isFinite(pLon)) continue;
        for (const r of riders) {
          if (!r.riderId) continue;
          if (!isPhotoEligibleForRider(p, r.firstName, knownRiderFirstNames)) continue;
          const stepDist = distancePointToSegmentMeters(
            pLat,
            pLon,
            r.prevLat,
            r.prevLon,
            r.lat,
            r.lon,
          );
          if (stepDist <= triggerRadiusMeters) {
            reachedRiderPhotos.add(`${r.riderId}:${p.id}`);
          }
        }
      }
    }
  }

  const hasReachedOrPassedSpot = (bucket, photo, r) => {
    const { lat: pLat, lon: pLon } = getPhotoCoords(bucket, photo);
    if (!Number.isFinite(pLat) || !Number.isFinite(pLon)) {
      return { ok: false, dist: Number.POSITIVE_INFINITY };
    }
    const curDist = distanceMeters(r.lat, r.lon, pLat, pLon);
    const stepDist = distancePointToSegmentMeters(
      pLat,
      pLon,
      r.prevLat,
      r.prevLon,
      r.lat,
      r.lon,
    );
    const bestDist = Math.min(curDist, stepDist);
    if (stepDist <= triggerRadiusMeters) {
      return { ok: true, dist: bestDist };
    }
    if (reachedRiderPhotos && r.riderId && reachedRiderPhotos.has(`${r.riderId}:${photo.id}`)) {
      return { ok: true, dist: bestDist };
    }
    if (r.finished) {
      return { ok: true, dist: bestDist };
    }
    if (r.started !== false) {
      const rProg = Number.isFinite(r.legProgress)
        ? r.legProgress
        : legBounds?.fromStop && legBounds?.toStop
          ? computeLegProgress(r.lat, r.lon, legBounds.fromStop, legBounds.toStop)
          : null;
      const pProg = Number.isFinite(photo.legProgress)
        ? photo.legProgress
        : legBounds?.fromStop && legBounds?.toStop
          ? computeLegProgress(pLat, pLon, legBounds.fromStop, legBounds.toStop)
          : null;
      if (Number.isFinite(rProg) && Number.isFinite(pProg) && rProg >= pProg) {
        return { ok: true, dist: bestDist };
      }
    }
    return { ok: false, dist: bestDist };
  };

  const getReadyPhotosForRider = (bucket, r) => {
    if (!Array.isArray(bucket.photos) || bucket.photos.length === 0) return null;
    const rPrevEpoch = Number.isFinite(r.prevEpoch) ? r.prevEpoch : prevEpoch;
    const rNextEpoch = Number.isFinite(r.epoch) ? r.epoch : nextEpoch;
    const ready = [];
    let bestDist = Number.POSITIVE_INFINITY;
    for (const p of bucket.photos) {
      if (shownPhotoIds && shownPhotoIds.has(p.id)) continue;
      if (!isPhotoEligibleForRider(p, r.firstName, knownRiderFirstNames)) continue;
      if (!isWithinPhotoTimeWindow(p.triggerEpoch, rPrevEpoch, rNextEpoch, timeWindowSeconds)) {
        continue;
      }
      const spatial = hasReachedOrPassedSpot(bucket, p, r);
      if (!spatial.ok) continue;
      ready.push(p);
      if (spatial.dist < bestDist) bestDist = spatial.dist;
    }
    if (ready.length === 0) return null;
    if (r.firstName) {
      const owned = ready.filter(
        (p) => resolveEffectivePhotoOwner(p, knownRiderFirstNames) === r.firstName,
      );
      if (owned.length > 0) {
        return {
          eligiblePhotoIds: new Set(owned.map((p) => p.id)),
          bestDist,
        };
      }
    }
    return {
      eligiblePhotoIds: new Set(ready.map((p) => p.id)),
      bestDist,
    };
  };

  // Pass 1: Untouched cluster where an eligible photographer is at/past the spot AND within ±1 min
  let bestFresh = null;
  let bestFreshDist = Number.POSITIVE_INFINITY;
  for (const bucket of buckets) {
    if (shownBucketIds?.has(bucket.id)) continue;
    if (!Number.isFinite(bucket.lat) || !Number.isFinite(bucket.lon)) continue;
    for (const r of riders) {
      const ready = getReadyPhotosForRider(bucket, r);
      if (ready && ready.bestDist < bestFreshDist) {
        bestFreshDist = ready.bestDist;
        bestFresh = {
          bucket,
          rider: r,
          riderFirstName: r.firstName,
          knownRiderFirstNames,
          eligiblePhotoIds: ready.eligiblePhotoIds,
        };
      }
    }
  }
  if (bestFresh) return bestFresh;

  // Pass 2: Second/trailing photographer reaches/passes an already-visited cluster within ±1 min
  // of their own unshown photo while no photo toast is currently active
  if (!toastActive && shownPhotoIds) {
    let bestTrailing = null;
    let bestTrailingDist = Number.POSITIVE_INFINITY;
    for (const bucket of buckets) {
      if (!shownBucketIds?.has(bucket.id)) continue;
      if (!Number.isFinite(bucket.lat) || !Number.isFinite(bucket.lon)) continue;
      for (const r of riders) {
        if (triggeredRiderBuckets?.has(`${bucket.id}:${r.riderId}`)) continue;
        const ready = getReadyPhotosForRider(bucket, r);
        if (ready && ready.bestDist < bestTrailingDist) {
          bestTrailingDist = ready.bestDist;
          bestTrailing = {
            bucket,
            rider: r,
            riderFirstName: r.firstName,
            knownRiderFirstNames,
            eligiblePhotoIds: ready.eligiblePhotoIds,
          };
        }
      }
    }
    if (bestTrailing) return bestTrailing;
  }

  return null;
}

/**
 * Convenience wrapper returning just the triggered photo bucket (or null).
 */
export function findTriggeredPhotoBucket(buckets, options = {}) {
  return findTriggeredPhotoMatch(buckets, options)?.bucket ?? null;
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

function rectOverlapArea(a, b) {
  const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  if (ox <= 0) return 0;
  const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return oy > 0 ? ox * oy : 0;
}

function rectPointDistance(r, x, y) {
  const dx = x < r.left ? r.left - x : x > r.right ? x - r.right : 0;
  const dy = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
  return Math.hypot(dx, dy);
}

/**
 * Dynamically pick the position and size of the floating underway photo card inside `#map`
 * so it avoids blocking active sailors (and their name labels) as well as gauges/HUD controls.
 *
 * Pure and deterministic: accepts map dimensions, active/lead sailor screen coordinates,
 * obstacle rects (in map-local CSS pixels), photo aspect ratio, and optional `currentRect`
 * for zero-jitter hysteresis while a photo is already displayed.
 */
export function computePhotoToastLayout({
  mapWidth,
  mapHeight,
  sailorPoints = [],
  obstacles = [],
  aspectRatio = 4 / 3,
  isMobile = mapWidth <= 760,
  currentRect = null,
} = {}) {
  const W = Math.max(180, Number(mapWidth) || 0);
  const H = Math.max(180, Number(mapHeight) || 0);
  const ratio = Math.max(0.55, Math.min(2.0, Number(aspectRatio) || 4 / 3));
  const edgePad = isMobile ? 8 : 10;
  const bottomMargin = 20;
  const chromeH = isMobile ? 38 : 42;
  const hPad = isMobile ? 12 : 14;

  const paddedObstacles = [];
  let topRightY = isMobile ? 52 : 54;
  let topLeftY = isMobile ? 82 : 52;
  let leftStackTop = H - bottomMargin;
  let leftStackRight = edgePad;
  let rightStackTop = H - bottomMargin;
  let rightStackLeft = W - edgePad;

  for (const raw of obstacles || []) {
    if (!raw) continue;
    const left = Number(raw.left);
    const top = Number(raw.top);
    const right = Number(raw.right);
    const bottom = Number(raw.bottom);
    if (!Number.isFinite(left) || !Number.isFinite(top) || right - left <= 2 || bottom - top <= 2) {
      continue;
    }
    paddedObstacles.push({
      left: left - 5,
      top: top - 5,
      right: right + 5,
      bottom: bottom + 5,
      sel: raw.sel || "",
    });
    const sel = raw.sel || "";
    if (sel === "#voyage-hud" || sel === "#hr-panel") {
      topRightY = Math.max(topRightY, Math.ceil(bottom) + 6);
    }
    if (sel === ".leaflet-control-zoom" || sel === "#leg-banner") {
      topLeftY = Math.max(topLeftY, Math.ceil(bottom) + 6);
    }
    if (sel === "#wind-gauge" || sel === "#tide-gauge" || sel === "#sun-dial") {
      leftStackTop = Math.min(leftStackTop, Math.floor(top));
      leftStackRight = Math.max(leftStackRight, Math.ceil(right));
    }
    if (sel === "#closeup-dock") {
      rightStackTop = Math.min(rightStackTop, Math.floor(top));
      rightStackLeft = Math.min(rightStackLeft, Math.floor(left));
    }
  }

  const liveSailors = [];
  const leadSailors = [];
  for (const pt of sailorPoints || []) {
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
    if (pt.isLead) leadSailors.push(pt);
    else liveSailors.push(pt);
  }

  const makeLiveHalo = (pt, tight = false) => ({
    left: pt.x - (tight ? 34 : 46),
    right: pt.x + (tight ? 34 : 46),
    top: pt.y - (tight ? 44 : 54),
    bottom: pt.y + (tight ? 24 : 34),
  });
  const makeLeadHalo = (pt) => ({
    left: pt.x - 30,
    right: pt.x + 30,
    top: pt.y - 36,
    bottom: pt.y + 24,
  });

  const liveHalos = liveSailors.map((pt) => makeLiveHalo(pt, false));
  const tightLiveHalos = liveSailors.map((pt) => makeLiveHalo(pt, true));
  const leadHalos = leadSailors.map((pt) => makeLeadHalo(pt));

  // Hysteresis: keep current toast placement rock-steady while it stays inside map, clear of UI,
  // and clear of every live sailor's tight viewing halo.
  if (
    currentRect &&
    Number.isFinite(currentRect.left) &&
    Number.isFinite(currentRect.top) &&
    Number.isFinite(currentRect.width) &&
    Number.isFinite(currentRect.height) &&
    currentRect.left >= edgePad - 2 &&
    currentRect.right <= W - edgePad + 2 &&
    currentRect.top >= edgePad - 2 &&
    currentRect.bottom <= H - bottomMargin + 4
  ) {
    const curObs = paddedObstacles.reduce((sum, ob) => sum + rectOverlapArea(currentRect, ob), 0);
    const curLive = tightLiveHalos.reduce((sum, h) => sum + rectOverlapArea(currentRect, h), 0);
    if (curObs === 0 && curLive === 0) {
      return { ...currentRect, kept: true };
    }
  }

  const sizePresets = isMobile
    ? [
        { width: Math.min(212, W - 2 * edgePad), maxImgHeight: 134 },
        { width: Math.min(186, W - 2 * edgePad), maxImgHeight: 118 },
        { width: Math.min(162, W - 2 * edgePad), maxImgHeight: 104 },
        { width: Math.min(142, W - 2 * edgePad), maxImgHeight: 90 },
        { width: Math.min(124, W - 2 * edgePad), maxImgHeight: 78 },
      ]
    : H <= 480
      ? [
          { width: Math.min(320, Math.max(220, W - 420)), maxImgHeight: 196 },
          { width: 260, maxImgHeight: 162 },
          { width: 214, maxImgHeight: 134 },
        ]
      : [
          { width: Math.min(390, Math.max(260, W - 440)), maxImgHeight: 276 },
          { width: 326, maxImgHeight: 228 },
          { width: 268, maxImgHeight: 186 },
          { width: 220, maxImgHeight: 152 },
        ];

  const candidates = [];
  const pushCandidate = (slot, priority, rawLeft, rawTop, width, maxImgHeight, cardH) => {
    const clampedW = Math.max(110, Math.min(Math.round(width), W - 2 * edgePad));
    const left = Math.round(Math.max(edgePad, Math.min(W - edgePad - clampedW, rawLeft)));
    const top = Math.round(Math.max(edgePad, Math.min(H - bottomMargin - cardH, rawTop)));
    const rect = {
      slot,
      left,
      top,
      right: left + clampedW,
      bottom: top + cardH,
      width: clampedW,
      height: cardH,
      maxImgHeight: Math.round(maxImgHeight),
      kept: false,
    };

    const obsOverlap = paddedObstacles.reduce((sum, ob) => sum + rectOverlapArea(rect, ob), 0);
    const liveOverlap = liveHalos.reduce((sum, h) => sum + rectOverlapArea(rect, h), 0);
    const leadOverlap = leadHalos.reduce((sum, h) => sum + rectOverlapArea(rect, h), 0);
    let minSailorDist = Number.POSITIVE_INFINITY;
    for (const pt of liveSailors) {
      const d = rectPointDistance(rect, pt.x, pt.y);
      if (d < minSailorDist) minSailorDist = d;
    }
    if (!Number.isFinite(minSailorDist)) minSailorDist = 9999;

    const areaScore = Math.sqrt(clampedW * maxImgHeight) * priority;
    candidates.push({
      rect,
      obsOverlap,
      liveOverlap,
      leadOverlap,
      minSailorDist,
      areaScore,
    });
  };

  for (const preset of sizePresets) {
    const w = Math.max(110, Math.round(preset.width));
    const imgH = Math.min(preset.maxImgHeight, Math.round((w - hPad) / ratio));
    const cardH = Math.max(84, imgH + chromeH);

    if (isMobile) {
      const midCenterCorridorX =
        rightStackLeft - leftStackRight >= w + 12
          ? Math.round((leftStackRight + rightStackLeft - w) / 2)
          : Math.round((W - w) / 2);

      // 1. Top-right tucked under Sailors HUD (primary mobile spot when clear of sailors)
      pushCandidate("top-right", 1.08, W - edgePad - w, topRightY, w, preset.maxImgHeight, cardH);
      // 2. Top-left tucked under +/- zoom buttons
      pushCandidate("top-left", 1.05, edgePad, topLeftY, w, preset.maxImgHeight, cardH);
      // 3. Top-center below HUD
      pushCandidate("top-center", 1.02, (W - w) / 2, topRightY, w, preset.maxImgHeight, cardH);
      // 4. Mid-right nestled cleanly above the vertical camera views
      pushCandidate(
        "mid-right",
        1.01,
        W - edgePad - w,
        Math.max(topRightY, rightStackTop - cardH - 8),
        w,
        preset.maxImgHeight,
        cardH,
      );
      // 5. Mid-left nestled cleanly above the Wind gauge
      pushCandidate(
        "mid-left",
        0.99,
        edgePad,
        Math.max(topLeftY, leftStackTop - cardH - 8),
        w,
        preset.maxImgHeight,
        cardH,
      );
      // 6. Upper-mid right & left (when sailors are right near the top edge)
      pushCandidate("upper-mid-right", 0.97, W - edgePad - w, H * 0.34, w, preset.maxImgHeight, cardH);
      pushCandidate("upper-mid-left", 0.95, edgePad, H * 0.34, w, preset.maxImgHeight, cardH);
      // 7. Bottom-center corridor between gauges and vertical camera views
      pushCandidate(
        "bottom-center",
        0.94,
        midCenterCorridorX,
        H - bottomMargin - cardH,
        w,
        preset.maxImgHeight,
        cardH,
      );
    } else {
      // Desktop: top-center corridor is primary; smoothly yields to sides/bottom if sailors enter top-center
      pushCandidate("top-center", 1.1, (W - w) / 2, 10, w, preset.maxImgHeight, cardH);
      pushCandidate("top-right", 1.03, W - 12 - w, topRightY, w, preset.maxImgHeight, cardH);
      pushCandidate(
        "top-left",
        1.0,
        Math.max(leftStackRight + 10, 56),
        topLeftY,
        w,
        preset.maxImgHeight,
        cardH,
      );
      pushCandidate(
        "mid-right",
        0.98,
        W - 12 - w,
        Math.max(topRightY, rightStackTop - cardH - 10),
        w,
        preset.maxImgHeight,
        cardH,
      );
      pushCandidate(
        "bottom-center",
        0.96,
        (Math.max(leftStackRight + 10, edgePad) + Math.min(rightStackLeft - 10, W - edgePad) - w) / 2,
        H - bottomMargin - cardH,
        w,
        preset.maxImgHeight,
        cardH,
      );
    }
  }

  candidates.sort((a, b) => {
    // 1. Never cover UI overlays/gauges
    const obsA = a.obsOverlap > 0 ? 1 : 0;
    const obsB = b.obsOverlap > 0 ? 1 : 0;
    if (obsA !== obsB) return obsA - obsB;
    if (obsA && Math.abs(a.obsOverlap - b.obsOverlap) > 10) return a.obsOverlap - b.obsOverlap;

    // 2. Strictly avoid blocking active sailors and their labels
    const liveA = a.liveOverlap > 0 ? 1 : 0;
    const liveB = b.liveOverlap > 0 ? 1 : 0;
    if (liveA !== liveB) return liveA - liveB;
    if (liveA && Math.abs(a.liveOverlap - b.liveOverlap) > 10) return a.liveOverlap - b.liveOverlap;

    // 3. Avoid spawning directly ahead of sailors' bows
    const leadA = a.leadOverlap > 0 ? 1 : 0;
    const leadB = b.leadOverlap > 0 ? 1 : 0;
    if (leadA !== leadB) return leadA - leadB;

    // 4. Among completely unobstructed options, pick the largest comfortable photo
    if (!liveA && !obsA) {
      if (Math.abs(b.areaScore - a.areaScore) > 1) return b.areaScore - a.areaScore;
    }

    // 5. Fallback tie-breaker: maximize distance away from nearest sailor
    return b.minSailorDist - a.minSailorDist;
  });

  return candidates[0]?.rect ?? {
    slot: isMobile ? "top-right" : "top-center",
    left: isMobile ? Math.max(edgePad, W - 186 - edgePad) : Math.round((W - 320) / 2),
    top: isMobile ? 52 : 10,
    right: isMobile ? W - edgePad : Math.round((W + 320) / 2),
    bottom: isMobile ? 200 : 220,
    width: isMobile ? 186 : 320,
    height: isMobile ? 148 : 210,
    maxImgHeight: isMobile ? 118 : 186,
    kept: false,
  };
}
