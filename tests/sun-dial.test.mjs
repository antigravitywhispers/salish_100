import test from "node:test";
import assert from "node:assert/strict";
import {
  computeSolarElevation,
  computeSunDialState,
  dialAngleToPoint,
  formatDayTitleDate,
  hourToDialAngle,
} from "../public/js/sun-dial.js";

// Intent: verify real mid-July Puget Sound solar ephemeris matches sunrise (~5:30 AM), noon (~1:15 PM, ~63 deg), golden hour, and night.
test("computeSolarElevation and computeSunDialState reflect mid-July Puget Sound sun geometry", () => {
  const cases = [
    // July 21, 2026 in PDT (UTC-7)
    { iso: "2026-07-21T12:30:00Z", label: "5:30 AM sunrise", minAlt: -2, maxAlt: 3, phase: "dawn", sunVis: true },
    { iso: "2026-07-21T20:15:00Z", label: "1:15 PM solar noon", minAlt: 60, maxAlt: 66, phase: "midday", sunVis: true },
    { iso: "2026-07-22T03:00:00Z", label: "8:00 PM golden hour", minAlt: 6, maxAlt: 13, phase: "golden", sunVis: true },
    { iso: "2026-07-22T04:15:00Z", label: "9:15 PM dusk", minAlt: -4, maxAlt: 0, phase: "dusk", sunVis: false },
    { iso: "2026-07-21T08:00:00Z", label: "1:00 AM midnight", minAlt: -26, maxAlt: -16, phase: "night", sunVis: false },
  ];

  for (const c of cases) {
    const epoch = Date.parse(c.iso) / 1000;
    const sol = computeSolarElevation(epoch);
    assert.ok(
      sol.altitudeDeg >= c.minAlt && sol.altitudeDeg <= c.maxAlt,
      `${c.label}: altitude ${sol.altitudeDeg.toFixed(1)} outside [${c.minAlt}, ${c.maxAlt}]`,
    );
    const dial = computeSunDialState(epoch, { dayNumber: 5 });
    assert.equal(dial.phase, c.phase, `${c.label}: expected phase ${c.phase}, got ${dial.phase}`);
    assert.equal(dial.sunVisible, c.sunVis, `${c.label}: unexpected sunVisible`);
    assert.equal(dial.dayBadge, "DAY 5");
  }
});

// Intent: verify semicircular dial angle & SVG coordinate mapping places 5 AM East, 1 PM zenith, and 9 PM West symmetrically.
test("hourToDialAngle and dialAngleToPoint map Pacific hours symmetrically across the arch", () => {
  assert.equal(hourToDialAngle(5), -82);
  assert.equal(hourToDialAngle(13), 0);
  assert.equal(hourToDialAngle(21), 82);

  const zenith = dialAngleToPoint(0, 64, 100, 82);
  assert.equal(Math.round(zenith.x), 100);
  assert.equal(Math.round(zenith.y), 18);

  const east = dialAngleToPoint(-82, 64, 100, 82);
  const west = dialAngleToPoint(82, 64, 100, 82);
  assert.ok(east.x < 40 && west.x > 160, "East and West horizons should sit on opposite sides of arch");
  assert.ok(Math.abs(east.y - west.y) < 1e-6, "Arch endpoints should be horizontally level");

  assert.equal(formatDayTitleDate("2026-07-21"), "July 21, 2026");
  assert.equal(formatDayTitleDate("invalid"), "");
});
