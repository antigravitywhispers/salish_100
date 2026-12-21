import test from "node:test";
import assert from "node:assert/strict";
import {
  clampCenterForContainment,
  computeFleetTarget,
  createFollowCameraState,
} from "../public/js/camera-controller.js";

// Intent: verify hard containment guarantees every active rider remains within the viewport safe margin even at high speed.
test("clampCenterForContainment keeps fast-moving riders strictly inside viewport margins", () => {
  const halfLat = 0.05;
  const halfLon = 0.06;
  // Rider already jumped far north of previous camera center (simulating 3600x playback)
  const target = computeFleetTarget([[47.20, -122.80]]);
  const clamped = clampCenterForContainment(47.10, -122.80, target, halfLat, halfLon, 0.74);

  const offsetFromCenter = Math.abs(47.20 - clamped.lat);
  assert.ok(
    offsetFromCenter <= halfLat * 0.74 + 1e-9,
    `rider escaped safe margin: offset=${offsetFromCenter}, max=${halfLat * 0.74}`,
  );
});

// Intent: verify Follow camera zooms out immediately when riders separate, and waits for dwell before zooming back in.
test("createFollowCameraState zooms out immediately and avoids rapid zoom-in pumping", () => {
  const cam = createFollowCameraState();

  // Spread riders require zoom 10 while currently at zoom 12 -> must zoom out immediately
  const zoomedOut = cam.step({
    currentCenter: { lat: 47.3, lon: -122.6 },
    currentZoom: 12,
    viewportHalfLat: 0.04,
    viewportHalfLon: 0.05,
    activePositions: [[47.22, -122.74], [47.34, -122.58]],
    fitZoom: 10.4,
    dtSeconds: 0.016,
    nowMs: 1000,
  });
  assert.equal(zoomedOut.zoom, 10);
  assert.equal(zoomedOut.zoomChanged, true);

  // Tightly grouped riders want zoom 12 -> should NOT pump in after only 200ms
  const earlyTight = cam.step({
    currentCenter: { lat: 47.3, lon: -122.6 },
    currentZoom: 10,
    viewportHalfLat: 0.16,
    viewportHalfLon: 0.2,
    activePositions: [[47.3, -122.6]],
    fitZoom: 12.6,
    dtSeconds: 0.016,
    nowMs: 1200,
  });
  assert.equal(earlyTight.zoom, 10, "should not zoom in before dwell period");

  // After >1100ms dwell -> smoothly steps in by 1 level (10 -> 11)
  const afterDwell = cam.step({
    currentCenter: { lat: 47.3, lon: -122.6 },
    currentZoom: 10,
    viewportHalfLat: 0.16,
    viewportHalfLon: 0.2,
    activePositions: [[47.3, -122.6]],
    fitZoom: 12.6,
    dtSeconds: 0.016,
    nowMs: 2400,
  });
  assert.equal(afterDwell.zoom, 11);
  assert.equal(afterDwell.zoomChanged, true);
});

// Intent: verify 3600x continuous simulation over 60 frames keeps riders strictly inside viewport on every single frame.
test("createFollowCameraState maintains 100% containment over high-speed 3600x trajectory", () => {
  const cam = createFollowCameraState();
  let center = { lat: 47.06, lon: -122.90 };
  let zoom = 11;
  const halfLat = 0.06;
  const halfLon = 0.08;

  for (let frame = 0; frame < 60; frame += 1) {
    // Advance ~1.2 nm north per frame (extreme 3600x surge)
    const r1 = [47.06 + frame * 0.012, -122.90 + frame * 0.002];
    const r2 = [47.055 + frame * 0.011, -122.895 + frame * 0.002];
    const lead = [[r1[0] + 0.015, r1[1]], [r2[0] + 0.015, r2[1]]];
    const res = cam.step({
      currentCenter: center,
      currentZoom: zoom,
      viewportHalfLat: halfLat,
      viewportHalfLon: halfLon,
      activePositions: [r1, r2],
      leadPositions: lead,
      fitZoom: 11.4,
      dtSeconds: 0.016,
      nowMs: frame * 16,
    });
    center = { lat: res.lat, lon: res.lon };
    zoom = res.zoom;
    for (const [lat, lon] of [r1, r2]) {
      assert.ok(Math.abs(lat - center.lat) <= halfLat * 0.8, `frame ${frame}: rider escaped lat viewport!`);
      assert.ok(Math.abs(lon - center.lon) <= halfLon * 0.8, `frame ${frame}: rider escaped lon viewport!`);
    }
  }
});
