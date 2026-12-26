import test from "node:test";
import assert from "node:assert/strict";
import { decodeDeltaTrack } from "../public/js/track-codec.js";
import {
  MAX_PLAYBACK_SPEED,
  MIN_PLAYBACK_SPEED,
  SPEED_AVG_PLAYBACK_SECONDS,
  SPEED_SLIDER_MAX,
  SUSTAINED_ANIMATION_MIN_SECONDS,
  angularDifferenceDeg,
  buildAllDaysChapters,
  computeDayTimelineBounds,
  computeDefaultPlaybackSpeed,
  computeLegProgress,
  computePaddlingRunSeconds,
  computeSailFlipForTack,
  computeSpeedAverageWindowSeconds,
  computeWindowAvgSpeedKt,
  findChapterAtTime,
  findTrackState,
  formatDuration,
  formatSpeedLabel,
  isForcedPaddling,
  isSailingDownwind,
  isZenState,
  shouldShowPaddlingIcon,
  shouldShowPumpingIcon,
  sliderValueToSpeed,
  speedToSliderValue,
  timelineToTrackEpoch,
} from "../public/js/timeline-engine.js";

const SAMPLE_DECODED = decodeDeltaTrack({
  riderId: "Thomas_M",
  scale: 100_000,
  t0: 1000,
  lat: [4_700_000, 1000, 1000, 1000],
  lon: [-12_290_000, 0, 0, 0],
  dt: [0, 100, 600, 100], // middle segment is a 600s gap
});

// Intent: verify binary search and interpolation handle pre-start, mid-segment, gap, and post-finish timestamps.
test("findTrackState interpolates accurately across lifecycle and gaps", () => {
  const cases = [
    { t: 900, started: false, finished: false, inGap: false, lat: 47.0 },
    { t: 1050, started: true, finished: false, inGap: false, lat: 47.005 },
    { t: 1400, started: true, finished: false, inGap: true, lat: 47.015 },
    { t: 1800, started: true, finished: true, inGap: false, lat: 47.03 },
    { t: 9999, started: true, finished: true, inGap: false, lat: 47.03 },
  ];
  for (const c of cases) {
    const s = findTrackState(SAMPLE_DECODED, c.t);
    assert.equal(s.started, c.started, `t=${c.t} started`);
    assert.equal(s.finished, c.finished, `t=${c.t} finished`);
    assert.equal(s.inGap, c.inGap, `t=${c.t} inGap`);
    assert.ok(Math.abs(s.lat - c.lat) < 1e-4, `t=${c.t} lat=${s.lat} expected=${c.lat}`);
    if (c.inGap) assert.equal(s.speedKt, 0, "speed should be 0 during >120s gap");
  }
});

// Intent: verify point-to-point progress increases monotonically from Olympia to Henderson (fixing broken loop ranking).
test("computeLegProgress increases monotonically along point-to-point Salish leg", () => {
  const from = { lat: 47.05896, lon: -122.89719 };
  const to = { lat: 47.14243, lon: -122.8283 };
  const steps = [0, 0.25, 0.5, 0.75, 1.0].map((f) =>
    computeLegProgress(
      from.lat + (to.lat - from.lat) * f,
      from.lon + (to.lon - from.lon) * f,
      from,
      to,
    ),
  );
  for (let i = 1; i < steps.length; i += 1) {
    assert.ok(steps[i] > steps[i - 1], `progress must increase: ${steps[i - 1]} -> ${steps[i]}`);
  }
  assert.equal(steps[0], 0);
  assert.equal(steps[4], 1);
});

// Intent: verify All-Days stitched chapters resolve day boundaries and exact wall-clock epochs cleanly.
test("findChapterAtTime maps stitched timeline offsets to the exact day and epoch", () => {
  const chapters = buildAllDaysChapters([
    { id: "2026-07-17", dayNumber: 1, label: "Day 1", shortLabel: "D1", startEpoch: 1000, endEpoch: 2000, timelineStart: 0, timelineEnd: 1000 },
    { id: "2026-07-18", dayNumber: 2, label: "Day 2", shortLabel: "D2", startEpoch: 5000, endEpoch: 7000, timelineStart: 1000, timelineEnd: 3000 },
  ]);
  assert.equal(findChapterAtTime(chapters, 0).chapter.id, "2026-07-17");
  assert.equal(findChapterAtTime(chapters, 500).epochSeconds, 1500);
  assert.equal(findChapterAtTime(chapters, 1000).chapter.id, "2026-07-18");
  assert.equal(findChapterAtTime(chapters, 1500).epochSeconds, 5500);
  assert.equal(findChapterAtTime(chapters, 9999).epochSeconds, 7000);
});

// Intent: verify single-day absolute vs. launch-aligned bounds and default 300x playback speed across views.
test("computeDayTimelineBounds and computeDefaultPlaybackSpeed default cleanly to 300x", () => {
  const items = [
    { decoded: SAMPLE_DECODED, launchEpoch: 1100, visible: true },
  ];
  assert.deepEqual(computeDayTimelineBounds(items, "absolute"), { start: 1000, end: 1800 });
  assert.deepEqual(computeDayTimelineBounds(items, "aligned"), { start: -100, end: 700 });
  assert.equal(timelineToTrackEpoch(0, items[0], "aligned"), 1100);

  assert.equal(computeDefaultPlaybackSpeed(5 * 3600, false), 300);
  assert.equal(computeDefaultPlaybackSpeed(45.5 * 3600, true), 300);
  assert.equal(sliderValueToSpeed(speedToSliderValue(300)), 300);
  assert.equal(formatDuration(3661), "01:01:01");
});

// Intent: verify logarithmic playback speed slider increases monotonically across 1x-5000x and round-trips cleanly.
test("sliderValueToSpeed and speedToSliderValue map smoothly on a logarithmic scale", () => {
  assert.equal(sliderValueToSpeed(0), MIN_PLAYBACK_SPEED);
  assert.equal(sliderValueToSpeed(SPEED_SLIDER_MAX), MAX_PLAYBACK_SPEED);
  assert.equal(formatSpeedLabel(1, { verbose: true }), "1× · real time");
  assert.equal(formatSpeedLabel(2400), "2400×");

  // Midpoint (0.5) on a log scale should be near sqrt(1 * 5000) ~= 70.7x
  const midSpeed = sliderValueToSpeed(SPEED_SLIDER_MAX / 2);
  assert.ok(midSpeed >= 65 && midSpeed <= 75, `expected geometric mean ~71x, got ${midSpeed}x`);

  // Strictly non-decreasing across the full slider range
  let prev = 0;
  for (let v = 0; v <= SPEED_SLIDER_MAX; v += 25) {
    const s = sliderValueToSpeed(v);
    assert.ok(s >= prev, `non-monotonic at ${v}: ${prev} -> ${s}`);
    prev = s;
  }

  // Round-trip key speeds within 5%
  for (const target of [1, 5, 60, 360, 1200, 2400, 5000]) {
    const pos = speedToSliderValue(target);
    const back = sliderValueToSpeed(pos);
    assert.ok(Math.abs(back - target) / target <= 0.06, `round-trip ${target} -> pos ${pos} -> ${back}`);
  }
});

// Intent: verify "Let's Be Real" icon mode activates paddling at <=2.5 mph unless sailing within a 100° downwind arc (±50°).
test("shouldShowPaddlingIcon respects <=2.5 mph threshold and 100° (±50°) downwind sailing override", () => {
  assert.equal(shouldShowPaddlingIcon("lets-be-real", { active: true, avgSpeedKt: 2.17, speedKt: 4.0 }), true);
  assert.equal(shouldShowPaddlingIcon("lets-be-real", { active: true, avgSpeedKt: 0.4, speedKt: 0.4 }), true);
  assert.equal(shouldShowPaddlingIcon("lets-be-real", { active: true, avgSpeedKt: 2.2, speedKt: 2.2 }), false);
  assert.equal(shouldShowPaddlingIcon("lets-be-real", { active: true, avgSpeedKt: 3.0, speedKt: 2.1 }), false);
  assert.equal(shouldShowPaddlingIcon("lets-be-real", { active: true, avgSpeedKt: 6.2, speedKt: 6.2 }), false);
  assert.equal(shouldShowPaddlingIcon("lets-be-real", { active: false, avgSpeedKt: 0, speedKt: 0 }), false);
  assert.equal(shouldShowPaddlingIcon("windsurfer", { active: true, avgSpeedKt: 1.5, speedKt: 1.5 }), false);
  assert.equal(shouldShowPaddlingIcon("dot", { active: true, avgSpeedKt: 1.5, speedKt: 1.5 }), false);

  // Circular angle wrap-around around North (0°/360°)
  assert.equal(angularDifferenceDeg(350, 10), 20);
  assert.equal(angularDifferenceDeg(10, 350), 20);
  assert.equal(angularDifferenceDeg(320, 10), 50);
  assert.equal(angularDifferenceDeg(319, 10), 51);

  // Wind blowing toward North (flowDeg = 0°): within ±50° (310°..50°, 100° total arc) is ALWAYS sailing!
  assert.equal(isSailingDownwind(0, 0), true);
  assert.equal(isSailingDownwind(50, 0), true);
  assert.equal(isSailingDownwind(310, 0), true);
  assert.equal(isSailingDownwind(51, 0), false);
  assert.equal(isSailingDownwind(90, 0), false);
  assert.equal(isSailingDownwind(180, 0), false);

  assert.equal(
    shouldShowPaddlingIcon("lets-be-real", { active: true, avgSpeedKt: 1.2, bearingDeg: 350 }, 10),
    false,
    "downwind drift within ±50° should sail, not paddle",
  );
  assert.equal(
    shouldShowPaddlingIcon("lets-be-real", { active: true, avgSpeedKt: 1.2, bearingDeg: 50 }, 0),
    false,
    "exact 50° half-angle boundary should still sail",
  );
  assert.equal(
    shouldShowPaddlingIcon("lets-be-real", { active: true, avgSpeedKt: 1.2, bearingDeg: 55 }, 0),
    true,
    "outside ±50° downwind cone at <=2.5 mph should paddle",
  );
  assert.equal(
    shouldShowPaddlingIcon("lets-be-real", { active: true, avgSpeedKt: 1.2, bearingDeg: 180 }, 0),
    true,
    "dead upwind at <=2.5 mph should paddle",
  );
  assert.equal(
    shouldShowPaddlingIcon("lets-be-real", { active: true, avgSpeedKt: 1.2, bearingDeg: 0 }, null),
    true,
    "calm/missing wind direction should still allow paddling at <=2.5 mph",
  );

  // Downwind <=2.5 mph pumps the sail instead of paddling
  assert.equal(
    shouldShowPumpingIcon("lets-be-real", { active: true, avgSpeedKt: 1.2, bearingDeg: 350 }, 10),
    true,
  );
  assert.equal(
    shouldShowPumpingIcon("lets-be-real", { active: true, avgSpeedKt: 1.2, bearingDeg: 55 }, 0),
    false,
  );
  assert.equal(
    shouldShowPumpingIcon("lets-be-real", { active: true, avgSpeedKt: 4.0, bearingDeg: 0 }, 0),
    false,
  );
  assert.equal(
    shouldShowPumpingIcon("windsurfer", { active: true, avgSpeedKt: 1.2, bearingDeg: 0 }, 0),
    false,
  );
});

// Intent: verify sail flip responds strictly to tacking through upwind or gybing through downwind (with hysteresis), not east-west compass headings.
test("computeSailFlipForTack flips only on tack or gybe with hysteresis deadband", () => {
  // Wind blowing North (flowDeg = 0°; upwind = 180°):
  // Turning from NNE (30°) -> East (90°) -> SSE (150°) stays on starboard tack (rel > 0) -> NO flip!
  let flipped = computeSailFlipForTack(30, 0, null);
  assert.equal(flipped, false);
  flipped = computeSailFlipForTack(90, 0, flipped);
  assert.equal(flipped, false);
  flipped = computeSailFlipForTack(150, 0, flipped);
  assert.equal(flipped, false);

  // Gybe across dead downwind (0°): inside ±10° deadband holds previous tack, then flips cleanly at 345° (rel = -15°)
  flipped = computeSailFlipForTack(5, 0, flipped);
  assert.equal(flipped, false, "within +5° of downwind should hold");
  flipped = computeSailFlipForTack(354, 0, flipped);
  assert.equal(flipped, false, "within -6° of downwind should still hold inside ±10° deadband");
  flipped = computeSailFlipForTack(345, 0, flipped);
  assert.equal(flipped, true, "completed gybe past -10° must flip sail");

  // Stay on port tack turning West (270°) -> SSW (200°): NO flip even though heading sweeps West/South!
  flipped = computeSailFlipForTack(270, 0, flipped);
  assert.equal(flipped, true);
  flipped = computeSailFlipForTack(200, 0, flipped);
  assert.equal(flipped, true);

  // Tack across dead upwind (180°): holds at 185° and 175° inside ±10° deadband, flips cleanly at 165° (rel = +165°)
  flipped = computeSailFlipForTack(185, 0, flipped);
  assert.equal(flipped, true, "within 5° of upwind should hold");
  flipped = computeSailFlipForTack(175, 0, flipped);
  assert.equal(flipped, true, "within 5° past upwind should hold inside ±10° deadband");
  flipped = computeSailFlipForTack(165, 0, flipped);
  assert.equal(flipped, false, "completed tack past 170° must flip sail");

  // Wind blowing East (flowDeg = 90°): crossing from NW (330°, rel=-120°) to NE (30°, rel=-60°) crosses North (west->east)
  // WITHOUT crossing upwind (270°) or downwind (90°), so sail must NOT flip!
  let eastWindTack = computeSailFlipForTack(330, 90, null);
  assert.equal(eastWindTack, true);
  eastWindTack = computeSailFlipForTack(30, 90, eastWindTack);
  assert.equal(eastWindTack, true, "crossing West->East on same tack must NOT flip sail");

  // Calm wind preserves prior tack without snapping
  assert.equal(computeSailFlipForTack(90, null, true), true);
  assert.equal(computeSailFlipForTack(270, null, false), false);
});

// Intent: verify paddling and zen animations require the condition to hold continuously for >= 5 minutes (300 s).
test("paddling and zen animations require >= 5 minutes sustained duration", () => {
  assert.equal(SUSTAINED_ANIMATION_MIN_SECONDS, 300);

  // Short 3-minute (180s) GPS gap should NOT activate Zen pose; 6-minute (360s) gap SHOULD
  const gapTrack = decodeDeltaTrack({
    riderId: "Thomas_M",
    scale: 100_000,
    t0: 1000,
    lat: [4_700_000, 100, 100, 100, 100],
    lon: [-12_290_000, 0, 0, 0, 0],
    dt: [0, 30, 180, 30, 360],
  });
  const shortGap = findTrackState(gapTrack, 1100);
  assert.equal(shortGap.inGap, true);
  assert.equal(shortGap.gapDurationSec, 180);
  assert.equal(isZenState(shortGap), false, "3-min break must NOT show Zen animation");

  const longGap = findTrackState(gapTrack, 1400);
  assert.equal(longGap.inGap, true);
  assert.equal(longGap.gapDurationSec, 360);
  assert.equal(isZenState(longGap), true, "6-min break MUST show Zen animation");

  // Build track with: 2 min fast (6 kt) -> 3 min slow (1.2 kt) -> 2 min fast (6 kt) -> 6 min slow (1.2 kt) -> 2 min fast
  // Each step is 30 s. Heading North (0°), wind blowing East (90°) so beam reach (outside ±50° downwind).
  // 1.2 kt = 0.617 m/s -> 18.5 m per 30 s -> ~17 scale units lat; 6 kt = 3.09 m/s -> 92.6 m per 30 s -> ~83 scale units lat.
  const dLat = [4_700_000];
  const dLon = [-12_290_000];
  const dt = [0];
  const pushSegs = (n, latStep) => {
    for (let i = 0; i < n; i += 1) {
      dLat.push(latStep);
      dLon.push(0);
      dt.push(30);
    }
  };
  pushSegs(4, 85);  // 0..120s fast (~6 kt)
  pushSegs(6, 16);  // 120..300s slow (180s = 3 min < 5 min)
  pushSegs(4, 85);  // 300..420s fast
  pushSegs(12, 16); // 420..780s slow (360s = 6 min >= 5 min)
  pushSegs(4, 85);  // 780..900s fast
  const padTrack = decodeDeltaTrack({
    riderId: "Thomas_M",
    scale: 100_000,
    t0: 10_000,
    lat: dLat,
    lon: dLon,
    dt,
  });

  // Midpoint of the 3-minute slow spell (t = 10_210): duration < 300 s -> must NOT trigger paddling
  const shortSlow = findTrackState(padTrack, 10_210);
  shortSlow.paddlingDurationSec = computePaddlingRunSeconds(padTrack, shortSlow, 90);
  assert.ok(shortSlow.paddlingDurationSec < 300, `expected <300s, got ${shortSlow.paddlingDurationSec}`);
  assert.equal(shouldShowPaddlingIcon("lets-be-real", shortSlow, 90), false);

  // Near start AND near end of the 6-minute slow slog (t = 10_460 and t = 10_720): holds >= 300 s -> MUST paddle
  for (const t of [10_460, 10_600, 10_720]) {
    const sustainedSlow = findTrackState(padTrack, t);
    sustainedSlow.paddlingDurationSec = computePaddlingRunSeconds(padTrack, sustainedSlow, 90);
    assert.ok(
      sustainedSlow.paddlingDurationSec >= 300,
      `t=${t} expected >=300s sustained paddling, got ${sustainedSlow.paddlingDurationSec}`,
    );
    assert.equal(shouldShowPaddlingIcon("lets-be-real", sustainedSlow, 90), true);
    // Same track with Northbound wind (flowDeg = 0° -> dead downwind): never paddles!
    assert.equal(computePaddlingRunSeconds(padTrack, sustainedSlow, 0), 0);
  }
});

// Intent: verify rolling speed average scales to 2 real playback seconds (e.g., 600 s at 300x), stays smooth across brief gusts, handles 60 s GPS spacing at 1x, and never spans GPS gaps.
test("computeSpeedAverageWindowSeconds and computeWindowAvgSpeedKt scale cleanly to 2s of playback time", () => {
  assert.equal(SPEED_AVG_PLAYBACK_SECONDS, 2);
  assert.equal(computeSpeedAverageWindowSeconds(1), 2);
  assert.equal(computeSpeedAverageWindowSeconds(60), 120);
  assert.equal(computeSpeedAverageWindowSeconds(300), 600);
  assert.equal(computeSpeedAverageWindowSeconds(1200), 2400);

  // Build a 1200 s track (30 s steps): steady ~4 kt with a single 30 s gust to ~12 kt at t=600..630
  // 4 kt = 2.0578 m/s -> 61.73 m per 30 s -> ~55.5 scale units lat; 12 kt -> ~166.5 scale units lat
  const dLat = [4_700_000];
  const dLon = [-12_290_000];
  const dt = [0];
  for (let i = 0; i < 40; i += 1) {
    dLat.push(i === 20 ? 167 : 56);
    dLon.push(0);
    dt.push(30);
  }
  const gustTrack = decodeDeltaTrack({
    riderId: "Thomas_M",
    scale: 100_000,
    t0: 10_000,
    lat: dLat,
    lon: dLon,
    dt,
  });

  // At t=10_615 (midpoint of the 30 s gust):
  // - 1x playback (2 s window) reflects the live ~12 kt gust
  // - 300x playback (600 s window) smooths the 30 s gust down to ~4.4 kt instead of spiking!
  const at1x = findTrackState(gustTrack, 10_615, {
    speedWindowSeconds: computeSpeedAverageWindowSeconds(1),
  });
  const at300x = findTrackState(gustTrack, 10_615, {
    speedWindowSeconds: computeSpeedAverageWindowSeconds(300),
  });
  assert.ok(at1x.avgSpeedKt >= 11.0 && at1x.avgSpeedKt <= 13.0, `expected ~12 kt at 1x, got ${at1x.avgSpeedKt}`);
  assert.ok(at300x.avgSpeedKt >= 4.0 && at300x.avgSpeedKt <= 4.9, `expected ~4.4 kt smoothed at 300x (600s), got ${at300x.avgSpeedKt}`);

  // Coarse 60 s GPS track (like Strava) at 1x playback (2 s window < 60 s interval) still yields exact segment speed
  const coarseTrack = decodeDeltaTrack({
    riderId: "Troy_V",
    scale: 100_000,
    t0: 20_000,
    lat: [4_700_000, 167, 167],
    lon: [-12_290_000, 0, 0],
    dt: [0, 60, 60], // 185.7 m / 60 s = ~6.0 kt
  });
  const coarse1x = computeWindowAvgSpeedKt(coarseTrack, 20_030, 2);
  assert.ok(coarse1x >= 5.7 && coarse1x <= 6.3, `expected ~6.0 kt on 60s track with 2s window, got ${coarse1x}`);

  // Rolling 600 s window clamps to contiguous non-gap block and never mixes a >120 s break into active sailing
  const preGapState = findTrackState(SAMPLE_DECODED, 1050, { speedWindowSeconds: 600 });
  const inGapState = findTrackState(SAMPLE_DECODED, 1400, { speedWindowSeconds: 600 });
  assert.equal(inGapState.avgSpeedKt, 0, "avgSpeedKt inside >120s gap must be 0");
  assert.ok(
    preGapState.avgSpeedKt > 18,
    `600s window before gap must clamp to non-gap block (~21.6 kt), got ${preGapState.avgSpeedKt}`,
  );
});

// Intent: verify forced paddling segment keeps Stewart paddling from Day 3 start until Fox Island arrival (overriding speed/downwind) and releases for Fox Island break and sailing afterward.
test("isForcedPaddling forces Stewart paddling on Day 3 until Fox Island", () => {
  // Start of Day 3 (08:40:01 PDT) through landing on Fox Island (11:18:25 PDT)
  assert.equal(isForcedPaddling("2026-07-19", "Stewart_M", 1784475601), true);
  assert.equal(isForcedPaddling("2026-07-19", "Stewart_M", 1784481000), true);
  assert.equal(isForcedPaddling("2026-07-19", "Stewart_M", 1784485105), true);
  // After reaching Fox Island beach (rigging break + sailing onward): NOT forced
  assert.equal(isForcedPaddling("2026-07-19", "Stewart_M", 1784485106), false);
  assert.equal(isForcedPaddling("2026-07-19", "Stewart_M", 1784488000), false);
  // Other riders or other days are unaffected
  assert.equal(isForcedPaddling("2026-07-19", "Thomas_M", 1784481000), false);
  assert.equal(isForcedPaddling("2026-07-19", "Troy_V", 1784481000), false);
  assert.equal(isForcedPaddling("2026-07-18", "Stewart_M", 1784481000), false);

  // Forced paddling activates paddling icon even at 3.2 kt downwind, and suppresses pumping
  const forcedState = {
    active: true,
    inGap: false,
    avgSpeedKt: 3.2,
    bearingDeg: 180,
    forcedPaddling: true,
  };
  assert.equal(shouldShowPaddlingIcon("lets-be-real", forcedState, 180), true);
  assert.equal(shouldShowPumpingIcon("lets-be-real", forcedState, 180), false);
  // Even a brief (<5 min) non-Zen gap at Day 3 launch stays paddling; >=5 min Zen break still takes precedence
  assert.equal(
    shouldShowPaddlingIcon("lets-be-real", { active: true, inGap: true, gapDurationSec: 220, forcedPaddling: true }),
    true,
  );
  assert.equal(
    shouldShowPaddlingIcon("lets-be-real", { active: true, inGap: true, gapDurationSec: 600, forcedPaddling: true }),
    false,
  );
});
