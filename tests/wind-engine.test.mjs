import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  classifySensorReliability,
  classifyWindTier,
  decodeWindBundle,
  degreesToCardinal,
  sampleFleetWind,
  sampleStationWind,
} from "../public/js/wind-engine.js";

// Intent: verify circular vector interpolation wraps smoothly across 355 <-> 5 deg North instead of sweeping backward through South.
test("sampleStationWind interpolates wind direction across North without wrap glitches", () => {
  const bundle = decodeWindBundle({
    stations: [
      {
        id: "TEST",
        name: "Test Buoy",
        shortName: "Test Buoy",
        kind: "marine",
        lat: 47.66,
        lon: -122.43,
        t0: 1000,
        dt: [0, 600],
        s10: [100, 120],
        g10: [140, 160],
        d: [350, 10],
      },
    ],
  });
  const mid = sampleStationWind(bundle.stations[0], 1300);
  assert.ok(mid, "expected interpolated reading at midpoint");
  assert.ok(mid.fromDeg <= 5 || mid.fromDeg >= 355, `expected near North (0 deg), got ${mid.fromDeg}`);
  assert.ok(Math.abs(mid.flowDeg - 180) <= 5, `expected downwind flow near South (180 deg), got ${mid.flowDeg}`);
  assert.equal(mid.cardinal, "N");
  assert.equal(mid.speedKt, 11.0);
  assert.equal(mid.gustKt, 15.0);
  assert.equal(mid.tier, "moderate");
});

// Intent: verify calm wind readings mark calm=true and classify compass labels/tiers accurately.
test("degreesToCardinal, classifyWindTier, and calm wind handling behave consistently", () => {
  const cases = [
    [0, "N"],
    [90, "E"],
    [180, "S"],
    [270, "W"],
    [337, "NNW"],
    [225, "SW"],
  ];
  for (const [deg, expected] of cases) {
    assert.equal(degreesToCardinal(deg), expected);
  }
  assert.equal(classifyWindTier(0.4), "calm");
  assert.equal(classifyWindTier(5.5), "light");
  assert.equal(classifyWindTier(10.0), "moderate");
  assert.equal(classifyWindTier(14.5), "fresh");
  assert.equal(classifyWindTier(19.0), "strong");

  // Variable wind with non-zero speed but missing direction must report hasDirection=false and VRB
  const varBundle = decodeWindBundle({
    stations: [{ id: "V", name: "Var", lat: 47.2, lon: -122.5, t0: 1000, dt: [0], s10: [25], g10: [0], d: [-1] }],
  });
  const varReading = sampleStationWind(varBundle.stations[0], 1000);
  assert.equal(varReading.calm, false);
  assert.equal(varReading.variable, true);
  assert.equal(varReading.hasDirection, false);
  assert.equal(varReading.cardinal, "VRB");

  assert.equal(classifySensorReliability(2.2).reliability, "local");
  assert.equal(classifySensorReliability(6.5).reliability, "nearby");
  assert.equal(classifySensorReliability(11.0).reliability, "distant");
});

// Intent: verify compiled historical public/data/wind.<hash>.json covers all 7 Salish 100 sailing days with physically valid sensor selection.
test("compiled historical wind bundle decodes cleanly and supplies nearest sensors across all 7 days", () => {
  const catalogPath = path.resolve("public/data/catalog.json");
  const catalog = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
  assert.ok(catalog.windFile, "catalog.json must reference compiled windFile");
  const rawWind = JSON.parse(fs.readFileSync(path.resolve("public/data", catalog.windFile), "utf8"));
  const decoded = decodeWindBundle(rawWind);
  assert.ok(decoded.stations.length >= 6, `expected >=6 Puget Sound stations, got ${decoded.stations.length}`);

  const stopsById = new Map(catalog.stops.map((s) => [s.id, s]));
  for (const day of catalog.days) {
    const midEpoch = Math.round((day.startEpoch + day.endEpoch) / 2);
    const from = stopsById.get(day.fromStop);
    const to = stopsById.get(day.toStop);
    const lat = (from.lat + to.lat) / 2;
    const lon = (from.lon + to.lon) / 2;
    const sample = sampleFleetWind(decoded, midEpoch, lat, lon);
    assert.ok(sample, `missing wind sample on Day ${day.dayNumber}`);
    assert.ok(sample.speedKt >= 0 && sample.speedKt <= 45, `implausible Day ${day.dayNumber} wind: ${sample.speedKt}kt`);
    assert.ok(["local", "nearby", "distant"].includes(sample.reliability), `invalid reliability tier: ${sample.reliability}`);
    assert.ok(sample.distanceNm < 25, `Day ${day.dayNumber} nearest sensor too far: ${sample.stationName} (${sample.distanceNm} nm)`);
  }
});
