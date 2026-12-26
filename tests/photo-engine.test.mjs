import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decodeDeltaTrack, distanceMeters } from "../public/js/track-codec.js";
import { computeLegProgress, findTrackState } from "../public/js/timeline-engine.js";
import {
  CAMP_PHOTO_CATEGORIES,
  FINISH_GRACE_SECONDS,
  PHOTO_BUCKET_GAP_SECONDS,
  PHOTO_BUCKET_MERGE_METERS,
  PHOTO_TRIGGER_RADIUS_METERS,
  PHOTO_TRIGGER_TIME_WINDOW_SECONDS,
  buildPhotoTimeline,
  computeCampPolaroidCapacity,
  computePhotoToastLayout,
  extractFirstName,
  findCrossedPhotoBucket,
  findTriggeredPhotoBucket,
  findTriggeredPhotoMatch,
  findUpcomingPhotoBuckets,
  isPhotoEligibleForRider,
  isWithinPhotoTimeWindow,
  markBucketWitnessedByNearbyRiders,
  partitionCampPhotos,
  pickRandomPhotoFromBucket,
  resolveEffectivePhotoOwner,
  resolvePhotoUrl,
  selectBalancedCampPhotos,
} from "../public/js/photo-engine.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const SAMPLE_DAYS = [
  { id: "2026-07-17", dayNumber: 1, startEpoch: 1000, endEpoch: 5000 },
  { id: "2026-07-18", dayNumber: 2, startEpoch: 10000, endEpoch: 15000 },
];

const SAMPLE_BUNDLE = {
  schemaVersion: 1,
  photos: [
    // Day 1 morning launch -> Day 1 title card
    { id: "p0", file: "p0.webp", dayId: "2026-07-17", dayNumber: 1, epoch: 800, triggerEpoch: 1000, phase: "launch", lat: 47.06, lon: -122.90, width: 1080, height: 810 },
    // Day 1 underway cluster (3 photos within <= 900 s)
    { id: "p1", file: "p1.webp", dayId: "2026-07-17", dayNumber: 1, epoch: 2000, triggerEpoch: 2000, phase: "water", lat: 47.08, lon: -122.88, width: 1080, height: 810 },
    { id: "p2", file: "p2.webp", dayId: "2026-07-17", dayNumber: 1, epoch: 2120, triggerEpoch: 2120, phase: "water", lat: 47.082, lon: -122.88, width: 1080, height: 810 },
    { id: "p3", file: "p3.webp", dayId: "2026-07-17", dayNumber: 1, epoch: 2300, triggerEpoch: 2300, phase: "water", lat: 47.084, lon: -122.88, width: 1080, height: 810 },
    // Separate underway photo > 900 s later AND > 900 m away -> bucket 2
    { id: "p4", file: "p4.webp", dayId: "2026-07-17", dayNumber: 1, epoch: 4200, triggerEpoch: 4200, phase: "water", lat: 47.13, lon: -122.83, width: 1080, height: 810 },
    // Spatial-merge photo: 2000 s after p1, but only ~200 m away from bucket 1 -> merges into bucket 1!
    { id: "p4b", file: "p4b.webp", dayId: "2026-07-17", dayNumber: 1, epoch: 4400, triggerEpoch: 4400, phase: "water", lat: 47.083, lon: -122.88, width: 1080, height: 810 },
    // Day 1 evening camp -> pairs onto Day 2 title card
    { id: "p5", file: "p5.webp", dayId: "2026-07-17", dayNumber: 1, epoch: 7200, triggerEpoch: 5000, phase: "camp", lat: 47.14, lon: -122.83, width: 1080, height: 810 },
    // Day 2 morning launch -> also pairs onto Day 2 title card
    { id: "p6", file: "p6.webp", dayId: "2026-07-18", dayNumber: 2, epoch: 9600, triggerEpoch: 10000, phase: "launch", lat: 47.14, lon: -122.83, width: 1080, height: 810 },
    // Final-day finish celebration within FINISH_GRACE_SECONDS -> treated as underway finish bucket
    { id: "p7", file: "p7.webp", dayId: "2026-07-18", dayNumber: 2, epoch: 15000 + FINISH_GRACE_SECONDS - 60, triggerEpoch: 15000, phase: "camp", lat: 47.21, lon: -122.75, width: 1080, height: 810 },
  ],
};

// Intent: verify 15-minute + 900 m spatial underway bucketing, camp-to-day-card pairing, and final-day finish grace window.
test("buildPhotoTimeline clusters underway photos by time and proximity and pairs camp + launch onto day cards", () => {
  assert.equal(PHOTO_BUCKET_GAP_SECONDS, 900);
  assert.equal(PHOTO_BUCKET_MERGE_METERS, 900);
  assert.equal(resolvePhotoUrl("abc.webp"), "./photos/abc.webp");
  assert.equal(resolvePhotoUrl("abc.webp", "/cdn/photos"), "/cdn/photos/abc.webp");

  const timeline = buildPhotoTimeline(SAMPLE_BUNDLE, SAMPLE_DAYS);
  assert.equal(timeline.allPhotos.length, 9);

  const day1Buckets = timeline.underwayBucketsByDay.get("2026-07-17");
  assert.equal(day1Buckets.length, 2);
  assert.deepEqual(
    day1Buckets[0].photos.map((p) => p.id),
    ["p1", "p2", "p3", "p4b"],
  );
  assert.equal(day1Buckets[0].triggerEpoch, 3200);
  assert.deepEqual(
    day1Buckets[1].photos.map((p) => p.id),
    ["p4"],
  );

  // Day 2 finish shot within FINISH_GRACE_SECONDS becomes an underway finish bucket at endEpoch
  const day2Buckets = timeline.underwayBucketsByDay.get("2026-07-18");
  assert.equal(day2Buckets.length, 1);
  assert.equal(day2Buckets[0].photos[0].id, "p7");
  assert.equal(day2Buckets[0].triggerEpoch, 15000);

  // Day 1 title card gets Day 1 launch; Day 2 title card gets Day 1 evening camp + Day 2 morning launch
  assert.deepEqual(
    timeline.campPhotosByDay.get("2026-07-17").map((p) => p.id),
    ["p0"],
  );
  assert.deepEqual(
    timeline.campPhotosByDay.get("2026-07-18").map((p) => p.id),
    ["p5", "p6"],
  );
});

// Intent: verify random bucket sampling, forward-only crossing detection, shown-set deduplication, and upcoming preloading.
test("pickRandomPhotoFromBucket, findCrossedPhotoBucket, and findUpcomingPhotoBuckets work deterministically", () => {
  const timeline = buildPhotoTimeline(SAMPLE_BUNDLE, SAMPLE_DAYS);
  const buckets = timeline.underwayBucketsByDay.get("2026-07-17");

  const firstPick = pickRandomPhotoFromBucket(buckets[0], () => 0.0);
  assert.equal(firstPick.photo.id, "p1");
  assert.equal(firstPick.bucketIndex, 0);
  assert.equal(firstPick.bucketSize, 4);

  const lastPick = pickRandomPhotoFromBucket(buckets[0], () => 0.99);
  assert.equal(lastPick.photo.id, "p4b");
  assert.equal(lastPick.bucketIndex, 3);
  assert.equal(pickRandomPhotoFromBucket(null), null);

  // Excluding already-shown photos skips them and returns null once cluster is exhausted
  const excl = new Set(["p1", "p2", "p3"]);
  const onlyLeft = pickRandomPhotoFromBucket(buckets[0], () => 0.0, { excludePhotoIds: excl });
  assert.equal(onlyLeft.photo.id, "p4b");
  assert.equal(onlyLeft.remainingUnshown, 0);
  excl.add("p4b");
  assert.equal(pickRandomPhotoFromBucket(buckets[0], () => 0.0, { excludePhotoIds: excl }), null);

  const shown = new Set();
  // Seeking backward or staying flat never triggers
  assert.equal(findCrossedPhotoBucket(buckets, 3500, 3000, shown), null);
  assert.equal(findCrossedPhotoBucket(buckets, 3200, 3200, shown), null);

  // Forward crossing hits bucket 0 once, then skips when marked shown
  const hit1 = findCrossedPhotoBucket(buckets, 3100, 3250, shown);
  assert.equal(hit1.id, buckets[0].id);
  shown.add(hit1.id);
  assert.equal(findCrossedPhotoBucket(buckets, 3100, 3250, shown), null);

  // Upcoming preloader returns remaining buckets ahead of current epoch
  assert.deepEqual(
    findUpcomingPhotoBuckets(buckets, 2000, 2).map((b) => b.id),
    [buckets[0].id, buckets[1].id],
  );
  assert.deepEqual(
    findUpcomingPhotoBuckets(buckets, 3500, 2).map((b) => b.id),
    [buckets[1].id],
  );

  // Spatial + temporal gating: an underway photo only triggers when the sailor has reached
  // (or passed) the photo spot AND playback is within ±60 s (1 minute) of that photo's time!
  assert.equal(PHOTO_TRIGGER_TIME_WINDOW_SECONDS, 60);
  assert.equal(isWithinPhotoTimeWindow(2000, 1850, 1930), false);
  assert.equal(isWithinPhotoTimeWindow(2000, 1930, 1945), true);
  assert.equal(isWithinPhotoTimeWindow(2000, 1910, 2090), true); // high-speed step spans window
  assert.equal(isWithinPhotoTimeWindow(2000, 2065, 2090), false);

  const proxBuckets = new Set();
  const proxPhotos = new Set();
  const riderWitness = new Set();
  const reachedPhotos = new Set();
  const leadRiders = [
    { riderId: "Stewart_M", lat: 47.01, lon: -122.95 }, // far behind
    { riderId: "Thomas_M", lat: buckets[0].lat + 0.001, lon: buckets[0].lon }, // lead ~111 m away
  ];
  // 1. Inside 450 m, but 480 s EARLY (outside ±60 s): MUST NOT trigger (yet records spatial arrival!)
  assert.equal(
    findTriggeredPhotoBucket(buckets, {
      activeRiders: leadRiders,
      prevEpoch: 1500,
      nextEpoch: 1520,
      shownBucketIds: proxBuckets,
      shownPhotoIds: proxPhotos,
      triggeredRiderBuckets: riderWitness,
      reachedRiderPhotos: reachedPhotos,
      toastActive: false,
      triggerRadiusMeters: PHOTO_TRIGGER_RADIUS_METERS,
    }),
    null,
  );
  // 2. Within ±60 s of p1 (2000), but ONLY far-away sailor present (not yet at/past spot): MUST NOT trigger!
  assert.equal(
    findTriggeredPhotoBucket(buckets, {
      activeRiders: [{ riderId: "Stewart_M", lat: 47.01, lon: -122.95 }],
      prevEpoch: 1950,
      nextEpoch: 1970,
      shownBucketIds: proxBuckets,
      shownPhotoIds: proxPhotos,
      triggeredRiderBuckets: riderWitness,
      toastActive: false,
      triggerRadiusMeters: PHOTO_TRIGGER_RADIUS_METERS,
    }),
    null,
  );
  // 3. Within ±60 s of p1 (2000) AND Thomas is within 450 m: triggers bucket 0 and ONLY selects time-matched p1!
  const matchA = findTriggeredPhotoMatch(buckets, {
    activeRiders: leadRiders,
    prevEpoch: 1950,
    nextEpoch: 1970,
    shownBucketIds: proxBuckets,
    shownPhotoIds: proxPhotos,
    triggeredRiderBuckets: riderWitness,
    reachedRiderPhotos: reachedPhotos,
    toastActive: false,
    triggerRadiusMeters: PHOTO_TRIGGER_RADIUS_METERS,
  });
  assert.equal(matchA?.bucket.id, buckets[0].id);
  const pickA = pickRandomPhotoFromBucket(matchA.bucket, () => 0.99, {
    excludePhotoIds: proxPhotos,
    eligiblePhotoIds: matchA.eligiblePhotoIds,
  });
  assert.equal(pickA.photo.id, "p1", "must only pick photos within ±60 s (not p4b from 4400)");
  proxBuckets.add(matchA.bucket.id);
  proxPhotos.add(pickA.photo.id);
  markBucketWitnessedByNearbyRiders(matchA.bucket, leadRiders, riderWitness, undefined, {
    matchedRiderId: matchA.rider.riderId,
  });

  // While Thomas is still near bucket 0, he does NOT re-trigger bucket 0
  assert.equal(
    findTriggeredPhotoBucket(buckets, {
      activeRiders: leadRiders,
      prevEpoch: 2080,
      nextEpoch: 2110,
      shownBucketIds: proxBuckets,
      shownPhotoIds: proxPhotos,
      triggeredRiderBuckets: riderWitness,
      toastActive: false,
    }),
    null,
  );

  // Later: Stewart (further behind) arrives near bucket 0 within ±60 s of p2 (2120) while a photo IS active -> waits!
  const trailingRiders = [
    { riderId: "Thomas_M", lat: 47.15, lon: -122.80 },
    { riderId: "Stewart_M", lat: buckets[0].lat + 0.001, lon: buckets[0].lon },
  ];
  assert.equal(
    findTriggeredPhotoBucket(buckets, {
      activeRiders: trailingRiders,
      prevEpoch: 2090,
      nextEpoch: 2110,
      shownBucketIds: proxBuckets,
      shownPhotoIds: proxPhotos,
      triggeredRiderBuckets: riderWitness,
      toastActive: true,
    }),
    null,
  );

  // Once NO photo is active, trailing Stewart triggers an UNSHOWN photo from bucket 0 within ±60 s!
  const trailingMatch = findTriggeredPhotoMatch(buckets, {
    activeRiders: trailingRiders,
    prevEpoch: 2110,
    nextEpoch: 2130,
    shownBucketIds: proxBuckets,
    shownPhotoIds: proxPhotos,
    triggeredRiderBuckets: riderWitness,
    toastActive: false,
  });
  assert.equal(trailingMatch?.bucket.id, buckets[0].id);
  const pickB = pickRandomPhotoFromBucket(trailingMatch.bucket, () => 0.0, {
    excludePhotoIds: proxPhotos,
    eligiblePhotoIds: trailingMatch.eligiblePhotoIds,
  });
  assert.notEqual(pickB.photo.id, pickA.photo.id, "trailing sailor must get a fresh unshown photo");
  proxPhotos.add(pickB.photo.id);
  markBucketWitnessedByNearbyRiders(trailingMatch.bucket, trailingRiders, riderWitness, undefined, {
    matchedRiderId: trailingMatch.rider.riderId,
  });

  // 4. "Or past it": Thomas passed p4 early (recorded in reachedRiderPhotos) OR is past p4 along legBounds ->
  //    triggers cleanly once playback enters ±60 s of p4 (4200), even when >450 m beyond p4!
  const legBounds = {
    fromStop: { lat: 47.06, lon: -122.90 },
    toStop: { lat: 47.16, lon: -122.80 },
  };
  const pastHit = findTriggeredPhotoMatch(buckets, {
    activeRiders: [
      {
        riderId: "Thomas_M",
        lat: 47.145, // ~1.7 km past p4 (47.13, -122.83) toward finish
        lon: -122.815,
        started: true,
        finished: false,
      },
    ],
    prevEpoch: 4170,
    nextEpoch: 4190,
    shownBucketIds: proxBuckets,
    shownPhotoIds: proxPhotos,
    triggeredRiderBuckets: riderWitness,
    legBounds,
    toastActive: false,
  });
  assert.equal(pastHit?.bucket.id, buckets[1].id, "rider already past spot within ±60 s must trigger");

  // Single-photo bucket 1: once shown, a trailing sailor does NOT repeat the already-shown photo!
  proxBuckets.add(buckets[1].id);
  proxPhotos.add("p4");
  assert.equal(
    findTriggeredPhotoBucket(buckets, {
      activeRiders: [{ riderId: "Stewart_M", lat: buckets[1].lat, lon: buckets[1].lon }],
      prevEpoch: 4190,
      nextEpoch: 4210,
      shownBucketIds: proxBuckets,
      shownPhotoIds: proxPhotos,
      triggeredRiderBuckets: riderWitness,
      toastActive: false,
    }),
    null,
  );
});

// Intent: verify the real compiled Salish 100 photos manifest and all WebP assets on disk cover all 7 voyage days cleanly.
test("compiled public/data/photos bundle and public/photos WebP assets are complete and valid", () => {
  const catalog = JSON.parse(
    fs.readFileSync(path.join(ROOT, "public", "data", "catalog.json"), "utf8"),
  );
  assert.ok(catalog.photosFile, "catalog.json must declare photosFile");
  const rawPhotos = JSON.parse(
    fs.readFileSync(path.join(ROOT, "public", "data", catalog.photosFile), "utf8"),
  );
  const timeline = buildPhotoTimeline(rawPhotos, catalog.days);
  assert.ok(timeline.allPhotos.length >= 190, `expected >=190 trip photos, got ${timeline.allPhotos.length}`);
  assert.equal(new Set(timeline.allPhotos.map((p) => p.id)).size, timeline.allPhotos.length, "Duplicate photo IDs found");

  for (const photo of timeline.allPhotos) {
    const absPath = path.join(ROOT, "public", "photos", photo.file);
    assert.ok(fs.existsSync(absPath), `Missing WebP photo asset: ${photo.file}`);
    assert.ok(fs.statSync(absPath).size > 4000, `Suspiciously small WebP asset: ${photo.file}`);
    assert.ok(photo.lat >= 47.0 && photo.lat <= 48.2, `Photo ${photo.id} lat out of Puget Sound: ${photo.lat}`);
    assert.ok(photo.lon >= -123.0 && photo.lon <= -122.3, `Photo ${photo.id} lon out of Puget Sound: ${photo.lon}`);
  }

  // Every voyage day must have at least one underway bucket AND classified camp/launch card photos
  for (const day of catalog.days) {
    const underway = timeline.underwayBucketsByDay.get(day.id) ?? [];
    const camp = timeline.campPhotosByDay.get(day.id) ?? [];
    assert.ok(underway.length >= 1, `Day ${day.dayNumber} missing underway photo buckets`);
    assert.ok(camp.length >= 1, `Day ${day.dayNumber} missing camp/launch title card photos`);
    for (const cp of camp) {
      assert.ok(
        CAMP_PHOTO_CATEGORIES.includes(cp.cat),
        `Camp photo ${cp.id} (${cp.file}) missing valid category: ${cp.cat}`,
      );
    }
  }

  // Verify Day 3 underway clusters are cleanly consolidated (<= 9 well-spaced clusters, all > 900 m apart)
  const day3Buckets = timeline.underwayBucketsByDay.get("2026-07-19") ?? [];
  assert.ok(day3Buckets.length <= 9, `Expected Day 3 underway clusters <=9, got ${day3Buckets.length}`);
  for (let i = 0; i < day3Buckets.length; i += 1) {
    for (let j = i + 1; j < day3Buckets.length; j += 1) {
      const sep = distanceMeters(day3Buckets[i].lat, day3Buckets[i].lon, day3Buckets[j].lat, day3Buckets[j].lon);
      assert.ok(sep > PHOTO_BUCKET_MERGE_METERS, `Day 3 clusters ${day3Buckets[i].id} & ${day3Buckets[j].id} too close: ${Math.round(sep)}m`);
    }
  }

  // Regression guard: every compiled photo carries an owner AND every underway photo lies within
  // 2.0 km of the fleet AND within 450 m of its owning sailor's GPX route when that sailor's track is loaded
  const decodedByDay = new Map();
  for (const day of catalog.days) {
    const rawDay = JSON.parse(
      fs.readFileSync(path.join(ROOT, "public", "data", day.file), "utf8"),
    );
    decodedByDay.set(
      day.id,
      rawDay.tracks.map((tr) => decodeDeltaTrack(tr)),
    );
  }
  for (const photo of timeline.allPhotos) {
    assert.ok(photo.owner && photo.ownerName, `Photo ${photo.file} missing contributor owner metadata`);
    if (photo.phase !== "water") continue;
    const tracks = decodedByDay.get(photo.dayId) ?? [];
    const dayRiderFirstNames = new Set(tracks.map((tr) => extractFirstName(tr.riderId)).filter(Boolean));
    const effectiveOwner = resolveEffectivePhotoOwner(photo, dayRiderFirstNames);
    if (photo.owner === "troy") {
      assert.equal(effectiveOwner, "troy", `Troy photo ${photo.file} must trigger strictly for Troy, got ${effectiveOwner}`);
    }
    let minRouteDistM = Number.POSITIVE_INFINITY;
    let ownerRouteDistM = Number.POSITIVE_INFINITY;
    let matchedOwnerTrack = false;
    for (const tr of tracks) {
      const trFirst = extractFirstName(tr.riderId);
      const isOwnerTrack = trFirst && effectiveOwner === trFirst;
      if (isOwnerTrack) matchedOwnerTrack = true;
      for (let i = 0; i < tr.count; i += 1) {
        const d = distanceMeters(photo.lat, photo.lon, tr.lats[i], tr.lons[i]);
        if (d < minRouteDistM) minRouteDistM = d;
        if (isOwnerTrack && d < ownerRouteDistM) ownerRouteDistM = d;
      }
    }
    assert.ok(
      minRouteDistM <= 2000,
      `Underway photo ${photo.file} (${photo.lat}, ${photo.lon}) is ${Math.round(minRouteDistM)} m off all Day ${photo.dayNumber} GPX routes (stale EXIF GPS?)`,
    );
    if (matchedOwnerTrack) {
      assert.ok(
        ownerRouteDistM <= PHOTO_TRIGGER_RADIUS_METERS,
        `Underway photo ${photo.file} (owner=${photo.ownerName}, trigger=${effectiveOwner}) is ${Math.round(ownerRouteDistM)} m off ${effectiveOwner}'s Day ${photo.dayNumber} GPX track (would fail ${PHOTO_TRIGGER_RADIUS_METERS}m owner trigger!)`,
      );
    }
  }

  // Verify Day 5 Blake Island camp title card has the rich multi-photo collage
  const blakeCamp = timeline.campPhotosByDay.get("2026-07-21") ?? [];
  assert.ok(blakeCamp.length >= 7, `Expected Blake Island camp collage >=7 photos, got ${blakeCamp.length}`);
});

// Intent: verify dynamic photo toast layout avoids blocking sailors and fixed overlays on mobile and desktop with zero-jitter hysteresis.
test("computePhotoToastLayout dynamically repositions and sizes underway photo to avoid sailors", () => {
  const mobileObstacles = [
    { sel: ".leaflet-control-zoom", left: 10, top: 10, right: 44, bottom: 74 },
    { sel: "#voyage-hud", left: 192, top: 8, right: 382, bottom: 46 },
    { sel: "#wind-gauge", left: 6, top: 350, right: 130, bottom: 442 },
    { sel: "#tide-gauge", left: 6, top: 448, right: 130, bottom: 548 },
    { sel: "#sun-dial", left: 6, top: 554, right: 132, bottom: 646 },
    { sel: "#closeup-dock", left: 308, top: 442, right: 382, bottom: 638 },
  ];

  const overlapsRect = (a, b) =>
    a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

  // 1. Mobile: sailors in center-lower water -> sits cleanly in top-right (<= 212px wide)
  const centerLayout = computePhotoToastLayout({
    mapWidth: 390,
    mapHeight: 660,
    isMobile: true,
    obstacles: mobileObstacles,
    sailorPoints: [
      { x: 205, y: 310, isLead: false },
      { x: 245, y: 345, isLead: false },
    ],
    aspectRatio: 4 / 3,
  });
  assert.equal(centerLayout.slot, "top-right");
  assert.ok(centerLayout.width <= 212 && centerLayout.width >= 160, `unexpected mobile width: ${centerLayout.width}`);
  for (const ob of mobileObstacles) {
    assert.equal(overlapsRect(centerLayout, ob), false, `mobile top-right overlapped ${ob.sel}`);
  }

  // 2. Hysteresis: while sailors stay clear, currentRect is kept steady without jitter
  const steady = computePhotoToastLayout({
    mapWidth: 390,
    mapHeight: 660,
    isMobile: true,
    obstacles: mobileObstacles,
    sailorPoints: [{ x: 205, y: 300, isLead: false }],
    currentRect: centerLayout,
  });
  assert.equal(steady.kept, true);
  assert.equal(steady.left, centerLayout.left);
  assert.equal(steady.top, centerLayout.top);

  // 3. Mobile: sailor sails right into top-right -> toast dynamically moves out of top-right with zero overlap!
  const topRightSailors = [
    { x: 250, y: 150, isLead: false },
    { x: 180, y: 205, isLead: false },
  ];
  const dodged = computePhotoToastLayout({
    mapWidth: 390,
    mapHeight: 660,
    isMobile: true,
    obstacles: mobileObstacles,
    sailorPoints: topRightSailors,
    currentRect: centerLayout,
  });
  assert.equal(dodged.kept, false);
  assert.notEqual(dodged.slot, "top-right", `should have dodged away from top-right sailors: ${JSON.stringify(dodged)}`);
  for (const ob of mobileObstacles) {
    assert.equal(overlapsRect(dodged, ob), false, `dodged toast overlapped ${ob.sel}`);
  }
  for (const s of topRightSailors) {
    const halo = { left: s.x - 34, right: s.x + 34, top: s.y - 44, bottom: s.y + 24 };
    assert.equal(overlapsRect(dodged, halo), false, `dodged toast blocked sailor at (${s.x},${s.y}): ${JSON.stringify(dodged)}`);
  }

  // 4. Desktop: prefers wide 390px top-center when clear, and yields if a sailor is in top-center
  const desktopObstacles = [
    { sel: ".leaflet-control-zoom", left: 10, top: 10, right: 44, bottom: 74 },
    { sel: "#leg-banner", left: 54, top: 12, right: 270, bottom: 44 },
    { sel: "#voyage-hud", left: 760, top: 12, right: 970, bottom: 54 },
    { sel: "#wind-gauge", left: 6, top: 180, right: 170, bottom: 320 },
    { sel: "#tide-gauge", left: 6, top: 325, right: 170, bottom: 475 },
    { sel: "#sun-dial", left: 6, top: 480, right: 216, bottom: 626 },
    { sel: "#closeup-dock", left: 720, top: 470, right: 970, bottom: 626 },
  ];
  const deskClear = computePhotoToastLayout({
    mapWidth: 980,
    mapHeight: 640,
    isMobile: false,
    obstacles: desktopObstacles,
    sailorPoints: [{ x: 480, y: 420, isLead: false }],
  });
  assert.equal(deskClear.slot, "top-center");
  assert.equal(deskClear.width, 390);

  const deskDodged = computePhotoToastLayout({
    mapWidth: 980,
    mapHeight: 640,
    isMobile: false,
    obstacles: desktopObstacles,
    sailorPoints: [{ x: 490, y: 120, isLead: false }],
  });
  assert.notEqual(deskDodged.slot, "top-center");
  for (const ob of desktopObstacles) {
    assert.equal(overlapsRect(deskDodged, ob), false, `desktop dodged toast overlapped ${ob.sel}`);
  }
});

// Intent: verify balanced random camp Polaroid sampling draws an even mix across participants, gear, camp, and other.
test("selectBalancedCampPhotos yields an even mix of all 4 categories in chronological order", () => {
  assert.equal(computeCampPolaroidCapacity({ mapWidth: 1000, mapHeight: 640, isMobile: false }), 8);
  assert.equal(computeCampPolaroidCapacity({ mapWidth: 1300, mapHeight: 355, isMobile: false }), 6);
  assert.equal(computeCampPolaroidCapacity({ mapWidth: 390, mapHeight: 660, isMobile: true }), 8);

  // Skewed Blake Island-style pool: 2 participants, 3 gear, 7 camp, 10 other (22 total) -> pick 8
  const pool = [];
  let ep = 1000;
  const pushMany = (cat, count) => {
    for (let i = 0; i < count; i += 1) {
      pool.push({ id: `${cat}-${i}`, cat, epoch: ep });
      ep += 60;
    }
  };
  pushMany("participants", 2);
  pushMany("gear", 3);
  pushMany("camp", 7);
  pushMany("other", 10);

  let seed = 42;
  const seededRng = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const picked = selectBalancedCampPhotos(pool, 8, seededRng);
  assert.equal(picked.length, 8);
  const counts = {};
  for (const p of picked) counts[p.cat] = (counts[p.cat] || 0) + 1;
  assert.deepEqual(counts, { participants: 2, gear: 2, camp: 2, other: 2 });

  // Chronological ordering preserved
  for (let i = 1; i < picked.length; i += 1) {
    assert.ok(picked[i].epoch >= picked[i - 1].epoch);
  }

  // When a category runs dry (only 1 gear), remaining slots split evenly among the rest
  const scarcePool = [
    { id: "g0", cat: "gear", epoch: 100 },
    ...Array.from({ length: 5 }, (_, i) => ({ id: `p${i}`, cat: "participants", epoch: 200 + i * 60 })),
    ...Array.from({ length: 5 }, (_, i) => ({ id: `c${i}`, cat: "camp", epoch: 600 + i * 60 })),
    ...Array.from({ length: 5 }, (_, i) => ({ id: `o${i}`, cat: "other", epoch: 1000 + i * 60 })),
  ];
  const pickedScarce = selectBalancedCampPhotos(scarcePool, 8, seededRng);
  assert.equal(pickedScarce.length, 8);
  const sCounts = {};
  for (const p of pickedScarce) sCounts[p.cat] = (sCounts[p.cat] || 0) + 1;
  assert.equal(sCounts.gear, 1);
  assert.ok(sCounts.participants >= 2 && sCounts.camp >= 2 && sCounts.other >= 2);

  // When total photos <= maxCount, all photos are returned untouched
  const small = pool.slice(0, 5);
  assert.equal(selectBalancedCampPhotos(small, 8).length, 5);

  // Burst diversity: avoids picking two shots taken 6 seconds apart even when they are the only photos in a category
  const crossCatBurstPool = [
    { id: "g1", cat: "gear", epoch: 5000 },
    { id: "g2", cat: "gear", epoch: 5006 },
    { id: "p1", cat: "participants", epoch: 1000 },
    { id: "p2", cat: "participants", epoch: 1500 },
    { id: "c1", cat: "camp", epoch: 2000 },
    { id: "c2", cat: "camp", epoch: 2500 },
    { id: "c3", cat: "camp", epoch: 3000 },
    { id: "o1", cat: "other", epoch: 4000 },
    { id: "o2", cat: "other", epoch: 4500 },
    { id: "o3", cat: "other", epoch: 6000 },
  ];
  const burstPick = selectBalancedCampPhotos(crossCatBurstPool, 8, seededRng);
  assert.equal(burstPick.length, 8);
  assert.equal(burstPick.filter((p) => p.cat === "gear").length, 1, "should defer 6s burst sibling when distinct photos exist");
  for (let i = 1; i < burstPick.length; i += 1) {
    assert.ok(burstPick[i].epoch - burstPick[i - 1].epoch >= 20, `burst sibling slipped into card: ${JSON.stringify(burstPick)}`);
  }

  // Chronological left/right partitioning: all earlier timestamps go to left/top, all later to right/bottom
  const shuffledInput = [
    { id: "t7", epoch: 700 },
    { id: "t1", epoch: 100 },
    { id: "t5", epoch: 500 },
    { id: "t3", epoch: 300 },
    { id: "t8", epoch: 800 },
    { id: "t2", epoch: 200 },
    { id: "t6", epoch: 600 },
    { id: "t4", epoch: 400 },
  ];
  const { earlier, later } = partitionCampPhotos(shuffledInput);
  assert.deepEqual(earlier.map((p) => p.epoch), [100, 200, 300, 400]);
  assert.deepEqual(later.map((p) => p.epoch), [500, 600, 700, 800]);
  const oddSplit = partitionCampPhotos(shuffledInput.slice(0, 5));
  assert.equal(oddSplit.earlier.length, 3);
  assert.equal(oddSplit.later.length, 2);
  assert.ok(oddSplit.earlier[oddSplit.earlier.length - 1].epoch <= oddSplit.later[0].epoch);
});

// Intent: verify first-name rider photo attribution triggers photos only when the matching photographer sails past.
test("first-name photo owner matching restricts triggers to the photographer's rider track", () => {
  assert.equal(extractFirstName("Thomas M"), "thomas");
  assert.equal(extractFirstName("Stewart_M"), "stewart");
  assert.equal(extractFirstName("Thomas Manning"), "thomas");
  assert.equal(extractFirstName(""), null);

  const raw = {
    photos: [
      { id: "s1", file: "s1.webp", dayId: "2026-07-17", dayNumber: 1, epoch: 1500, triggerEpoch: 1500, phase: "water", lat: 47.10, lon: -122.90, owner: "Stewart" },
      { id: "t1", file: "t1.webp", dayId: "2026-07-17", dayNumber: 1, epoch: 2500, triggerEpoch: 2500, phase: "water", lat: 47.20, lon: -122.90, owner: "Thomas" },
      { id: "s2", file: "s2.webp", dayId: "2026-07-17", dayNumber: 1, epoch: 2520, triggerEpoch: 2520, phase: "water", lat: 47.2005, lon: -122.90, owner: "Stewart" },
      { id: "tr1", file: "tr1.webp", dayId: "2026-07-17", dayNumber: 1, epoch: 3500, triggerEpoch: 3500, phase: "water", lat: 47.30, lon: -122.90, owner: "Troy" },
    ],
  };
  const timeline = buildPhotoTimeline(raw, SAMPLE_DAYS);
  const buckets = timeline.underwayBucketsByDay.get("2026-07-17");
  assert.equal(buckets.length, 3); // [s1], [t1, s2], [u1]
  const knownRiderNames = ["Thomas M", "Stewart M"];
  const shownBuckets = new Set();
  const shownPhotos = new Set();
  const witnessed = new Set();

  // 1. Thomas sails right past Stewart's bucket (s1): MUST NOT trigger (not even via timestamp crossing)
  assert.equal(
    findTriggeredPhotoMatch(buckets, {
      activeRiders: [{ riderId: "Thomas_M", name: "Thomas M", lat: 47.10, lon: -122.90 }],
      knownRiderNames,
      prevEpoch: 1490,
      nextEpoch: 1510,
      shownBucketIds: shownBuckets,
      shownPhotoIds: shownPhotos,
      triggeredRiderBuckets: witnessed,
    }),
    null,
  );

  // 2. Stewart sails within 450 m of s1, but 100 s LATE (outside ±60 s): MUST NOT trigger!
  assert.equal(
    findTriggeredPhotoMatch(buckets, {
      activeRiders: [
        { riderId: "Thomas_M", name: "Thomas M", lat: 47.15, lon: -122.90 },
        { riderId: "Stewart_M", name: "Stewart M", lat: 47.1005, lon: -122.90 },
      ],
      knownRiderNames,
      prevEpoch: 1600,
      nextEpoch: 1620,
      shownBucketIds: shownBuckets,
      shownPhotoIds: shownPhotos,
      triggeredRiderBuckets: witnessed,
    }),
    null,
  );
  // Stewart within 450 m of s1 AND within ±60 s (1530..1550): triggers immediately and picks s1!
  const mStewart = findTriggeredPhotoMatch(buckets, {
    activeRiders: [
      { riderId: "Thomas_M", name: "Thomas M", lat: 47.15, lon: -122.90 },
      { riderId: "Stewart_M", name: "Stewart M", lat: 47.1005, lon: -122.90 },
    ],
    knownRiderNames,
    prevEpoch: 1530,
    nextEpoch: 1550,
    shownBucketIds: shownBuckets,
    shownPhotoIds: shownPhotos,
    triggeredRiderBuckets: witnessed,
  });
  assert.equal(mStewart?.bucket.id, buckets[0].id);
  assert.equal(mStewart?.riderFirstName, "stewart");
  const pickS1 = pickRandomPhotoFromBucket(mStewart.bucket, () => 0, {
    excludePhotoIds: shownPhotos,
    riderFirstName: mStewart.riderFirstName,
    knownRiderFirstNames: mStewart.knownRiderFirstNames,
  });
  assert.equal(pickS1?.photo.id, "s1");
  shownBuckets.add(mStewart.bucket.id);
  shownPhotos.add(pickS1.photo.id);

  // 3. Mixed bucket [t1, s2]: Thomas & Stewart arrive side-by-side; Thomas triggers t1,
  //    Stewart is NOT wrongly marked witnessed for his own unshown photo s2, and once toast
  //    closes Stewart triggers s2!
  const sideBySide = [
    { riderId: "Thomas_M", name: "Thomas M", lat: 47.2001, lon: -122.90 },
    { riderId: "Stewart_M", name: "Stewart M", lat: 47.2008, lon: -122.90 },
  ];
  const mMixed1 = findTriggeredPhotoMatch(buckets, {
    activeRiders: sideBySide,
    knownRiderNames,
    prevEpoch: 2490,
    nextEpoch: 2510,
    shownBucketIds: shownBuckets,
    shownPhotoIds: shownPhotos,
    triggeredRiderBuckets: witnessed,
  });
  assert.equal(mMixed1?.bucket.id, buckets[1].id);
  assert.equal(mMixed1?.riderFirstName, "thomas");
  const pickT1 = pickRandomPhotoFromBucket(mMixed1.bucket, () => 0.99, {
    excludePhotoIds: shownPhotos,
    riderFirstName: mMixed1.riderFirstName,
    knownRiderFirstNames: mMixed1.knownRiderFirstNames,
  });
  assert.equal(pickT1?.photo.id, "t1");
  shownBuckets.add(mMixed1.bucket.id);
  shownPhotos.add(pickT1.photo.id);
  markBucketWitnessedByNearbyRiders(mMixed1.bucket, sideBySide, witnessed, undefined, {
    matchedRiderFirstName: mMixed1.riderFirstName,
    shownPhotoIds: shownPhotos,
  });

  // Once Thomas's toast finishes, Stewart still triggers his own photo s2 in the same bucket
  const mMixed2 = findTriggeredPhotoMatch(buckets, {
    activeRiders: sideBySide,
    knownRiderNames,
    prevEpoch: 2520,
    nextEpoch: 2540,
    shownBucketIds: shownBuckets,
    shownPhotoIds: shownPhotos,
    triggeredRiderBuckets: witnessed,
    toastActive: false,
  });
  assert.equal(mMixed2?.bucket.id, buckets[1].id);
  assert.equal(mMixed2?.riderFirstName, "stewart");
  const pickS2 = pickRandomPhotoFromBucket(mMixed2.bucket, () => 0, {
    excludePhotoIds: shownPhotos,
    riderFirstName: mMixed2.riderFirstName,
    knownRiderFirstNames: mMixed2.knownRiderFirstNames,
  });
  assert.equal(pickS2?.photo.id, "s2");

  // 4. Troy is integrated: ONLY Troy triggers Troy's photos (neither Thomas nor Stewart triggers them)
  const threeRiderNames = ["Thomas M", "Stewart M", "Troy V"];
  const threeRiderSet = new Set(["thomas", "stewart", "troy"]);
  assert.equal(resolveEffectivePhotoOwner({ owner: "Troy" }, threeRiderSet), "troy");
  assert.equal(isPhotoEligibleForRider({ owner: "Troy" }, "thomas", threeRiderSet), false);
  assert.equal(isPhotoEligibleForRider({ owner: "Troy" }, "stewart", threeRiderSet), false);
  assert.equal(isPhotoEligibleForRider({ owner: "Troy" }, "troy", threeRiderSet), true);

  // Thomas sailing past Troy's photo MUST NOT trigger it
  assert.equal(
    findTriggeredPhotoMatch(buckets, {
      activeRiders: [{ riderId: "Thomas_M", name: "Thomas M", lat: 47.30, lon: -122.90 }],
      knownRiderNames: threeRiderNames,
      prevEpoch: 3490,
      nextEpoch: 3510,
      shownBucketIds: shownBuckets,
      shownPhotoIds: shownPhotos,
      triggeredRiderBuckets: witnessed,
    }),
    null,
  );
  // Stewart sailing past Troy's photo MUST NOT trigger it
  assert.equal(
    findTriggeredPhotoMatch(buckets, {
      activeRiders: [{ riderId: "Stewart_M", name: "Stewart M", lat: 47.30, lon: -122.90 }],
      knownRiderNames: threeRiderNames,
      prevEpoch: 3490,
      nextEpoch: 3510,
      shownBucketIds: shownBuckets,
      shownPhotoIds: shownPhotos,
      triggeredRiderBuckets: witnessed,
    }),
    null,
  );
  // Troy sailing past Troy's photo triggers it directly
  const mTroyByTroy = findTriggeredPhotoMatch(buckets, {
    activeRiders: [{ riderId: "Troy_V", name: "Troy V", lat: 47.30, lon: -122.90 }],
    knownRiderNames: threeRiderNames,
    prevEpoch: 3490,
    nextEpoch: 3510,
    shownBucketIds: shownBuckets,
    shownPhotoIds: shownPhotos,
    triggeredRiderBuckets: witnessed,
  });
  assert.equal(mTroyByTroy?.bucket.id, buckets[2].id);
  assert.equal(mTroyByTroy?.riderFirstName, "troy");

  // 5. Two different photographers >900m apart within 15 min do NOT time-merge onto a wrong centroid
  const sepRaw = {
    photos: [
      { id: "a1", file: "a1.webp", dayId: "2026-07-17", dayNumber: 1, epoch: 1500, triggerEpoch: 1500, phase: "water", lat: 47.10, lon: -122.90, owner: "Thomas" },
      { id: "b1", file: "b1.webp", dayId: "2026-07-17", dayNumber: 1, epoch: 1620, triggerEpoch: 1620, phase: "water", lat: 47.113, lon: -122.90, owner: "Stewart" },
    ],
  };
  const sepBuckets = buildPhotoTimeline(sepRaw, SAMPLE_DAYS).underwayBucketsByDay.get("2026-07-17");
  assert.equal(sepBuckets.length, 2, "different owners >900m apart must stay in distinct buckets");

  // 6. Real-data 7-day playback invariant: simulating 300x and 5000x across all 7 compiled days triggers
  //    every single underway bucket for its exact photographer strictly within ±60 s + 1 frame step!
  const catalog = JSON.parse(
    fs.readFileSync(path.join(ROOT, "public", "data", "catalog.json"), "utf8"),
  );
  const realRaw = JSON.parse(
    fs.readFileSync(path.join(ROOT, "public", "data", catalog.photosFile), "utf8"),
  );
  const realTimeline = buildPhotoTimeline(realRaw, catalog.days);
  const stopsById = new Map(catalog.stops.map((s) => [s.id, s]));
  const ridersById = new Map(catalog.riders.map((r) => [r.id, r]));
  const allRiderNames = catalog.riders.map((r) => r.name);

  for (const speed of [300, 5000]) {
    const stepSec = Math.max(1, Math.round(speed * 0.01667));
    for (const day of catalog.days) {
      const dayData = JSON.parse(
        fs.readFileSync(path.join(ROOT, "public", "data", day.file), "utf8"),
      );
      const decodedList = dayData.tracks.map((tr) => decodeDeltaTrack(tr));
      const fromStop = stopsById.get(day.fromStop);
      const toStop = stopsById.get(day.toStop);
      const dayBuckets = realTimeline.underwayBucketsByDay.get(day.id) ?? [];

      const simShownBuckets = new Set();
      const simShownPhotos = new Set();
      const simWitnessed = new Set();
      const simReached = new Set();
      const lastPos = new Map();
      let prevEp = day.startEpoch;

      for (let ep = day.startEpoch; ep <= day.endEpoch + stepSec; ep += stepSec) {
        const curEp = Math.min(day.endEpoch, ep);
        const photoRiders = [];
        for (const tr of decodedList) {
          const rider = ridersById.get(tr.riderId);
          const st = findTrackState(tr, curEp);
          const prev = lastPos.get(tr.riderId);
          photoRiders.push({
            riderId: tr.riderId,
            name: rider?.name ?? tr.riderId,
            lat: st.lat,
            lon: st.lon,
            prevLat: prev?.lat ?? null,
            prevLon: prev?.lon ?? null,
            epoch: curEp,
            prevEpoch: prev?.epoch ?? null,
            started: st.started,
            finished: st.finished,
            legProgress: computeLegProgress(st.lat, st.lon, fromStop, toStop),
          });
          lastPos.set(tr.riderId, { lat: st.lat, lon: st.lon, epoch: curEp });
        }
        if (curEp > prevEp) {
          let m;
          while (
            (m = findTriggeredPhotoMatch(dayBuckets, {
              activeRiders: photoRiders,
              knownRiderNames: allRiderNames,
              prevEpoch: prevEp,
              nextEpoch: curEp,
              shownBucketIds: simShownBuckets,
              shownPhotoIds: simShownPhotos,
              triggeredRiderBuckets: simWitnessed,
              reachedRiderPhotos: simReached,
              legBounds: { fromStop, toStop },
              toastActive: false,
            }))
          ) {
            const p = pickRandomPhotoFromBucket(m.bucket, () => 0, {
              excludePhotoIds: simShownPhotos,
              eligiblePhotoIds: m.eligiblePhotoIds,
              riderFirstName: m.riderFirstName,
              knownRiderFirstNames: m.knownRiderFirstNames,
            });
            assert.ok(p, `Expected eligible pick for ${m.bucket.id} at ${speed}x`);
            assert.equal(p.photo.owner, m.riderFirstName, `Owner mismatch on ${p.photo.id}`);
            assert.ok(
              Math.abs(curEp - p.photo.triggerEpoch) <= PHOTO_TRIGGER_TIME_WINDOW_SECONDS + stepSec,
              `Photo ${p.photo.id} fired outside ±60s window at ${speed}x`,
            );
            simShownBuckets.add(m.bucket.id);
            simShownPhotos.add(p.photo.id);
            markBucketWitnessedByNearbyRiders(m.bucket, photoRiders, simWitnessed, undefined, {
              matchedRiderId: m.rider?.riderId ?? null,
              matchedRiderFirstName: m.riderFirstName,
              shownPhotoIds: simShownPhotos,
              knownRiderFirstNames: m.knownRiderFirstNames,
            });
          }
        }
        prevEp = curEp;
        if (curEp >= day.endEpoch) break;
      }
      assert.equal(
        simShownBuckets.size,
        dayBuckets.length,
        `Day ${day.dayNumber} missed underway buckets at ${speed}x (${simShownBuckets.size}/${dayBuckets.length})`,
      );
    }
  }
});
