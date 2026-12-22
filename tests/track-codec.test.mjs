import test from "node:test";
import assert from "node:assert/strict";
import {
  METERS_PER_NM,
  bearingDegrees,
  classifyHeartRateZone,
  decodeDeltaTrack,
  desaturateHex,
  distanceMeters,
} from "../public/js/track-codec.js";

// Intent: verify Haversine distance matches known Puget Sound leg spans within 1%.
test("distanceMeters matches known Olympia-to-Port Townsend geodesic distance", () => {
  const cases = [
    { name: "zero distance", a: [47.05896, -122.89719], b: [47.05896, -122.89719], minM: 0, maxM: 0.01 },
    { name: "1 degree latitude (~111.2 km)", a: [47.0, -122.5], b: [48.0, -122.5], minM: 111_000, maxM: 111_400 },
    { name: "Olympia to Port Townsend (~116 km crow-flies)", a: [47.05896, -122.89719], b: [48.10516, -122.77984], minM: 115_000, maxM: 118_000 },
  ];
  for (const c of cases) {
    const got = distanceMeters(c.a[0], c.a[1], c.b[0], c.b[1]);
    assert.ok(got >= c.minM && got <= c.maxM, `${c.name}: got ${got}m`);
  }
});

// Intent: verify compass bearings align with cardinal directions across all four quadrants.
test("bearingDegrees computes accurate cardinal bearings", () => {
  const cases = [
    { name: "due North", to: [48.0, -122.5], expected: 0 },
    { name: "due East", to: [47.0, -121.5], expected: 90 },
    { name: "due South", to: [46.0, -122.5], expected: 180 },
    { name: "due West", to: [47.0, -123.5], expected: 270 },
  ];
  for (const c of cases) {
    const got = bearingDegrees(47.0, -122.5, c.to[0], c.to[1]);
    const diff = Math.min(Math.abs(got - c.expected), 360 - Math.abs(got - c.expected));
    assert.ok(diff < 1.5, `${c.name}: expected ~${c.expected}, got ${got}`);
  }
});

// Intent: verify delta-encoded tracks decode accurately into monotonic cumulative distance, timestamps, and speeds.
test("decodeDeltaTrack reconstructs coordinates, timestamps, and gap-zeroed speeds", () => {
  const raw = {
    riderId: "Thomas_M",
    scale: 100_000,
    t0: 1_784_311_790,
    lat: [4_705_896, 100, 100, 5],
    lon: [-12_289_719, 0, 0, 0],
    dt: [0, 30, 30, 600], // Last step is a 10-minute beach stop (>120s gap)
  };
  const decoded = decodeDeltaTrack(raw);
  assert.equal(decoded.count, 4);
  assert.equal(decoded.riderId, "Thomas_M");
  assert.ok(Math.abs(decoded.lats[0] - 47.05896) < 1e-6);
  assert.ok(Math.abs(decoded.lats[2] - 47.06096) < 1e-6);
  assert.equal(decoded.times[0], 1_784_311_790);
  assert.equal(decoded.times[3], 1_784_311_790 + 660);
  assert.ok(decoded.cumDistM[2] > 200 && decoded.cumDistM[2] < 240);
  assert.ok(decoded.totalDistanceNm > 200 / METERS_PER_NM);
  assert.ok(decoded.speedsKt[1] > 5 && decoded.speedsKt[1] < 10);
  assert.ok(decoded.avgSpeedsKt[1] > 5 && decoded.avgSpeedsKt[1] < 10);
  assert.equal(decoded.speedsKt[3], 0, "Stationary >120s gap should zero out speed");
  assert.equal(decoded.hasHr, false);
});

// Intent: verify optional heart-rate arrays decode cleanly and classify endurance BPM zones accurately.
test("decodeDeltaTrack decodes optional heart-rate BPM and classifies zones", () => {
  const raw = {
    riderId: "Thomas_M",
    scale: 100_000,
    t0: 1_784_311_790,
    lat: [4_705_896, 50, 50],
    lon: [-12_289_719, 0, 0],
    dt: [0, 20, 20],
    hr: [108, 136, 999],
  };
  const decoded = decodeDeltaTrack(raw);
  assert.equal(decoded.hasHr, true);
  assert.equal(decoded.heartRates[0], 108);
  assert.equal(decoded.heartRates[1], 136);
  assert.equal(decoded.heartRates[2], 0, "out-of-range BPM should be sanitized to 0");
  assert.equal(classifyHeartRateZone(102).zone, "easy");
  assert.equal(classifyHeartRateZone(122).zone, "aerobic");
  assert.equal(classifyHeartRateZone(140).zone, "tempo");
  assert.equal(classifyHeartRateZone(158).zone, "threshold");
  assert.equal(classifyHeartRateZone(175).zone, "peak");
  assert.equal(classifyHeartRateZone(null).zone, "none");
});

// Intent: verify desaturateHex lowers color saturation cleanly while preserving valid 6-digit hex formatting.
test("desaturateHex reduces saturation without losing color channel ordering", () => {
  const cyan = "#38d9ff";
  const mutedCyan = desaturateHex(cyan, 0.58);
  assert.match(mutedCyan, /^#[0-9a-f]{6}$/);
  assert.notEqual(mutedCyan, cyan);
  const r = Number.parseInt(mutedCyan.slice(1, 3), 16);
  const b = Number.parseInt(mutedCyan.slice(5, 7), 16);
  assert.ok(b > r, "muted cyan should still lean cooler/bluer than red");
  assert.equal(desaturateHex(cyan, 0), cyan);

  const gray = desaturateHex("#ff6b35", 1);
  assert.equal(gray.slice(1, 3), gray.slice(3, 5));
  assert.equal(gray.slice(3, 5), gray.slice(5, 7));
});

// Intent: verify malformed delta track bundles fail fast with descriptive errors.
test("decodeDeltaTrack rejects invalid or mismatched track arrays", () => {
  const invalidInputs = [
    null,
    { scale: 100_000, t0: 0, lat: [1], lon: [1], dt: [0] },
    { scale: 100_000, t0: 0, lat: [1, 2], lon: [1], dt: [0, 1] },
    { scale: 100_000, t0: Number.NaN, lat: [1, 2], lon: [1, 2], dt: [0, 1] },
  ];
  for (const bad of invalidInputs) {
    assert.throws(() => decodeDeltaTrack(bad));
  }
});
