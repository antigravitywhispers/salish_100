import test from "node:test";
import assert from "node:assert/strict";
import {
  clampCenterForContainment,
  computeFleetTarget,
  computeSafeViewportInsets,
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

// Intent: verify Follow camera glides zoom smoothly with bounded acceleration, avoids premature zoom-out, and waits before zooming in.
test("createFollowCameraState glides zoom smoothly and avoids premature zoom-out or pumping", () => {
  const cam = createFollowCameraState();

  // Riders occupying only 44% of viewport span (well away from screen edges) must NOT trigger zoom-out
  const comfortable = cam.step({
    currentCenter: { lat: 47.6, lon: -122.48 },
    currentZoom: 12.2,
    viewportHalfLat: 0.05,
    viewportHalfLon: 0.14,
    activePositions: [[47.578, -122.48], [47.622, -122.48]],
    fitZoom: 11.7,
    dtSeconds: 0.016,
    nowMs: 500,
  });
  assert.equal(comfortable.zoom, 12.2, "should not zoom out when sailors are well inside viewport");

  // Spread riders exceeding 62% of viewport height while wanting zoom 10.4 -> accelerates smoothly out without lurching
  const zoomedOut = cam.step({
    currentCenter: { lat: 47.3, lon: -122.6 },
    currentZoom: 12.0,
    viewportHalfLat: 0.08,
    viewportHalfLon: 0.1,
    activePositions: [[47.245, -122.65], [47.355, -122.55]],
    fitZoom: 10.4,
    dtSeconds: 0.016,
    nowMs: 1000,
  });
  assert.ok(zoomedOut.zoom < 12.0 && zoomedOut.zoom > 11.95, `expected gentle initial accel out, got ${zoomedOut.zoom}`);
  assert.equal(zoomedOut.zoomChanged, true);

  // Tightly grouped riders want zoom 12.3 -> should NOT pump in after only 200ms
  const earlyTight = cam.step({
    currentCenter: { lat: 47.3, lon: -122.6 },
    currentZoom: 10.0,
    viewportHalfLat: 0.16,
    viewportHalfLon: 0.2,
    activePositions: [[47.3, -122.6]],
    fitZoom: 12.3,
    dtSeconds: 0.016,
    nowMs: 1200,
  });
  assert.equal(earlyTight.zoom, 10.0, "should not zoom in before dwell period");

  // After >1400ms dwell -> glides smoothly upward with bounded velocity
  const afterDwell = cam.step({
    currentCenter: { lat: 47.3, lon: -122.6 },
    currentZoom: 10.0,
    viewportHalfLat: 0.16,
    viewportHalfLon: 0.2,
    activePositions: [[47.3, -122.6]],
    fitZoom: 12.3,
    dtSeconds: 0.016,
    nowMs: 2700,
  });
  assert.ok(afterDwell.zoom > 10.0 && afterDwell.zoom < 10.05, `expected gentle glide in, got ${afterDwell.zoom}`);
  assert.equal(afterDwell.zoomChanged, true);
});

// Intent: verify wide/short desktop viewports maintain smooth bounded zoom velocity and zero premature reversals across a full spreading/regrouping leg.
test("createFollowCameraState stays smooth with bounded velocity across wide/short aspect ratios", () => {
  const cam = createFollowCameraState();
  let zoom = 12.35;
  let center = { lat: 47.55, lon: -122.48 };
  let prevDz = 0;
  let maxRate = 0;
  let maxAccel = 0;
  const dt = 0.016;
  const mapH = 340;
  const mapW = 1500;
  const cosLat = Math.cos((47.65 * Math.PI) / 180);

  for (let frame = 0; frame < 400; frame += 1) {
    // Gradually spread riders N-S up to ~5.6 km then regroup
    const wave = Math.sin((frame / 400) * Math.PI);
    const dLat = 0.005 + wave * 0.048;
    const baseLat = 47.55 + frame * 0.0005;
    const r1 = [baseLat + dLat * 0.5, -122.48];
    const r2 = [baseLat - dLat * 0.5, -122.48];

    const halfLat = Math.max(dLat * 0.5, 0.012) * 1.44;
    const fitZoom = Math.log2(((mapH - 48) * 360 * cosLat) / (256 * halfLat * 2));
    const degPerPxLon = 360 / (256 * 2 ** zoom);
    const vpHalfLat = mapH * 0.5 * degPerPxLon * cosLat;
    const vpHalfLon = mapW * 0.5 * degPerPxLon;

    const res = cam.step({
      currentCenter: center,
      currentZoom: zoom,
      viewportHalfLat: vpHalfLat,
      viewportHalfLon: vpHalfLon,
      activePositions: [r1, r2],
      fitZoom,
      dtSeconds: dt,
      nowMs: frame * 16,
    });
    const dz = res.zoom - zoom;
    const rate = Math.abs(dz) / dt;
    const accel = Math.abs(dz - prevDz) / (dt * dt);
    if (rate > maxRate) maxRate = rate;
    if (accel > maxAccel) maxAccel = accel;
    assert.ok(Math.abs(dz) <= 0.028 + 1e-9, `frame ${frame}: abrupt zoom step dz=${dz}`);
    prevDz = dz;
    zoom = res.zoom;
    center = { lat: res.lat, lon: res.lon };
  }
  assert.ok(maxRate <= 0.65, `zoom rate too abrupt: ${maxRate.toFixed(3)} z/s`);
  assert.ok(maxAccel <= 2.5, `zoom acceleration too jerky: ${maxAccel.toFixed(3)} z/s^2`);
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

// Intent: verify computeSafeViewportInsets picks the largest zero-overlap clear rectangle across wide, tall, and mobile overlay layouts.
test("computeSafeViewportInsets clears all visible gauges on wide, tall, and mobile maps", () => {
  const layouts = [
    {
      name: "wide-short",
      w: 1260,
      h: 299,
      obstacles: [
        { left: 10, top: 10, right: 44, bottom: 74 },
        { left: 54, top: 12, right: 290, bottom: 44 },
        { left: 54, top: 50, right: 190, bottom: 164 },
        { left: 10, top: 186, right: 186, bottom: 289 },
        { left: 1024, top: 12, right: 1248, bottom: 56 },
        { left: 1112, top: 64, right: 1248, bottom: 159 },
      ],
    },
    {
      name: "tall-desktop",
      w: 660,
      h: 737,
      obstacles: [
        { left: 10, top: 10, right: 44, bottom: 74 },
        { left: 54, top: 12, right: 290, bottom: 44 },
        { left: 14, top: 84, right: 159, bottom: 222 },
        { left: 14, top: 594, right: 232, bottom: 723 },
        { left: 424, top: 12, right: 648, bottom: 56 },
        { left: 496, top: 64, right: 648, bottom: 172 },
      ],
    },
    {
      name: "mobile",
      w: 390,
      h: 660,
      obstacles: [
        { left: 10, top: 10, right: 44, bottom: 74 },
        { left: 8, top: 82, right: 134, bottom: 187 },
        { left: 192, top: 8, right: 382, bottom: 48 },
        { left: 256, top: 54, right: 382, bottom: 144 },
        { left: 230, top: 548, right: 382, bottom: 638 },
      ],
    },
  ];

  for (const layout of layouts) {
    const ins = computeSafeViewportInsets(layout.w, layout.h, layout.obstacles);
    const sx0 = ins.left;
    const sy0 = ins.top;
    const sx1 = layout.w - ins.right;
    const sy1 = layout.h - ins.bottom;
    assert.ok(ins.safeWidth >= 180 && ins.safeHeight >= 180, `${layout.name}: safe box too small ${ins.safeWidth}x${ins.safeHeight}`);
    for (const o of layout.obstacles) {
      const ix = Math.min(sx1, o.right) - Math.max(sx0, o.left);
      const iy = Math.min(sy1, o.bottom) - Math.max(sy0, o.top);
      assert.ok(ix <= 0 || iy <= 0, `${layout.name}: safe box [${sx0},${sy0},${sx1},${sy1}] intersected obstacle ${JSON.stringify(o)}`);
    }
  }
});

// Intent: verify asymmetric safe-area insets shift Follow camera center so sailors render inside the unobstructed clear region.
test("createFollowCameraState centers sailors inside asymmetric safe-area insets", () => {
  const cam = createFollowCameraState();
  const halfLat = 0.05;
  const halfLon = 0.08;
  // Heavy left gauge (25% of width) + heavy top gauges (30% of height) vs small bottom/right
  const safeInsetFrac = { left: 0.25, right: 0.05, top: 0.3, bottom: 0.1 };
  const sailor = [47.5, -122.5];

  const snapped = cam.step({
    currentCenter: { lat: 47.5, lon: -122.5 },
    currentZoom: 11.5,
    viewportHalfLat: halfLat,
    viewportHalfLon: halfLon,
    activePositions: [sailor],
    fitZoom: 11.5,
    dtSeconds: 0.016,
    nowMs: 100,
    snap: true,
    safeInsetFrac,
  });

  // Camera must shift WEST (smaller lon) so sailor appears right of center, and NORTH (higher lat) so sailor appears below center
  assert.ok(snapped.lon < sailor[1], `expected camera west of sailor to clear left gauge: cam=${snapped.lon} sailor=${sailor[1]}`);
  assert.ok(snapped.lat > sailor[0], `expected camera north of sailor to clear top gauge: cam=${snapped.lat} sailor=${sailor[0]}`);

  // Verify sailor's normalized screen coordinates land squarely inside [left..1-right] x [top..1-bottom]
  const screenX = 0.5 + (sailor[1] - snapped.lon) / (2 * halfLon);
  const screenY = 0.5 - (sailor[0] - snapped.lat) / (2 * halfLat);
  assert.ok(Math.abs(screenX - 0.6) < 1e-6, `expected screenX=0.60, got ${screenX}`);
  assert.ok(Math.abs(screenY - 0.6) < 1e-6, `expected screenY=0.60, got ${screenY}`);
});
