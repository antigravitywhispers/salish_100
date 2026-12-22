import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  FINISH_GRACE_SECONDS,
  PHOTO_BUCKET_GAP_SECONDS,
  PHOTO_TRIGGER_RADIUS_METERS,
  buildPhotoTimeline,
  findCrossedPhotoBucket,
  findTriggeredPhotoBucket,
  findUpcomingPhotoBuckets,
  pickRandomPhotoFromBucket,
  resolvePhotoUrl,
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
    // Day 1 underway cluster (3 photos within <= 300 s)
    { id: "p1", file: "p1.webp", dayId: "2026-07-17", dayNumber: 1, epoch: 2000, triggerEpoch: 2000, phase: "water", lat: 47.08, lon: -122.88, width: 1080, height: 810 },
    { id: "p2", file: "p2.webp", dayId: "2026-07-17", dayNumber: 1, epoch: 2120, triggerEpoch: 2120, phase: "water", lat: 47.10, lon: -122.86, width: 1080, height: 810 },
    { id: "p3", file: "p3.webp", dayId: "2026-07-17", dayNumber: 1, epoch: 2300, triggerEpoch: 2300, phase: "water", lat: 47.12, lon: -122.84, width: 1080, height: 810 },
    // Separate underway photo > 300 s later -> bucket 2
    { id: "p4", file: "p4.webp", dayId: "2026-07-17", dayNumber: 1, epoch: 3200, triggerEpoch: 3200, phase: "water", lat: 47.13, lon: -122.83, width: 1080, height: 810 },
    // Day 1 evening camp -> pairs onto Day 2 title card
    { id: "p5", file: "p5.webp", dayId: "2026-07-17", dayNumber: 1, epoch: 7200, triggerEpoch: 5000, phase: "camp", lat: 47.14, lon: -122.83, width: 1080, height: 810 },
    // Day 2 morning launch -> also pairs onto Day 2 title card
    { id: "p6", file: "p6.webp", dayId: "2026-07-18", dayNumber: 2, epoch: 9600, triggerEpoch: 10000, phase: "launch", lat: 47.14, lon: -122.83, width: 1080, height: 810 },
    // Final-day finish celebration within FINISH_GRACE_SECONDS -> treated as underway finish bucket
    { id: "p7", file: "p7.webp", dayId: "2026-07-18", dayNumber: 2, epoch: 15000 + FINISH_GRACE_SECONDS - 60, triggerEpoch: 15000, phase: "camp", lat: 47.21, lon: -122.75, width: 1080, height: 810 },
  ],
};

// Intent: verify 5-minute underway bucketing, camp-to-day-card pairing, and final-day finish grace window.
test("buildPhotoTimeline clusters underway photos within 5 min and pairs camp + launch onto day cards", () => {
  assert.equal(PHOTO_BUCKET_GAP_SECONDS, 300);
  assert.equal(resolvePhotoUrl("abc.webp"), "./photos/abc.webp");
  assert.equal(resolvePhotoUrl("abc.webp", "/cdn/photos"), "/cdn/photos/abc.webp");

  const timeline = buildPhotoTimeline(SAMPLE_BUNDLE, SAMPLE_DAYS);
  assert.equal(timeline.allPhotos.length, 8);

  const day1Buckets = timeline.underwayBucketsByDay.get("2026-07-17");
  assert.equal(day1Buckets.length, 2);
  assert.deepEqual(
    day1Buckets[0].photos.map((p) => p.id),
    ["p1", "p2", "p3"],
  );
  assert.equal(day1Buckets[0].triggerEpoch, 2150);
  assert.ok(Math.abs(day1Buckets[0].lat - 47.1) < 1e-6);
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
  assert.equal(firstPick.bucketSize, 3);

  const lastPick = pickRandomPhotoFromBucket(buckets[0], () => 0.99);
  assert.equal(lastPick.photo.id, "p3");
  assert.equal(lastPick.bucketIndex, 2);
  assert.equal(pickRandomPhotoFromBucket(null), null);

  const shown = new Set();
  // Seeking backward or staying flat never triggers
  assert.equal(findCrossedPhotoBucket(buckets, 2500, 2000, shown), null);
  assert.equal(findCrossedPhotoBucket(buckets, 2150, 2150, shown), null);

  // Forward crossing hits bucket 0 once, then skips when marked shown
  const hit1 = findCrossedPhotoBucket(buckets, 2100, 2200, shown);
  assert.equal(hit1.id, buckets[0].id);
  shown.add(hit1.id);
  assert.equal(findCrossedPhotoBucket(buckets, 2100, 2200, shown), null);

  // Upcoming preloader returns remaining buckets ahead of current epoch
  assert.deepEqual(
    findUpcomingPhotoBuckets(buckets, 2000, 2).map((b) => b.id),
    [buckets[0].id, buckets[1].id],
  );
  assert.deepEqual(
    findUpcomingPhotoBuckets(buckets, 2500, 2).map((b) => b.id),
    [buckets[1].id],
  );

  // First-sailor proximity trigger fires as soon as ANY active sailor enters 450 m of the marker,
  // even before bucket.triggerEpoch is crossed; falls back to timestamp crossing when far away.
  const proxShown = new Set();
  const earlyNearHit = findTriggeredPhotoBucket(buckets, {
    activePositions: [
      [47.01, -122.95], // trailing sailor far away
      [buckets[0].lat + 0.001, buckets[0].lon], // lead sailor ~111 m from marker
    ],
    prevEpoch: 1500,
    nextEpoch: 1520,
    shownBucketIds: proxShown,
    triggerRadiusMeters: PHOTO_TRIGGER_RADIUS_METERS,
  });
  assert.equal(earlyNearHit?.id, buckets[0].id);
  proxShown.add(earlyNearHit.id);
  // Already-shown bucket does not re-trigger while still nearby
  assert.equal(
    findTriggeredPhotoBucket(buckets, {
      activePositions: [[buckets[0].lat, buckets[0].lon]],
      prevEpoch: 1520,
      nextEpoch: 1540,
      shownBucketIds: proxShown,
    }),
    null,
  );
  // Far-away fleet falls back cleanly to timestamp crossing for bucket 1 (triggerEpoch=3200)
  const fallbackHit = findTriggeredPhotoBucket(buckets, {
    activePositions: [[47.01, -122.95]],
    prevEpoch: 3180,
    nextEpoch: 3220,
    shownBucketIds: proxShown,
  });
  assert.equal(fallbackHit?.id, buckets[1].id);
});

// Intent: verify the real compiled Salish 100 photos manifest and all 84 WebP assets on disk cover all 7 voyage days.
test("compiled public/data/photos bundle and public/photos WebP assets are complete and valid", () => {
  const catalog = JSON.parse(
    fs.readFileSync(path.join(ROOT, "public", "data", "catalog.json"), "utf8"),
  );
  assert.ok(catalog.photosFile, "catalog.json must declare photosFile");
  const rawPhotos = JSON.parse(
    fs.readFileSync(path.join(ROOT, "public", "data", catalog.photosFile), "utf8"),
  );
  const timeline = buildPhotoTimeline(rawPhotos, catalog.days);
  assert.equal(timeline.allPhotos.length, 84, `expected 84 trip photos, got ${timeline.allPhotos.length}`);

  for (const photo of timeline.allPhotos) {
    const absPath = path.join(ROOT, "public", "photos", photo.file);
    assert.ok(fs.existsSync(absPath), `Missing WebP photo asset: ${photo.file}`);
    assert.ok(fs.statSync(absPath).size > 4000, `Suspiciously small WebP asset: ${photo.file}`);
    assert.ok(photo.lat >= 47.0 && photo.lat <= 48.2, `Photo ${photo.id} lat out of Puget Sound: ${photo.lat}`);
    assert.ok(photo.lon >= -123.0 && photo.lon <= -122.3, `Photo ${photo.id} lon out of Puget Sound: ${photo.lon}`);
  }

  // Every voyage day must have at least one underway bucket AND at least one camp/launch card photo
  for (const day of catalog.days) {
    const underway = timeline.underwayBucketsByDay.get(day.id) ?? [];
    const camp = timeline.campPhotosByDay.get(day.id) ?? [];
    assert.ok(underway.length >= 1, `Day ${day.dayNumber} missing underway photo buckets`);
    assert.ok(camp.length >= 1, `Day ${day.dayNumber} missing camp/launch title card photos`);
  }

  // Verify Day 5 Blake Island camp title card has the rich multi-photo collage
  const blakeCamp = timeline.campPhotosByDay.get("2026-07-21") ?? [];
  assert.ok(blakeCamp.length >= 7, `Expected Blake Island camp collage >=7 photos, got ${blakeCamp.length}`);
});
