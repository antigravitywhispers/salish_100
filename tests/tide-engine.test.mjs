import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  classifyCurrentTier,
  decodeTideBundle,
  sampleFleetCurrent,
  sampleStationCurrent,
} from "../public/js/tide-engine.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const SAMPLE_RAW = {
  schemaVersion: 1,
  stations: [
    {
      id: "PUG_SOUTH",
      name: "South Narrows",
      shortName: "South Narrows",
      source: "NOAA CO-OPS",
      lat: 47.27,
      lon: -122.55,
      depthFt: 23,
      floodDir: 198,
      ebbDir: 40,
      t0: 10_000,
      stepSec: 1800,
      // +2.4 kt flood -> 0.0 slack -> -3.2 kt ripping ebb
      v10: [24, 0, -32],
    },
    {
      id: "PUG_NORTH",
      name: "North Canal",
      shortName: "North Canal",
      source: "NOAA CO-OPS",
      lat: 48.03,
      lon: -122.73,
      depthFt: 5,
      floodDir: 140,
      ebbDir: 323,
      t0: 10_000,
      stepSec: 1800,
      v10: [-15, -5, 18],
    },
  ],
};

// Intent: verify harmonic current decoder and linear interpolator accurately classify Flood (Inflow), Slack, and Ebb (Outflow) with exact compass headings.
test("decodeTideBundle and sampleStationCurrent resolve flood, slack, ebb, and bounds cleanly", () => {
  const bundle = decodeTideBundle(SAMPLE_RAW);
  assert.equal(bundle.stations.length, 2);
  const st = bundle.stations[0];

  const flood = sampleStationCurrent(st, 10_000);
  assert.equal(flood.phase, "flood");
  assert.equal(flood.phaseLabel, "Flood");
  assert.equal(flood.flowLabel, "Inflow");
  assert.equal(flood.speedKt, 2.4);
  assert.equal(flood.signedKt, 2.4);
  assert.equal(flood.flowDeg, 198);
  assert.equal(flood.cardinal, "SSW");
  assert.equal(flood.tier, "strong");

  // Halfway between +2.4 and 0.0 -> +1.2 kt flood
  const midFlood = sampleStationCurrent(st, 10_900);
  assert.equal(midFlood.phase, "flood");
  assert.equal(midFlood.speedKt, 1.2);
  assert.equal(midFlood.tier, "moderate");

  // Slack turn at t = 11_800 (0.0 kt)
  const slack = sampleStationCurrent(st, 11_800);
  assert.equal(slack.phase, "slack");
  assert.equal(slack.phaseLabel, "Slack");
  assert.equal(slack.hasDirection, false);
  assert.equal(slack.cardinal, "Slack");
  assert.equal(slack.tier, "slack");

  // Peak ebb at t = 13_600 (-3.2 kt toward 40 deg NE)
  const ebb = sampleStationCurrent(st, 13_600);
  assert.equal(ebb.phase, "ebb");
  assert.equal(ebb.phaseLabel, "Ebb");
  assert.equal(ebb.flowLabel, "Outflow");
  assert.equal(ebb.speedKt, 3.2);
  assert.equal(ebb.signedKt, -3.2);
  assert.equal(ebb.flowDeg, 40);
  assert.equal(ebb.cardinal, "NE");
  assert.equal(ebb.tier, "ripping");

  // Far outside time window returns null
  assert.equal(sampleStationCurrent(st, 1_000), null);
  assert.equal(sampleStationCurrent(st, 30_000), null);
  assert.equal(classifyCurrentTier(0.1), "slack");
  assert.equal(classifyCurrentTier(0.5), "light");
});

// Intent: verify sampleFleetCurrent always picks the strictly closest NOAA current station and tags proximity reliability.
test("sampleFleetCurrent selects strictly closest tidal station and reliability tier", () => {
  const bundle = decodeTideBundle(SAMPLE_RAW);
  const nearSouth = sampleFleetCurrent(bundle, 10_000, 47.28, -122.54);
  assert.equal(nearSouth.stationId, "PUG_SOUTH");
  assert.equal(nearSouth.reliability, "local");
  assert.ok(nearSouth.distanceNm < 2.0);

  const nearNorth = sampleFleetCurrent(bundle, 10_000, 48.04, -122.74);
  assert.equal(nearNorth.stationId, "PUG_NORTH");
  assert.equal(nearNorth.phase, "ebb");
  assert.equal(nearNorth.cardinal, "NW");
  assert.equal(nearNorth.reliability, "local");
});

// Intent: verify the real compiled public/data/tides.<hash>.json covers all 7 Salish 100 days with valid NOAA harmonic currents.
test("compiled public/data/tides bundle provides local coverage across all 7 Salish 100 voyage days", () => {
  const catalog = JSON.parse(
    fs.readFileSync(path.join(ROOT, "public", "data", "catalog.json"), "utf8"),
  );
  assert.ok(catalog.tidesFile, "catalog.json must declare tidesFile");
  const rawTides = JSON.parse(
    fs.readFileSync(path.join(ROOT, "public", "data", catalog.tidesFile), "utf8"),
  );
  const bundle = decodeTideBundle(rawTides);
  assert.ok(bundle.stations.length >= 15, `expected >=15 NOAA tide stations, got ${bundle.stations.length}`);

  for (const day of catalog.days) {
    const midEpoch = Math.round((day.startEpoch + day.endEpoch) / 2);
    const midLat = (day.bounds[0][0] + day.bounds[1][0]) / 2;
    const midLon = (day.bounds[0][1] + day.bounds[1][1]) / 2;
    const reading = sampleFleetCurrent(bundle, midEpoch, midLat, midLon);
    assert.ok(reading, `Day ${day.dayNumber} missing tidal current reading`);
    assert.ok(
      reading.distanceNm <= 8.0,
      `Day ${day.dayNumber} nearest tide station ${reading.stationName} too far: ${reading.distanceNm} nm`,
    );
    assert.ok(
      ["flood", "ebb", "slack"].includes(reading.phase),
      `Day ${day.dayNumber} invalid phase ${reading.phase}`,
    );
  }

  // Verify Tacoma Narrows (PUG1527) exhibits real strong Puget Sound current (>3 kt peak)
  const narrows = bundle.stations.find((s) => s.id === "PUG1527");
  assert.ok(narrows, "Tacoma Narrows PUG1527 must be in compiled tides bundle");
  const peakNarrows = Math.max(...Array.from(narrows.velocitiesKt, (v) => Math.abs(v)));
  assert.ok(peakNarrows >= 4.0, `Expected Tacoma Narrows peak >=4 kt, got ${peakNarrows}`);
});
